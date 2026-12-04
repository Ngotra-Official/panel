#!/usr/bin/env node
'use strict';

/*
 * Load panel/.env before anything touches the environment. No dependency for
 * this — a dozen lines beats pulling in dotenv.
 */
(function loadDotEnv() {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;

  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
})();

const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const store = require('./lib/db');
const sec = require('./lib/security');
const H = require('./lib/http');
const views = require('./lib/views');

/* Fingerprint the stylesheet so browsers can cache it hard without going stale. */
views.setAssetVersion(
  (() => {
    try {
      const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'));
      return crypto.createHash('sha256').update(css).digest('hex').slice(0, 10);
    } catch {
      return '1';
    }
  })()
);

/* ------------------------------------------------------------------ config --- */

const CONFIG = {
  // LOOPIX_PORT wins; PORT is the convention every PaaS injects (Render,
  // Railway, Fly, Koyeb, Heroku), so the panel deploys without extra config.
  port: Number(process.env.LOOPIX_PORT || process.env.PORT || 8080),
  // Default to loopback for local safety, but a managed host must be reachable
  // from its proxy, so the presence of PORT implies 0.0.0.0 unless told otherwise.
  host: process.env.LOOPIX_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1'),
  sessionIdleMs: Number(process.env.LOOPIX_SESSION_IDLE_MS || 8 * 3600_000),
  sessionMaxMs: Number(process.env.LOOPIX_SESSION_MAX_MS || 12 * 3600_000),
  pageSize: 25,
  clientIdleMs: 5 * 60_000
};

const COOKIE = 'loopix_sid';
const CSRF_COOKIE = 'loopix_csrf';
const PUBLIC_DIR = path.join(__dirname, 'public');
const BUILDS_DIR = path.join(store.DATA_DIR, 'builds');
const MAX_UPLOAD = 72 * 1024 * 1024;

fs.mkdirSync(BUILDS_DIR, { recursive: true });

/* ------------------------------------------------------------- secret vault --- */

const VAULT_FILE = path.join(store.DATA_DIR, 'vault.key');

function vaultKey() {
  if (!fs.existsSync(VAULT_FILE)) fs.writeFileSync(VAULT_FILE, crypto.randomBytes(32), { mode: 0o600 });
  return fs.readFileSync(VAULT_FILE);
}

function seal(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join('.');
}

function unseal(blob) {
  if (!blob) return '';
  try {
    const [version, iv, tag, ct] = String(blob).split('.');
    if (version !== 'v1') return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', vaultKey(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function apiSecret() {
  return unseal(store.getSetting('api.secret', ''));
}

/**
 * Secure by default: the panel mints a signing secret on first boot so client
 * traffic is authenticated from the very start. Copy it into the APK
 * (NativeGuard.cpp, key 3) and rotate it from Settings whenever you like.
 */
function ensureApiSecret() {
  if (apiSecret()) return null;
  const secret = sec.randomToken(32);
  store.setSetting('api.secret', seal(secret));
  store.audit('system', 'settings.api.secret', 'panel', 'generated on first boot', 'local');
  return secret;
}

function publicUrl(ctx) {
  const configured = store.getSetting('api.publicUrl', '');
  if (configured) return configured;
  const proto = ctx.secure ? 'https' : 'http';
  return `${proto}://${ctx.req.headers.host || `${CONFIG.host}:${CONFIG.port}`}`;
}

/* ------------------------------------------------------------------- admin --- */

const DUMMY_HASH = sec.hashPassword(sec.randomToken(16));

function ensureAdmin() {
  const { c } = store.adminQueries.countAll.get();
  if (c > 0) return null;
  const username = process.env.LOOPIX_ADMIN_USER || 'admin';
  const password = process.env.LOOPIX_ADMIN_PASS || `${sec.randomToken(12)}Aa1!`;
  store.adminQueries.insert.run(username, sec.hashPassword(password), Date.now());
  store.audit('system', 'admin.create', username, 'bootstrap account', 'local');
  return { username, password };
}

const findAdmin = (username) => store.adminQueries.byName.get(username);

/* ----------------------------------------------------------- panel session --- */

function loadSession(ctx) {
  const raw = ctx.cookies[COOKIE];
  if (!raw) return null;
  const id = sec.sha256(raw);
  const row = store.sessionQueries.get.get(id);
  if (!row) return null;

  const now = Date.now();
  if (row.expires_at <= now) {
    store.sessionQueries.remove.run(id);
    return null;
  }

  const admin = store.adminQueries.byId.get(row.admin_id);
  if (!admin) {
    store.sessionQueries.remove.run(id);
    return null;
  }

  const next = Math.min(now + CONFIG.sessionIdleMs, row.created_at + CONFIG.sessionMaxMs);
  if (next - row.expires_at > 60_000) {
    store.sessionQueries.touch.run(next, id);
    row.expires_at = next;
  }
  return { session: row, admin };
}

function startSession(ctx, admin) {
  const token = sec.randomToken(32);
  const csrf = sec.randomToken(24);
  const now = Date.now();
  store.sessionQueries.purgeExpired.run(now);
  store.sessionQueries.insert.run(sec.sha256(token), admin.id, csrf, now, now + CONFIG.sessionIdleMs, ctx.ip, ctx.ua);
  ctx.setCookie(COOKIE, token, { maxAge: Math.floor(CONFIG.sessionIdleMs / 1000), sameSite: 'Lax' });

  const live = store.sessionQueries.forAdmin.all(admin.id).sort((a, b) => b.created_at - a.created_at);
  for (const extra of live.slice(5)) store.sessionQueries.remove.run(extra.id);
  return csrf;
}

function endSession(ctx) {
  const raw = ctx.cookies[COOKIE];
  if (raw) store.sessionQueries.remove.run(sec.sha256(raw));
  ctx.setCookie(COOKIE, '', { maxAge: 0, sameSite: 'Lax' });
}

/* -------------------------------------------------------------- middleware --- */

function csrfCookie(ctx) {
  let value = ctx.cookies[CSRF_COOKIE];
  if (!value) {
    value = sec.randomToken(24);
    ctx.setCookie(CSRF_COOKIE, value, { maxAge: 3600, sameSite: 'Lax' });
    ctx.cookies[CSRF_COOKIE] = value;
  }
  return value;
}

function render(ctx, { title, active, body, notice }) {
  const auth = ctx.state.auth;
  ctx.html(views.layout({
    title,
    active,
    body,
    notice,
    user: auth ? auth.admin.username : '',
    csrf: auth ? auth.session.csrf : ''
  }));
}

function requireAdmin(ctx, body) {
  const auth = loadSession(ctx);
  if (!auth) {
    if (ctx.req.method === 'GET') ctx.redirect('/login');
    else ctx.json({ error: 'unauthenticated' }, 401);
    return null;
  }
  if (ctx.req.method === 'POST') {
    const token = (body && body.csrf) || ctx.req.headers['x-csrf'];
    if (!token || !sec.safeEqual(token, auth.session.csrf)) {
      ctx.json({ error: 'bad csrf token' }, 403);
      return null;
    }
  }
  ctx.state.auth = auth;
  return auth;
}

const fail = (ctx, status, message) => ctx.html(views.errorPage({ status, message }), status);

/* ------------------------------------------------------ client API security --- */

/**
 * The panel is the only authority. Every client claim is re-checked here on
 * every call — signature, freshness, attestation, hardware id, license state,
 * session lifetime. Nothing the client says is trusted on its own.
 */

const CLIENT_SESSION_MS = 30 * 60_000;   // hard session lifetime, renewed by verify
const CLIENT_FRESH_MS = 10 * 60_000;     // a session must re-verify at least this often
const REPLAY_WINDOW_MS = 120_000;

function appHashAllowed(hash) {
  const list = String(store.getSetting('api.appHashes', '') || '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) return true;               // strict mode not configured yet
  return list.includes(String(hash || '').toLowerCase());
}

/** Validates the request signature plus its timestamp/nonce freshness. */
function verifyClient(ctx, body) {
  const secret = apiSecret();
  if (!secret) return { ok: true, strict: false };

  const signature = String(ctx.req.headers['x-loopix-signature'] || '');
  if (!signature) return { ok: false, strict: true, reason: 'missing signature' };

  const expected = sec.hmacHex(secret, body.__raw || '');
  if (!sec.safeEqual(expected, signature)) return { ok: false, strict: true, reason: 'bad signature' };

  if (!sec.acceptFresh(body.nonce, body.ts, REPLAY_WINDOW_MS)) {
    return { ok: false, strict: true, reason: 'stale or replayed request' };
  }
  return { ok: true, strict: true };
}

/** Replies with a body the client can authenticate. */
function sendSigned(ctx, payload, status = 200) {
  const secret = apiSecret();
  const json = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Loopix-Signed': secret ? '1' : '0'
  };
  if (secret) headers['X-Loopix-Signature'] = sec.hmacHex(secret, json);
  ctx.send(status, status, headers, json);
}

function deny(ctx, status, reason, code) {
  return sendSigned(ctx, { success: false, message: reason, code: code || null }, status);
}

/* ------------------------------------------------------------------- routes --- */

/* ---- auth ---- */

H.get('/login', (ctx) => {
  if (loadSession(ctx)) return ctx.redirect('/');
  ctx.html(views.loginPage({ csrf: csrfCookie(ctx), ip: ctx.ip }));
});

/* Backoff curve shared by password and 2FA failures: five strikes, then
   30s doubling up to an hour. A single typo never locks anyone out. */
function nextLockout(failed) {
  return failed >= 5 ? Date.now() + Math.min(3600_000, 30_000 * 2 ** (failed - 5)) : 0;
}

H.post('/login', async (ctx, body) => {
  const limit = sec.rateLimit(`login:${ctx.ip}`, { windowMs: 10 * 60_000, max: 12 });
  if (!limit.ok) {
    return ctx.html(views.loginPage({
      csrf: csrfCookie(ctx), ip: ctx.ip,
      error: `Too many attempts. Try again in ${limit.retryAfter}s.`
    }), 429);
  }

  if (!body.csrf || !sec.safeEqual(body.csrf, ctx.cookies[CSRF_COOKIE] || '')) {
    return fail(ctx, 403, 'Invalid or expired form token. Reload the page.');
  }

  const username = String(body.username || '').trim().slice(0, 64);
  const password = String(body.password || '');
  const totp = String(body.totp || '').trim();

  const admin = findAdmin(username);
  const ok = admin ? sec.verifyPassword(password, admin.pass_hash) : (sec.verifyPassword(password, DUMMY_HASH), false);

  if (!ok) {
    if (admin) {
      store.adminQueries.registerFailure.run(nextLockout(admin.failed + 1), admin.id);
      store.audit(username, 'login.failed', username, null, ctx.ip);
    } else {
      store.audit(username || '(blank)', 'login.unknown', username, null, ctx.ip);
    }
    return ctx.html(views.loginPage({
      csrf: csrfCookie(ctx), ip: ctx.ip, error: 'Wrong username or password.'
    }), 401);
  }

  if (admin.locked_until && admin.locked_until > Date.now()) {
    return ctx.html(views.loginPage({
      csrf: csrfCookie(ctx), ip: ctx.ip, error: 'This account is temporarily locked.',
      locked: views.fmtDate(admin.locked_until)
    }), 429);
  }

  if (admin.totp_enabled && !sec.verifyTotp(admin.totp_secret, totp)) {
    store.adminQueries.registerFailure.run(nextLockout(admin.failed + 1), admin.id);
    store.audit(username, 'login.totp_failed', username, null, ctx.ip);
    return ctx.html(views.loginPage({ csrf: csrfCookie(ctx), ip: ctx.ip, error: 'Invalid 2FA code.' }), 401);
  }

  store.adminQueries.touchLogin.run(Date.now(), ctx.ip, admin.id);
  startSession(ctx, admin);
  store.audit(username, 'login.success', username, null, ctx.ip);
  ctx.redirect('/');
});

H.post('/logout', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  store.audit(auth.admin.username, 'logout', auth.admin.username, null, ctx.ip);
  endSession(ctx);
  ctx.redirect('/login');
});

/* ---- dashboard ---- */

H.get('/', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;
  const now = Date.now();
  const raw = store.licenseQueries.stats.get(now, now, now + 7 * 86_400_000);
  const buildStats = store.buildQueries.stats.get();
  render(ctx, {
    title: 'Dashboard',
    active: '/',
    body: views.dashboardPage({
      stats: {
        total: raw.total || 0,
        active: raw.active || 0,
        expiring: raw.expiring || 0,
        banned: raw.banned || 0,
        users: store.userQueries.count.get().c
      },
      recentAudit: store.auditQueries.recent.all(8),
      liveSessions: store.clientQueries.countActive.get().c,
      apiBase: publicUrl(ctx),
      build: store.buildQueries.active.get() || null,
      loaderDownloads: buildStats.downloads || 0
    })
  });
});

/* ---- builds ---- */

const isElf = (buf) =>
  Boolean(buf) && buf.length > 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;

const buildFilePath = (build, name) => path.join(BUILDS_DIR, String(build.id), name);

H.get('/builds', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;
  const stats = store.buildQueries.stats.get();
  render(ctx, {
    title: 'Builds',
    active: '/builds',
    body: views.buildsPage({
      builds: store.buildQueries.list.all(100, 0),
      activeBuild: store.buildQueries.active.get() || null,
      stats: { total: stats.total || 0, active: stats.active || 0 },
      csrf: auth.session.csrf,
      message: ctx.query.get('ok') || ''
    })
  });
});

H.postRaw('/builds/upload', async (ctx, raw) => {
  // Multipart can't be parsed until the bytes are in hand, so the session and
  // CSRF field are checked here rather than by requireAdmin().
  const auth = loadSession(ctx);
  if (!auth) return ctx.redirect('/login');

  const type = String(ctx.req.headers['content-type'] || '');
  if (!/multipart\/form-data/i.test(type)) return fail(ctx, 400, 'Expected a multipart upload.');

  const { fields, files } = H.parseMultipart(raw, type);
  if (!fields.csrf || !sec.safeEqual(fields.csrf, auth.session.csrf)) {
    return fail(ctx, 403, 'Invalid or expired form token. Reload the page.');
  }

  const version = String(fields.version || '').trim().slice(0, 40);
  const notes = String(fields.notes || '').trim().slice(0, 300);
  const publish = fields.activate === '1';

  if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/.test(version)) {
    return fail(ctx, 400, 'Version must be 1-40 chars: letters, numbers, dot, dash, underscore.');
  }

  const lib = files.lib;
  const inject = files.inject;
  if (!lib || !lib.data.length) return fail(ctx, 400, 'Missing libClient.so upload.');
  if (!inject || !inject.data.length) return fail(ctx, 400, 'Missing inject upload.');
  if (lib.data.length > 32 * 1024 * 1024 || inject.data.length > 32 * 1024 * 1024) {
    return fail(ctx, 413, 'Each file must be 32 MB or smaller.');
  }
  if (!isElf(lib.data)) return fail(ctx, 400, 'libClient.so is not an ELF binary.');
  if (!isElf(inject.data)) return fail(ctx, 400, 'inject is not an ELF binary.');

  const libSha = crypto.createHash('sha256').update(lib.data).digest('hex');
  const injectSha = crypto.createHash('sha256').update(inject.data).digest('hex');

  const info = store.buildQueries.insert.run(
    version,
    'libClient.so', lib.data.length, libSha,
    'inject', inject.data.length, injectSha,
    notes || null,
    publish ? 1 : 0,
    Date.now(),
    auth.admin.username
  );
  const id = Number(info.lastInsertRowid);

  const dir = path.join(BUILDS_DIR, String(id));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(buildFilePath({ id }, 'libClient.so'), lib.data);
    fs.writeFileSync(buildFilePath({ id }, 'inject'), inject.data);
  } catch (err) {
    store.buildQueries.remove.run(id);
    console.error('[builds] write failed:', err);
    return fail(ctx, 500, 'Could not store the uploaded files.');
  }

  if (publish) {
    store.transaction(() => {
      store.buildQueries.clearActive.run();
      store.buildQueries.activate.run(id);
    });
  }

  store.audit(
    auth.admin.username,
    'build.upload',
    version,
    `${lib.data.length + inject.data.length} bytes ${publish ? 'published' : 'staged'}`,
    ctx.ip
  );
  ctx.redirect('/builds?ok=' + encodeURIComponent(`Build ${version} uploaded${publish ? ' and published' : ''}.`));
}, { maxBody: MAX_UPLOAD });

H.post('/builds/:id/activate', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  const build = store.buildQueries.byId.get(Number(ctx.params.id));
  if (!build) return fail(ctx, 404, 'Build not found.');

  store.transaction(() => {
    store.buildQueries.clearActive.run();
    store.buildQueries.activate.run(build.id);
  });
  store.audit(auth.admin.username, 'build.activate', build.version, null, ctx.ip);
  ctx.redirect('/builds?ok=' + encodeURIComponent(`Build ${build.version} is now live.`));
});

H.post('/builds/:id/delete', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  const build = store.buildQueries.byId.get(Number(ctx.params.id));
  if (!build) return fail(ctx, 404, 'Build not found.');

  store.buildQueries.remove.run(build.id);
  try {
    fs.rmSync(path.join(BUILDS_DIR, String(build.id)), { recursive: true, force: true });
  } catch (err) {
    console.error('[builds] cleanup failed:', err);
  }
  store.audit(auth.admin.username, 'build.delete', build.version, null, ctx.ip);
  ctx.redirect('/builds?ok=' + encodeURIComponent(`Build ${build.version} deleted.`));
});

H.get('/builds/:id/file/:which', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;
  const build = store.buildQueries.byId.get(Number(ctx.params.id));
  if (!build) return fail(ctx, 404, 'Build not found.');

  const name = ctx.params.which === 'inject' ? 'inject' : ctx.params.which === 'libClient.so' ? 'libClient.so' : null;
  if (!name) return fail(ctx, 400, 'Unknown file.');

  const file = buildFilePath(build, name);
  if (!fs.existsSync(file)) return fail(ctx, 404, 'File is missing on disk.');

  const stat = fs.statSync(file);
  ctx.res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${name}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  fs.createReadStream(file).pipe(ctx.res);
  ctx.sent = true;
});

/* ---- licenses ---- */

H.get('/licenses', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;

  const query = String(ctx.query.get('q') || '').trim();
  const page = Math.max(1, Number(ctx.query.get('page') || 1));
  const offset = (page - 1) * CONFIG.pageSize;
  const like = `%${query}%`;

  const rows = (query
    ? store.licenseQueries.search.all(like, like, like, CONFIG.pageSize, offset)
    : store.licenseQueries.list.all(CONFIG.pageSize, offset)
  ).map((r) => ({
    id: r.id,
    key: r.license_key,
    tier: r.tier,
    hwid: r.hwid,
    expiresAt: r.expires_at,
    revoked: Boolean(r.revoked),
    banned: Boolean(r.banned),
    expired: Boolean(r.expires_at && r.expires_at < Date.now()),
    lastSeenAt: r.last_seen_at
  }));

  const total = query ? store.licenseQueries.countSearch.get(like, like, like).c : store.licenseQueries.stats.get(Date.now(), Date.now(), Date.now()).total || 0;
  const now = Date.now();
  const stats = store.licenseQueries.stats.get(now, now, now + 7 * 86_400_000);

  render(ctx, {
    title: 'Licenses',
    active: '/licenses',
    body: views.licensesPage({
      licenses: rows,
      stats: { total: stats.total || 0, active: stats.active || 0 },
      query,
      page,
      pages: Math.ceil(total / CONFIG.pageSize),
      csrf: auth.session.csrf
    })
  });
});

H.post('/licenses/create', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;

  const count = Math.min(50, Math.max(1, Number(body.count || 1)));
  const days = Math.min(3650, Math.max(0, Number(body.days || 0)));
  const tier = ['standard', 'premium', 'reseller'].includes(body.tier) ? body.tier : 'standard';
  const note = String(body.note || '').slice(0, 120);

  const created = store.transaction(() => {
    const out = [];
    for (let i = 0; i < count; i++) {
      const key = sec.newLicenseKey();
      store.licenseQueries.insert.run(key, tier, note || null, Date.now(), days > 0 ? Date.now() + days * 86_400_000 : null, auth.admin.username);
      out.push(key);
    }
    return out;
  });

  store.audit(auth.admin.username, 'license.create', created.join(','), `${count} x ${tier} / ${days}d`, ctx.ip);
  ctx.redirect('/licenses');
});

H.post('/licenses/:id/:action', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;

  const lic = store.licenseQueries.byId.get(Number(ctx.params.id));
  if (!lic) return fail(ctx, 404, 'License not found.');

  switch (ctx.params.action) {
    case 'ban':
      store.licenseQueries.setBan.run(lic.banned ? 0 : 1, lic.id);
      if (!lic.banned) store.clientQueries.killByLicense.run(lic.id);
      store.audit(auth.admin.username, lic.banned ? 'license.unban' : 'license.ban', lic.license_key, null, ctx.ip);
      break;
    case 'revoke':
      store.licenseQueries.setFlag.run(lic.revoked ? 0 : 1, lic.id);
      if (!lic.revoked) store.clientQueries.killByLicense.run(lic.id);
      store.audit(auth.admin.username, lic.revoked ? 'license.restore' : 'license.revoke', lic.license_key, null, ctx.ip);
      break;
    case 'resethwid':
      store.licenseQueries.resetHwid.run(lic.id);
      store.clientQueries.killByLicense.run(lic.id);
      store.audit(auth.admin.username, 'license.resethwid', lic.license_key, lic.hwid, ctx.ip);
      break;
    case 'extend': {
      const base = Math.max(Date.now(), lic.expires_at || 0);
      store.licenseQueries.extend.run(base + 30 * 86_400_000, lic.id);
      store.audit(auth.admin.username, 'license.extend', lic.license_key, '+30d', ctx.ip);
      break;
    }
    case 'delete':
      store.licenseQueries.delete.run(lic.id);
      store.audit(auth.admin.username, 'license.delete', lic.license_key, null, ctx.ip);
      break;
    default:
      return fail(ctx, 400, 'Unsupported action.');
  }

  ctx.redirect('/licenses');
});

/* ---- accounts ---- */

H.get('/accounts', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;
  const page = Math.max(1, Number(ctx.query.get('page') || 1));
  const total = store.userQueries.count.get().c;
  render(ctx, {
    title: 'Accounts',
    active: '/accounts',
    body: views.accountsPage({
      accounts: store.userQueries.list.all(CONFIG.pageSize, (page - 1) * CONFIG.pageSize),
      page,
      pages: Math.ceil(total / CONFIG.pageSize),
      total,
      csrf: auth.session.csrf
    })
  });
});

H.post('/accounts/create', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;

  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const licenseKey = String(body.license || '').trim().toUpperCase();

  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
    return ctx.redirect('/accounts?ok=' + encodeURIComponent('Username must be 3-32 chars: A-Z 0-9 _ . -'));
  }
  if (password.length < 8) {
    return ctx.redirect('/accounts?ok=' + encodeURIComponent('Password must be at least 8 characters.'));
  }
  if (store.userQueries.byName.get(username)) {
    return ctx.redirect('/accounts?ok=' + encodeURIComponent('That username already exists.'));
  }

  let licenseId = null;
  if (licenseKey) {
    const lic = store.licenseQueries.byKey.get(licenseKey);
    if (!lic) return ctx.redirect('/accounts?ok=' + encodeURIComponent('License key not found.'));
    licenseId = lic.id;
  }

  store.userQueries.insert.run(username, sec.hashPassword(password), licenseId, Date.now(), auth.admin.username);
  store.audit(auth.admin.username, 'account.create', username, licenseKey || 'no license', ctx.ip);
  ctx.redirect('/accounts');
});

H.post('/accounts/:id/freeze', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  const user = store.userQueries.byId.get(Number(ctx.params.id));
  if (!user) return fail(ctx, 404, 'Account not found.');
  store.userQueries.setFrozen.run(user.frozen ? 0 : 1, user.id);
  if (!user.frozen && user.license_id) store.clientQueries.killByLicense.run(user.license_id);
  store.audit(auth.admin.username, user.frozen ? 'account.unfreeze' : 'account.freeze', user.username, null, ctx.ip);
  ctx.redirect('/accounts');
});

H.post('/accounts/:id/password', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  const user = store.userQueries.byId.get(Number(ctx.params.id));
  if (!user) return fail(ctx, 404, 'Account not found.');

  const password = `${sec.randomToken(9)}Aa1`;
  store.userQueries.setPassword.run(sec.hashPassword(password), user.id);
  if (user.license_id) store.clientQueries.killByLicense.run(user.license_id);
  store.audit(auth.admin.username, 'account.password', user.username, null, ctx.ip);

  ctx.html(views.passwordRevealPage({ username: user.username, password, csrf: auth.session.csrf }));
});

H.post('/accounts/:id/delete', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  const user = store.userQueries.byId.get(Number(ctx.params.id));
  if (!user) return fail(ctx, 404, 'Account not found.');
  if (user.license_id) store.clientQueries.killByLicense.run(user.license_id);
  store.userQueries.remove.run(user.id);
  store.audit(auth.admin.username, 'account.delete', user.username, null, ctx.ip);
  ctx.redirect('/accounts');
});

/* ---- sessions ---- */

H.get('/sessions', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;
  render(ctx, {
    title: 'Live devices',
    active: '/sessions',
    body: views.sessionsPage({ sessions: store.clientQueries.listActive.all(), csrf: auth.session.csrf })
  });
});

H.post('/sessions/kill', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  store.clientQueries.kill.run(String(body.token || ''));
  store.audit(auth.admin.username, 'session.kill', String(body.token || '').slice(0, 12), null, ctx.ip);
  ctx.redirect('/sessions');
});

/* ---- audit ---- */

H.get('/audit', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;
  const page = Math.max(1, Number(ctx.query.get('page') || 1));
  const total = store.auditQueries.count.get().c;
  render(ctx, {
    title: 'Audit log',
    active: '/audit',
    body: views.auditPage({
      rows: store.auditQueries.page.all(CONFIG.pageSize, (page - 1) * CONFIG.pageSize),
      page,
      pages: Math.ceil(total / CONFIG.pageSize)
    })
  });
});

/* ---- settings ---- */

H.get('/settings', (ctx) => {
  const auth = requireAdmin(ctx);
  if (!auth) return;

  let admin = auth.admin;
  if (!admin.totp_enabled && !admin.totp_secret) {
    store.adminQueries.setTotp.run(sec.newTotpSecret(), 0, admin.id);
    admin = store.adminQueries.byId.get(admin.id);
  }

  render(ctx, {
    title: 'Settings',
    active: '/settings',
    body: views.settingsPage({
      csrf: auth.session.csrf,
      totpEnabled: Boolean(admin.totp_enabled),
      totpSecret: admin.totp_secret || '',
      admin: admin.username,
      apiBase: publicUrl(ctx),
      secretSet: Boolean(apiSecret()),
      secretPlain: apiSecret(),
      appHashes: store.getSetting('api.appHashes', '') || '',
      activeBuild: store.buildQueries.active.get() || null,
      message: ctx.query.get('ok') || ''
    })
  });
});

H.post('/settings/password', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;

  const current = String(body.current || '');
  const next = String(body.next || '');
  const confirm = String(body.confirm || '');

  if (!sec.verifyPassword(current, auth.admin.pass_hash)) {
    return ctx.redirect('/settings?ok=' + encodeURIComponent('Current password is wrong.'));
  }
  if (next.length < 12) {
    return ctx.redirect('/settings?ok=' + encodeURIComponent('New password must be at least 12 characters.'));
  }
  if (next !== confirm) {
    return ctx.redirect('/settings?ok=' + encodeURIComponent('New passwords do not match.'));
  }

  store.adminQueries.setPassword.run(sec.hashPassword(next), auth.admin.id);
  for (const row of store.sessionQueries.forAdmin.all(auth.admin.id)) {
    if (row.id !== auth.session.id) store.sessionQueries.remove.run(row.id);
  }
  store.audit(auth.admin.username, 'admin.password', auth.admin.username, null, ctx.ip);
  ctx.redirect('/settings?ok=' + encodeURIComponent('Password updated. Other sessions signed out.'));
});

H.post('/settings/api', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;

  const url = String(body.publicUrl || '').trim().slice(0, 300);
  const secret = String(body.secret || '').trim();
  const hashes = String(body.appHashes || '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[a-f0-9]{32,128}$/.test(s))
    .slice(0, 20)
    .join('\n');

  if (url) store.setSetting('api.publicUrl', url);

  if (body.rotateSecret === '1') {
    const fresh = sec.randomToken(32);
    store.setSetting('api.secret', seal(fresh));
    store.db.exec('UPDATE client_sessions SET active = 0');
    store.audit(auth.admin.username, 'settings.api.secret', 'panel', 'rotated, sessions cut', ctx.ip);
    return ctx.redirect('/settings?ok=' + encodeURIComponent(
      'New signing secret generated. Rebuild the APK with it before clients can connect: ' + fresh
    ));
  }
  if (body.clearSecret === '1') {
    store.setSetting('api.secret', '');
    store.db.exec('UPDATE client_sessions SET active = 0');
    store.audit(auth.admin.username, 'settings.api.secret', 'panel', 'cleared — signing DISABLED', ctx.ip);
    return ctx.redirect('/settings?ok=' + encodeURIComponent('Signing disabled. This is unsafe on a public host.'));
  }
  if (secret) {
    store.setSetting('api.secret', seal(secret));
    store.db.exec('UPDATE client_sessions SET active = 0');
  }

  store.setSetting('api.appHashes', hashes);
  store.audit(auth.admin.username, 'settings.api', url, hashes ? 'build allowlist set' : 'build allowlist cleared', ctx.ip);
  ctx.redirect('/settings?ok=' + encodeURIComponent('Client API settings saved.'));
});

H.post('/totp/enable', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  const admin = store.adminQueries.byId.get(auth.admin.id);
  if (!sec.verifyTotp(admin.totp_secret, String(body.code || ''))) {
    return ctx.redirect('/settings?ok=' + encodeURIComponent('Code rejected — check the authenticator clock.'));
  }
  store.adminQueries.setTotp.run(admin.totp_secret, 1, admin.id);
  store.audit(auth.admin.username, '2fa.enable', admin.username, null, ctx.ip);
  ctx.redirect('/settings?ok=' + encodeURIComponent('Two-factor authentication enabled.'));
});

H.post('/totp/disable', async (ctx, body) => {
  const auth = requireAdmin(ctx, body);
  if (!auth) return;
  store.adminQueries.setTotp.run(null, 0, auth.admin.id);
  store.audit(auth.admin.username, '2fa.disable', auth.admin.username, null, ctx.ip);
  ctx.redirect('/settings?ok=' + encodeURIComponent('Two-factor authentication disabled.'));
});

/* ------------------------------------------------------------- client API --- */

function licenseState(lic) {
  if (!lic) return { ok: false, code: 'invalid', message: 'license not found' };
  if (lic.banned) return { ok: false, code: 'banned', message: 'license banned' };
  if (lic.revoked) return { ok: false, code: 'revoked', message: 'license revoked' };
  if (lic.expires_at && lic.expires_at < Date.now()) return { ok: false, code: 'expired', message: 'license expired' };
  return { ok: true };
}

function issueSession(lic, userId, hwid, ip, device, appHash) {
  const token = sec.randomToken(24);
  const now = Date.now();

  // One live session per license: a reconnect replaces the previous one instead
  // of stacking up. An admin can still revoke from the panel at any moment.
  store.clientQueries.killByLicense.run(lic.id);

  store.clientQueries.create.run(
    token, lic.id, userId, hwid || 'unknown', ip, device || null,
    now, now, now + CLIENT_SESSION_MS, appHash || null, now
  );
  store.licenseQueries.seen.run(now, ip, lic.id);
  return token;
}

function clientRestricted(ctx, key) {
  const limit = sec.rateLimit(`api:${ctx.ip}`, { windowMs: 60_000, max: 90 });
  if (!limit.ok) {
    deny(ctx, 429, 'rate limited');
    return true;
  }
  if (key) {
    const keyLimit = sec.rateLimit(`api-key:${key}`, { windowMs: 60_000, max: 40 });
    if (!keyLimit.ok) {
      deny(ctx, 429, 'rate limited');
      return true;
    }
  }
  return false;
}

/** The build fingerprint a client presents, if it sent one. */
const attestOf = (body) => String(body.attest || '').trim().toLowerCase().slice(0, 128);

/* Logged once per build so the admin can paste it into the allowlist. */
const seenHashes = new Set();

function noteAttestation(hash, ctx) {
  if (!hash || seenHashes.has(hash)) return;
  if (String(store.getSetting('api.appHashes', '') || '').trim() !== '') return;
  seenHashes.add(hash);
  store.audit('client', 'client.build_seen', hash, 'paste into Settings -> allowed builds to enforce', ctx.ip);
}

/**
 * Re-checks everything about an existing session. Returns { fail: [...] } on
 * rejection, or { session, lic } when the client may continue.
 */
function revalidate(ctx, body) {
  const token = String(body.sessionid || '').trim().slice(0, 64);
  const hwid = String(body.hwid || '').trim().slice(0, 128);
  if (!token) return { fail: [400, 'missing session', 'session'] };

  const session = store.clientQueries.get.get(token);
  if (!session || !session.active) return { fail: [401, 'session ended', 'session'] };

  const now = Date.now();
  if (session.expires_at && session.expires_at < now) {
    store.clientQueries.kill.run(token);
    return { fail: [401, 'session expired', 'session'] };
  }

  if (session.hwid !== hwid) {
    store.clientQueries.kill.run(token);
    store.audit('client', 'client.denied.hwid', String(session.license_id), hwid || '(none)', ctx.ip);
    return { fail: [401, 'hardware id mismatch', 'hwid'] };
  }

  if (!appHashAllowed(session.app_hash)) {
    store.clientQueries.kill.run(token);
    store.audit('client', 'client.denied.integrity', session.app_hash || '(none)', 'verify', ctx.ip);
    return { fail: [403, 'build not authorised', 'integrity'] };
  }

  const lic = store.licenseQueries.byId.get(session.license_id);
  const state = licenseState(lic);
  if (!state.ok) {
    store.clientQueries.kill.run(token);
    store.audit('client', `client.denied.${state.code}`, lic ? lic.license_key : token, null, ctx.ip);
    return { fail: [401, state.message, state.code] };
  }

  return { session, lic };
}

H.post('/api/v1/auth/init', async (ctx, body) => {
  const check = verifyClient(ctx, body);
  if (!check.ok) return deny(ctx, 401, check.reason, 'signature');
  if (clientRestricted(ctx)) return;

  const hash = attestOf(body);
  if (!appHashAllowed(hash)) {
    store.audit('client', 'client.denied.integrity', hash || '(none)', 'init', ctx.ip);
    return deny(ctx, 403, 'build not authorised', 'integrity');
  }
  noteAttestation(hash, ctx);

  sendSigned(ctx, {
    success: true,
    time: Date.now(),
    version: store.getSetting('api.version', '1.0'),
    signed: check.strict,
    sessionMs: CLIENT_SESSION_MS,
    verifyMs: CLIENT_FRESH_MS
  });
});

H.post('/api/v1/auth/license', async (ctx, body) => {
  const check = verifyClient(ctx, body);
  if (!check.ok) return deny(ctx, 401, check.reason, 'signature');

  const key = String(body.key || '').trim().toUpperCase().slice(0, 64);
  const hwid = String(body.hwid || '').trim().slice(0, 128);
  const device = String(body.device || '').trim().slice(0, 120);
  const hash = attestOf(body);

  if (!key) return deny(ctx, 400, 'missing key', 'invalid');
  if (!appHashAllowed(hash)) {
    store.audit('client', 'client.denied.integrity', hash || '(none)', key, ctx.ip);
    return deny(ctx, 403, 'build not authorised', 'integrity');
  }
  if (!hwid) return deny(ctx, 400, 'missing hardware id', 'hwid');
  if (clientRestricted(ctx, key)) return;

  const lic = store.licenseQueries.byKey.get(key);
  const state = licenseState(lic);
  if (!state.ok) {
    store.audit('client', `client.denied.${state.code}`, key, hwid, ctx.ip);
    return deny(ctx, 401, state.message, state.code);
  }
  if (lic.hwid && lic.hwid !== hwid) {
    store.audit('client', 'client.denied.hwid', key, hwid, ctx.ip);
    return deny(ctx, 401, 'hardware id mismatch', 'hwid');
  }
  if (!lic.hwid) store.licenseQueries.bindHwid.run(hwid, lic.id);

  noteAttestation(hash, ctx);
  const token = issueSession(lic, null, hwid, ctx.ip, device, hash);
  store.audit('client', 'client.granted', key, `${hwid} ${device || ''}`.trim(), ctx.ip);

  sendSigned(ctx, {
    success: true,
    sessionid: token,
    tier: lic.tier,
    expiresAt: lic.expires_at,
    sessionExpiresAt: Date.now() + CLIENT_SESSION_MS,
    verifyMs: CLIENT_FRESH_MS,
    username: null
  });
});

H.post('/api/v1/auth/login', async (ctx, body) => {
  const check = verifyClient(ctx, body);
  if (!check.ok) return deny(ctx, 401, check.reason, 'signature');

  const username = String(body.username || '').trim().slice(0, 32);
  const password = String(body.password || '');
  const hwid = String(body.hwid || '').trim().slice(0, 128);
  const device = String(body.device || '').trim().slice(0, 120);
  const hash = attestOf(body);

  if (!username) return deny(ctx, 400, 'missing username', 'invalid');
  if (!appHashAllowed(hash)) {
    store.audit('client', 'client.denied.integrity', hash || '(none)', username, ctx.ip);
    return deny(ctx, 403, 'build not authorised', 'integrity');
  }
  if (!hwid) return deny(ctx, 400, 'missing hardware id', 'hwid');
  if (clientRestricted(ctx, username)) return;

  const user = store.userQueries.byName.get(username);
  const ok = user ? sec.verifyPassword(password, user.pass_hash) : (sec.verifyPassword(password, DUMMY_HASH), false);

  if (!ok) {
    store.audit('client', 'client.login_failed', username, hwid, ctx.ip);
    return deny(ctx, 401, 'invalid username or password', 'invalid');
  }
  if (user.frozen) {
    store.audit('client', 'client.denied.frozen', username, null, ctx.ip);
    return deny(ctx, 401, 'account frozen', 'frozen');
  }
  if (!user.license_id) {
    return deny(ctx, 401, 'no license attached', 'nolicense');
  }

  const lic = store.licenseQueries.byId.get(user.license_id);
  const state = licenseState(lic);
  if (!state.ok) {
    store.audit('client', `client.denied.${state.code}`, username, null, ctx.ip);
    return deny(ctx, 401, state.message, state.code);
  }
  if (lic.hwid && lic.hwid !== hwid) {
    store.audit('client', 'client.denied.hwid', username, hwid, ctx.ip);
    return deny(ctx, 401, 'hardware id mismatch', 'hwid');
  }
  if (!lic.hwid) store.licenseQueries.bindHwid.run(hwid, lic.id);

  store.userQueries.touchLogin.run(Date.now(), ctx.ip, user.id);
  noteAttestation(hash, ctx);
  const token = issueSession(lic, user.id, hwid, ctx.ip, device, hash);
  store.audit('client', 'client.login', username, `${hwid} ${device || ''}`.trim(), ctx.ip);

  sendSigned(ctx, {
    success: true,
    sessionid: token,
    tier: lic.tier,
    expiresAt: lic.expires_at,
    sessionExpiresAt: Date.now() + CLIENT_SESSION_MS,
    verifyMs: CLIENT_FRESH_MS,
    username: user.username
  });
});

/**
 * The gate endpoint. The client must call this before showing the menu and
 * keep calling it while the menu is open. Everything is re-checked here.
 */
function verifyHandler(ctx, body) {
  const check = verifyClient(ctx, body);
  if (!check.ok) return deny(ctx, 401, check.reason, 'signature');

  const limit = sec.rateLimit(`api-verify:${ctx.ip}`, { windowMs: 60_000, max: 150 });
  if (!limit.ok) return deny(ctx, 429, 'rate limited');

  const out = revalidate(ctx, body);
  if (out.fail) return deny(ctx, out.fail[0], out.fail[1], out.fail[2]);

  const now = Date.now();
  store.clientQueries.touch.run(now, now, now + CLIENT_SESSION_MS, out.session.token);
  store.licenseQueries.seen.run(now, ctx.ip, out.lic.id);

  sendSigned(ctx, {
    success: true,
    tier: out.lic.tier,
    expiresAt: out.lic.expires_at,
    sessionExpiresAt: now + CLIENT_SESSION_MS,
    serverTime: now,
    verifyMs: CLIENT_FRESH_MS
  });
}

H.post('/api/v1/auth/verify', verifyHandler);
H.post('/api/v1/auth/heartbeat', verifyHandler);

H.post('/api/v1/auth/logout', async (ctx, body) => {
  const check = verifyClient(ctx, body);
  if (!check.ok) return deny(ctx, 401, check.reason, 'signature');
  const token = String(body.sessionid || '').trim().slice(0, 64);
  if (token) store.clientQueries.kill.run(token);
  sendSigned(ctx, { success: true });
});

/* ------------------------------------------------------------- loader API --- */

const LOADER_SESSION_MS = 30 * 60_000;
const BUILD_FILES = ['libClient.so', 'inject'];

/**
 * The loader talks to this instead of the game client auth path. It proves a
 * license key, gets a short bearer token, and receives the active build with
 * absolute download URLs. The game client keeps its own session, so updating
 * from the loader never kicks a running game.
 */
function loaderManifest(ctx, build, token) {
  if (!build) return null;
  const base = publicUrl(ctx).replace(/\/+$/, '');
  return {
    id: build.id,
    version: build.version,
    notes: build.notes || '',
    files: [
      {
        name: 'libClient.so',
        size: build.lib_size,
        sha256: build.lib_sha256,
        url: `${base}/api/v1/loader/file/libClient.so?token=${encodeURIComponent(token)}`
      },
      {
        name: 'inject',
        size: build.inject_size,
        sha256: build.inject_sha256,
        url: `${base}/api/v1/loader/file/inject?token=${encodeURIComponent(token)}`
      }
    ]
  };
}

H.post('/api/v1/loader/auth', async (ctx, body) => {
  const check = verifyClient(ctx, body);
  if (!check.ok) return deny(ctx, 401, check.reason, 'signature');

  const key = String(body.key || '').trim().toUpperCase().slice(0, 64);
  const hwid = String(body.hwid || '').trim().slice(0, 128);
  const device = String(body.device || '').trim().slice(0, 120);

  if (!key) return deny(ctx, 400, 'missing license key', 'invalid');
  if (!hwid) return deny(ctx, 400, 'missing hardware id', 'hwid');

  const ipLimit = sec.rateLimit(`loader-auth:${ctx.ip}`, { windowMs: 60_000, max: 30 });
  if (!ipLimit.ok) return deny(ctx, 429, 'rate limited', 'ratelimit');
  const keyLimit = sec.rateLimit(`loader-auth-key:${key}`, { windowMs: 60_000, max: 15 });
  if (!keyLimit.ok) return deny(ctx, 429, 'rate limited', 'ratelimit');

  const lic = store.licenseQueries.byKey.get(key);
  const state = licenseState(lic);
  if (!state.ok) {
    store.audit('loader', `loader.denied.${state.code}`, key, hwid, ctx.ip);
    return deny(ctx, 401, state.message, state.code);
  }
  if (lic.hwid && lic.hwid !== hwid) {
    store.audit('loader', 'loader.denied.hwid', key, hwid, ctx.ip);
    return deny(ctx, 401, 'license bound to another device', 'hwid');
  }
  if (!lic.hwid) store.licenseQueries.bindHwid.run(hwid, lic.id);

  const token = sec.randomToken(24);
  const now = Date.now();
  store.loaderQueries.killByLicense.run(lic.id);
  store.loaderQueries.create.run(token, lic.id, hwid, ctx.ip, device || null, now, now + LOADER_SESSION_MS);
  store.licenseQueries.seen.run(now, ctx.ip, lic.id);

  const build = store.buildQueries.active.get() || null;
  store.audit('loader', 'loader.auth', key, `${hwid} ${device || ''}`.trim(), ctx.ip);

  sendSigned(ctx, {
    success: true,
    sessionid: token,
    tier: lic.tier,
    expiresAt: lic.expires_at,
    sessionExpiresAt: now + LOADER_SESSION_MS,
    build: loaderManifest(ctx, build, token)
  });
});

H.get('/api/v1/loader/file/:name', (ctx) => {
  const limit = sec.rateLimit(`loader-file:${ctx.ip}`, { windowMs: 60_000, max: 120 });
  if (!limit.ok) return ctx.text('rate limited', 429);

  const token = String(ctx.query.get('token') || '').trim().slice(0, 64);
  const session = token ? store.loaderQueries.get.get(token) : null;
  if (!session || !session.active) return ctx.text('unauthorized', 401);

  const now = Date.now();
  if (session.expires_at < now) {
    store.loaderQueries.kill.run(token);
    return ctx.text('session expired', 401);
  }

  const lic = store.licenseQueries.byId.get(session.license_id);
  const state = licenseState(lic);
  if (!state.ok) {
    store.loaderQueries.killByLicense.run(session.license_id);
    return ctx.text(state.message, 401);
  }

  const build = store.buildQueries.active.get();
  if (!build) return ctx.text('no active build', 404);

  const name = ctx.params.name;
  if (!BUILD_FILES.includes(name)) return ctx.text('unknown file', 404);

  const file = buildFilePath(build, name);
  if (!fs.existsSync(file)) return ctx.text('file missing on server', 404);

  const stat = fs.statSync(file);
  ctx.res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${name}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Build-Version': build.version,
    'X-Build-Sha256': name === 'libClient.so' ? build.lib_sha256 : build.inject_sha256
  });
  fs.createReadStream(file).pipe(ctx.res);
  ctx.sent = true;

  store.buildQueries.bumpDownloads.run(build.id);
  store.audit('loader', 'loader.download', lic.license_key, `${build.version} ${name}`, ctx.ip);
});

H.get('/healthz', (ctx) => ctx.json({ ok: true, time: Date.now(), name: 'loopix-panel' }));

/* ------------------------------------------------------------------ server --- */

const server = http.createServer(async (req, res) => {
  let pathname = '/';
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = url.pathname.replace(/\/+$/, '') || '/';

    H.securityHeaders(res, req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https');

    if (pathname.startsWith('/static/')) {
      if (H.serveStatic(PUBLIC_DIR, pathname.replace('/static/', ''), res)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }

    const globalLimit = sec.rateLimit(`global:${H.clientIp(req)}`, { windowMs: 60_000, max: 300 });
    if (!globalLimit.ok) {
      res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': String(globalLimit.retryAfter) });
      return res.end('slow down');
    }

    const found = H.match(req.method, pathname);
    if (!found.handler) {
      const ctx = new H.Context(req, res, { url });
      return ctx.html(views.errorPage({
        status: found.methodNotAllowed ? 405 : 404,
        message: found.methodNotAllowed ? 'Method not allowed.' : 'No such page.'
      }), found.methodNotAllowed ? 405 : 404);
    }

    const ctx = new H.Context(req, res, { url, params: found.params || {} });
    let body = {};
    if (req.method === 'POST') {
      body = found.raw
        ? await H.readRawBody(req, found.maxBody || MAX_UPLOAD)
        : await H.readBody(req);
    }
    await found.handler(ctx, body);
  } catch (err) {
    const status = err.statusCode || 500;
    if (status >= 500) console.error(`[${new Date().toISOString()}] ${req.method} ${pathname} — ${err.stack || err}`);
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(status >= 500 ? 'internal error' : err.message);
    } else {
      res.end();
    }
  }
});

/* -------------------------------------------------------------------- boot --- */

/*
 * Connection handling.
 *
 * Node closes an idle keep-alive socket after 5 s by default. Cloudflare keeps
 * its edge connections open far longer and reuses a socket the origin has
 * already dropped, which shows up as random 502/522 pages while the process
 * still reports "online". Staying above Cloudflare's idle window keeps reuse
 * safe.
 */
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 120_000;

server.on('clientError', (err, socket) => {
  if (socket && socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

server.on('error', (err) => {
  /*
   * A failed bind (EADDRINUSE, EACCES, ...) leaves the process alive with no
   * listener: pm2 reports "online", the port answers nothing, and the site
   * looks dead. Exit so the supervisor restarts it and the log tells the story.
   */
  console.error(`[server] ${err.code || err.name}: ${err.message} - exiting`);
  process.exit(1);
});

/*
 * Watchdog.
 *
 * Everything here is synchronous: SQLite writes and scrypt hashing run on the
 * event loop. A wedged database lock therefore freezes the loop, the listener
 * stops accepting, and the site looks dead while pm2 still says "online". If
 * the loop stalls past the threshold, exit so the supervisor replaces it.
 */
const LOOP_TICK_MS = 5000;
const LOOP_STALL_MS = 30000;
let loopTick = Date.now();
setInterval(() => { loopTick = Date.now(); }, LOOP_TICK_MS).unref();
setInterval(() => {
  const stall = Date.now() - loopTick - LOOP_TICK_MS;
  if (stall > LOOP_STALL_MS) {
    console.error(`[watchdog] event loop stalled for ${stall} ms - exiting so pm2 can restart`);
    process.exit(1);
  }
}, LOOP_TICK_MS).unref();

function handleCli() {
  const [, , flag, arg] = process.argv;

  if (flag === '--migrate') {
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);

    console.log(`\ndatabase ready  ${store.DATA_DIR}`);
    console.log(`tables (${tables.length})  ${tables.join(', ')}\n`);
    for (const table of ['admins', 'licenses', 'builds', 'loader_sessions', 'client_sessions', 'audit']) {
      if (!tables.includes(table)) continue;
      const { c } = store.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
      console.log(`  ${table.padEnd(16)} ${c}`);
    }
    console.log('\nschema and additive migrations are up to date\n');
    process.exit(0);
  }

  if (flag === '--create-admin') {
    const username = arg || process.env.LOOPIX_ADMIN_USER || 'admin';
    if (findAdmin(username)) {
      console.log(`admin "${username}" already exists`);
      process.exit(1);
    }
    const password = `${sec.randomToken(12)}Aa1!`;
    store.adminQueries.insert.run(username, sec.hashPassword(password), Date.now());
    store.audit('cli', 'admin.create', username, null, 'cli');
    console.log(`\ncreated admin "${username}"\npassword: ${password}\n`);
    console.log('Store it now — it will not be shown again.\n');
    process.exit(0);
  }

  if (flag === '--reset-password') {
    const admin = findAdmin(arg || '');
    if (!admin) {
      console.error(`no such admin: ${arg || '(none given)'}`);
      process.exit(1);
    }
    const password = `${sec.randomToken(12)}Aa1!`;
    store.adminQueries.setPassword.run(sec.hashPassword(password), admin.id);
    for (const row of store.sessionQueries.forAdmin.all(admin.id)) store.sessionQueries.remove.run(row.id);
    store.audit('cli', 'admin.password.reset', arg, null, 'cli');
    console.log(`\npassword for "${arg}": ${password}\n`);
    console.log('Every existing panel session was signed out.\n');
    process.exit(0);
  }
  if (flag === '--show-secret') {
    const secret = ensureApiSecret();
    console.log(`\nclient API secret\n${unseal(store.getSetting('api.secret', ''))}\n`);
    if (secret) console.log('(freshly generated — paste it into NativeGuard.cpp key 3)\n');
    process.exit(0);
  }

  if (flag === '--rotate-secret') {
    const secret = sec.randomToken(32);
    store.setSetting('api.secret', seal(secret));
    store.db.exec('UPDATE client_sessions SET active = 0');
    store.audit('cli', 'settings.api.secret', 'panel', 'rotated, all sessions cut', 'cli');
    console.log(`\nnew client API secret\n${secret}\n`);
    console.log('Every live client session was cut. Rebuild the APK with this value.\n');
    process.exit(0);
  }
}

handleCli();

const boot = ensureAdmin();
const bootSecret = ensureApiSecret();

// Clients that stop sending heartbeats fall off the live list.
setInterval(() => {
  store.clientQueries.purgeStale.run(Date.now() - CONFIG.clientIdleMs, Date.now());
  store.loaderQueries.purgeStale.run(Date.now());
  sec.sweepBuckets();
}, 60_000).unref();

server.listen(CONFIG.port, CONFIG.host, () => {
  console.log('');
  console.log('  LOOPIX CLIENT — control panel');
  console.log('  ----------------------------------------');
  console.log(`  listening   http://${CONFIG.host}:${CONFIG.port}`);
  console.log(`  data        ${store.DATA_DIR}`);
  console.log('  client api  signed (HMAC-SHA256 both directions)');
  if (boot) {
    console.log('');
    console.log('  first-run admin created');
    console.log(`  username    ${boot.username}`);
    console.log(`  password    ${boot.password}`);
    console.log('  store this now — it is not shown again');
  }
  if (bootSecret) {
    console.log('');
    console.log('  signing secret generated');
    console.log(`  secret      ${bootSecret}`);
    console.log('  paste it into app/src/main/jni/NativeGuard.cpp key 3');
  }
  console.log('');
});

function shutdown() {
  console.log('\nshutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && reason.stack ? reason.stack : reason);
});

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.stack ? err.stack : err);
  process.exit(1);
});

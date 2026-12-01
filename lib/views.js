'use strict';

/**
 * Server-rendered views. No client framework, no inline styles or scripts —
 * everything survives a strict CSP.
 */

const esc = (value) =>
  String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * Content hash of the stylesheet, set once at boot. Appending it to the URL
 * means a browser can cache the CSS hard but still picks up a new build.
 */
let assetVersion = '1';
const setAssetVersion = (value) => { assetVersion = String(value || '1'); };
const asset = (name) => `/static/${name}?v=${assetVersion}`;

const fmtDate = (ms) => {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const fmtDays = (ms) => {
  if (!ms) return 'lifetime';
  const days = Math.ceil((Number(ms) - Date.now()) / 86_400_000);
  if (days < 0) return `expired ${Math.abs(days)}d ago`;
  if (days === 0) return 'expires today';
  return `${days}d left`;
};

const pill = (label, tone) => `<span class="pill pill-${tone}">${esc(label)}</span>`;

function layout({ title, user, csrf, active, body, notice }) {
  const nav = [
    ['/', 'Dashboard'],
    ['/licenses', 'Licenses'],
    ['/accounts', 'Accounts'],
    ['/sessions', 'Sessions'],
    ['/audit', 'Audit log'],
    ['/settings', 'Settings']
  ];

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} — Loopix Panel</title>
<link rel="icon" href="${asset('logo.png')}">
<link rel="stylesheet" href="${asset('style.css')}">
</head>
<body>
<div class="shell">
  <aside class="side">
    <a class="brand" href="/">
      <img src="${asset('logo.png')}" alt="" width="34" height="34">
      <span><b>LOOPIX</b><i>CONTROL PANEL</i></span>
    </a>
    <nav>
      ${nav.map(([href, label]) =>
        `<a href="${href}" class="${active === href ? 'on' : ''}">${esc(label)}</a>`
      ).join('')}
    </nav>
    <div class="side-foot">
      <div class="who"><span>signed in</span><b>${esc(user)}</b></div>
      <form method="post" action="/logout">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <button class="btn ghost" type="submit">Sign out</button>
      </form>
    </div>
  </aside>
  <main class="main">
    ${notice ? `<div class="notice">${esc(notice)}</div>` : ''}
    ${body}
  </main>
</div>
</body>
</html>`;
}

function loginPage({ error, csrf, locked, ip }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Sign in — Loopix Panel</title>
<link rel="stylesheet" href="${asset('style.css')}">
</head>
<body class="auth-body">
<main class="auth-card">
  <img class="auth-logo" src="${asset('logo.png')}" alt="Loopix" width="96" height="96">
  <h1>LOOPIX <span>CONTROL</span></h1>
  <p class="muted">Restricted area. All access attempts are logged.</p>
  ${error ? `<div class="alert">${esc(error)}</div>` : ''}
  ${locked ? `<div class="alert">Locked until ${esc(locked)}.</div>` : ''}
  <form method="post" action="/login" autocomplete="off">
    <input type="hidden" name="csrf" value="${esc(csrf)}">
    <label>Username
      <input name="username" required maxlength="64" autofocus autocomplete="username">
    </label>
    <label>Password
      <input name="password" type="password" required maxlength="200" autocomplete="current-password">
    </label>
    <label>2FA code <small>(if enabled)</small>
      <input name="totp" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code">
    </label>
    <button class="btn" type="submit">Unlock panel</button>
  </form>
  <p class="foot">${esc(ip || '')}</p>
</main>
</body>
</html>`;
}

function dashboardPage({ stats, recentAudit, liveSessions, apiBase, notices }) {
  return `
  <header class="page-head">
    <div>
      <h1>Dashboard</h1>
      <p class="muted">Licenses, accounts, live devices.</p>
    </div>
    <a class="btn" href="/licenses">Manage licenses</a>
  </header>

  ${notices || ''}

  <section class="grid">
    <div class="card stat"><span>Total keys</span><b>${stats.total}</b></div>
    <div class="card stat"><span>Active</span><b class="good">${stats.active}</b></div>
    <div class="card stat"><span>Expiring &lt; 7d</span><b class="warn">${stats.expiring}</b></div>
    <div class="card stat"><span>Banned</span><b class="bad">${stats.banned}</b></div>
    <div class="card stat"><span>Accounts</span><b>${stats.users}</b></div>
    <div class="card stat"><span>Devices online</span><b class="good">${liveSessions}</b></div>
  </section>

  <section class="cols">
    <div class="card">
      <h2>Recent activity</h2>
      ${recentAudit.length === 0
        ? '<p class="muted">Nothing logged yet.</p>'
        : `<table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th></tr></thead><tbody>
          ${recentAudit.map((row) => `
            <tr>
              <td class="mono">${esc(fmtDate(row.ts))}</td>
              <td>${esc(row.actor || '—')}</td>
              <td>${esc(row.action)}</td>
              <td class="mono">${esc(row.target || '—')}</td>
            </tr>`).join('')}
          </tbody></table>`}
    </div>

    <div class="card">
      <h2>Client endpoint</h2>
      <p class="muted small">Point the Android client at this base URL. It is the only auth backend —
      no third-party service is involved.</p>
      <p class="copy mono">${esc(apiBase)}</p>
      <dl class="kv">
        <dt>init</dt><dd class="mono">POST /api/v1/auth/init</dd>
        <dt>login</dt><dd class="mono">POST /api/v1/auth/login</dd>
        <dt>license</dt><dd class="mono">POST /api/v1/auth/license</dd>
        <dt>heartbeat</dt><dd class="mono">POST /api/v1/auth/heartbeat</dd>
      </dl>
    </div>
  </section>`;
}

function licensesPage({ licenses, stats, query, page, pages, csrf }) {
  const rows = licenses.map((lic) => {
    const state = lic.banned
      ? pill('banned', 'bad')
      : lic.revoked
        ? pill('revoked', 'warn')
        : lic.expired
          ? pill('expired', 'warn')
          : pill('active', 'good');

    const actions = [
      ['ban', lic.banned ? 'Unban' : 'Ban', lic.banned ? 'ghost' : 'warn'],
      ['revoke', lic.revoked ? 'Restore' : 'Revoke', 'ghost'],
      ['resethwid', 'Reset HWID', 'ghost'],
      ['extend', '+30d', 'ghost'],
      ['delete', 'Delete', 'danger']
    ].map(([action, label, cls]) => `
      <form method="post" action="/licenses/${lic.id}/${action}" class="inline"
            ${action === 'delete' ? 'data-confirm="Delete this license permanently?"' : ''}>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <button class="btn tiny ${cls}" type="submit">${esc(label)}</button>
      </form>`).join('');

    return `<tr>
      <td class="mono key">${esc(lic.key)}</td>
      <td>${esc(lic.tier)}</td>
      <td>${state}</td>
      <td class="mono">${esc(lic.hwid || 'unbound')}</td>
      <td class="nowrap">${lic.expiresAt ? `${esc(fmtDate(lic.expiresAt))}<small class="muted"> ${esc(fmtDays(lic.expiresAt))}</small>` : 'lifetime'}</td>
      <td class="mono">${esc(lic.lastSeenAt ? fmtDate(lic.lastSeenAt) : '—')}</td>
      <td class="actions">${actions}</td>
    </tr>`;
  }).join('');

  return `
  <header class="page-head">
    <div>
      <h1>Licenses</h1>
      <p class="muted">${stats.active} active of ${stats.total}</p>
    </div>
  </header>

  <section class="card">
    <h2>Generate keys</h2>
    <form method="post" action="/licenses/create" class="row">
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <label>Amount<input name="count" type="number" min="1" max="50" value="1" required></label>
      <label>Days<input name="days" type="number" min="0" max="3650" value="30" required></label>
      <label>Tier
        <select name="tier">
          <option value="standard">standard</option>
          <option value="premium">premium</option>
          <option value="reseller">reseller</option>
        </select>
      </label>
      <label class="grow">Note<input name="note" maxlength="120" placeholder="optional"></label>
      <button class="btn" type="submit">Create</button>
    </form>
    <p class="muted small">Days = 0 creates a lifetime key.</p>
  </section>

  <section class="card">
    <div class="table-head">
      <h2>${stats.total} keys</h2>
      <form method="get" action="/licenses" class="search">
        <input name="q" value="${esc(query || '')}" placeholder="search key, hwid, note">
        <button class="btn tiny" type="submit">Search</button>
      </form>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Key</th><th>Tier</th><th>State</th><th>HWID</th><th>Expires</th><th>Last seen</th><th>Actions</th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="7" class="muted">No licenses yet.</td></tr>'}</tbody>
      </table>
    </div>
    ${pages > 1 ? `<div class="pager">
      ${Array.from({ length: pages }, (_, i) => i + 1).map((n) =>
        `<a class="${n === page ? 'on' : ''}" href="/licenses?page=${n}${query ? `&q=${encodeURIComponent(query)}` : ''}">${n}</a>`
      ).join('')}
    </div>` : ''}
  </section>`;
}

function accountsPage({ accounts, page, pages, csrf, total }) {
  return `
  <header class="page-head">
    <div><h1>Accounts</h1><p class="muted">${total} username / password logins, each bound to a license.</p></div>
  </header>

  <section class="card">
    <h2>Create account</h2>
    <form method="post" action="/accounts/create" class="row">
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <label class="grow">Username<input name="username" required minlength="3" maxlength="32" pattern="[A-Za-z0-9_.-]+"></label>
      <label class="grow">Password<input name="password" type="password" required minlength="8" maxlength="200"></label>
      <label class="grow">License key <input name="license" maxlength="40" placeholder="LOOPIX-XXXX-XXXX-XXXX-XXXX — optional"></label>
      <button class="btn" type="submit">Create</button>
    </form>
    <p class="muted small">Leave the license blank and attach one later from the row actions.</p>
  </section>

  <section class="card">
    <h2>Accounts</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Username</th><th>License</th><th>State</th><th>Last login</th><th>Actions</th></tr></thead>
        <tbody>
        ${accounts.length === 0
          ? '<tr><td colspan="5" class="muted">No accounts yet.</td></tr>'
          : accounts.map((u) => {
              const state = u.frozen
                ? pill('frozen', 'bad')
                : u.banned
                  ? pill('license banned', 'bad')
                  : u.revoked
                    ? pill('license revoked', 'warn')
                    : !u.license_key
                      ? pill('no license', 'warn')
                      : pill('active', 'good');
              return `<tr>
                <td class="mono">${esc(u.username)}</td>
                <td class="mono">${esc(u.license_key || '—')}</td>
                <td>${state}</td>
                <td class="mono">${esc(u.last_login_at ? fmtDate(u.last_login_at) : 'never')}</td>
                <td class="actions">
                  <form method="post" action="/accounts/${u.id}/freeze" class="inline">
                    <input type="hidden" name="csrf" value="${esc(csrf)}">
                    <button class="btn tiny ${u.frozen ? 'ghost' : 'warn'}" type="submit">${u.frozen ? 'Unfreeze' : 'Freeze'}</button>
                  </form>
                  <form method="post" action="/accounts/${u.id}/password" class="inline">
                    <input type="hidden" name="csrf" value="${esc(csrf)}">
                    <button class="btn tiny ghost" type="submit">Reset password</button>
                  </form>
                  <form method="post" action="/accounts/${u.id}/delete" class="inline" data-confirm="Delete this account?">
                    <input type="hidden" name="csrf" value="${esc(csrf)}">
                    <button class="btn tiny danger" type="submit">Delete</button>
                  </form>
                </td>
              </tr>`;
            }).join('')}
        </tbody>
      </table>
    </div>
    ${pages > 1 ? `<div class="pager">
      ${Array.from({ length: pages }, (_, i) => i + 1).map((n) =>
        `<a class="${n === page ? 'on' : ''}" href="/accounts?page=${n}">${n}</a>`
      ).join('')}
    </div>` : ''}
  </section>`;
}

function sessionsPage({ sessions, csrf }) {
  return `
  <header class="page-head">
    <div><h1>Live devices</h1><p class="muted">Clients currently holding a valid session.</p></div>
  </header>
  <section class="card">
    <div class="table-wrap">
      <table>
        <thead><tr><th>Account</th><th>License</th><th>HWID</th><th>Device</th><th>IP</th><th>Last ping</th><th></th></tr></thead>
        <tbody>
        ${sessions.length === 0
          ? '<tr><td colspan="7" class="muted">No active sessions.</td></tr>'
          : sessions.map((s) => `<tr>
              <td class="mono">${esc(s.username || 'key auth')}</td>
              <td class="mono key">${esc(s.license_key)}</td>
              <td class="mono">${esc(s.hwid)}</td>
              <td>${esc(s.device || '—')}</td>
              <td class="mono">${esc(s.ip || '—')}</td>
              <td class="mono">${esc(fmtDate(s.last_seen))}</td>
              <td class="actions">
                <form method="post" action="/sessions/kill" class="inline">
                  <input type="hidden" name="csrf" value="${esc(csrf)}">
                  <input type="hidden" name="token" value="${esc(s.token)}">
                  <button class="btn tiny danger" type="submit">Kill</button>
                </form>
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
  </section>`;
}

function auditPage({ rows, page, pages }) {
  return `
  <header class="page-head">
    <div><h1>Audit log</h1><p class="muted">Every mutation, in order. Append-only.</p></div>
  </header>
  <section class="card">
    <div class="table-wrap">
      <table>
        <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th><th>IP</th></tr></thead>
        <tbody>
        ${rows.length === 0
          ? '<tr><td colspan="6" class="muted">Empty.</td></tr>'
          : rows.map((r) => `<tr>
              <td class="mono">${esc(fmtDate(r.ts))}</td>
              <td>${esc(r.actor || '—')}</td>
              <td>${esc(r.action)}</td>
              <td class="mono">${esc(r.target || '—')}</td>
              <td>${esc(r.detail || '')}</td>
              <td class="mono">${esc(r.ip || '—')}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
    ${pages > 1 ? `<div class="pager">
      ${Array.from({ length: pages }, (_, i) => i + 1).map((n) =>
        `<a class="${n === page ? 'on' : ''}" href="/audit?page=${n}">${n}</a>`
      ).join('')}
    </div>` : ''}
  </section>`;
}

function settingsPage({ csrf, totpEnabled, totpSecret, admin, apiBase, secretSet, secretPlain, appHashes, message }) {
  return `
  <header class="page-head">
    <div><h1>Settings</h1><p class="muted">Panel security and client API.</p></div>
  </header>

  ${message ? `<div class="notice">${esc(message)}</div>` : ''}

  <section class="card">
    <h2>Two-factor authentication</h2>
    ${totpEnabled
      ? `<p>${pill('enabled', 'good')} A 6-digit code is required at sign-in.</p>
         <form method="post" action="/totp/disable" class="inline">
           <input type="hidden" name="csrf" value="${esc(csrf)}">
           <button class="btn danger" type="submit">Disable 2FA</button>
         </form>`
      : `<p>${pill('disabled', 'warn')} Add this secret to your authenticator, then confirm a code.</p>
         <p class="copy mono">${esc(totpSecret)}</p>
         <form method="post" action="/totp/enable" class="row">
           <input type="hidden" name="csrf" value="${esc(csrf)}">
           <label>6-digit code<input name="code" inputmode="numeric" maxlength="6" required></label>
           <button class="btn" type="submit">Enable</button>
         </form>`}
  </section>

  <section class="card">
    <h2>Change password</h2>
    <form method="post" action="/settings/password" class="stack">
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <label>Current password<input name="current" type="password" required></label>
      <label>New password <small>(min 12 chars)</small><input name="next" type="password" minlength="12" required></label>
      <label>Repeat new password<input name="confirm" type="password" minlength="12" required></label>
      <div class="row end"><button class="btn" type="submit">Update password</button></div>
    </form>
    <p class="muted small">Signed in as <b>${esc(admin)}</b>. Changing the password signs out every other session.</p>
  </section>

  <section class="card">
    <h2>Client API</h2>
    <p class="muted small">Base URL the Android client should use.</p>
    <p class="copy mono">${esc(apiBase)}</p>

    <p class="muted small">
      Signing is ${secretSet
        ? '<b class="good">on</b> — every request and response is HMAC-SHA256 signed and every request must carry a fresh timestamp and nonce.'
        : '<b class="bad">off</b> — anyone can stand up a fake server and the client will believe it. Turn this on.'}
    </p>

    ${secretSet ? `<p class="muted small">Paste this into <code>NativeGuard.cpp</code> key 3. Rotating it cuts every live session and requires a rebuild.</p>
    <p class="copy mono">${esc(secretPlain)}</p>` : ''}

    <form method="post" action="/settings/api" class="stack">
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <label>Public base URL<input name="publicUrl" placeholder="https://panel.example.com" value="${esc(apiBase)}"></label>
      <label>Signing secret
        <small>(leave blank to keep the current one)</small>
        <input name="secret" type="text" autocomplete="new-password" placeholder="${secretSet ? 'configured — leave blank to keep' : 'not set'}">
      </label>
      <label>Allowed build fingerprints
        <small>(one SHA-256 per line — empty accepts every build; fill from the audit log after the first launch)</small>
        <textarea name="appHashes" rows="3" spellcheck="false">${esc(appHashes)}</textarea>
      </label>
      <div class="row end">
        <button class="btn ghost" type="submit" name="rotateSecret" value="1" formnovalidate>Rotate secret</button>
        <button class="btn ghost" type="submit" name="clearSecret" value="1" formnovalidate>Disable signing</button>
        <button class="btn" type="submit">Save</button>
      </div>
    </form>
    <p class="muted small">Rows <code>client.build_seen</code> in the audit log are the fingerprints of apps that
    have connected. Paste one here to lock the panel to your build only.</p>
  </section>`;
}

function passwordRevealPage({ username, password }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>New password — Loopix Panel</title>
<link rel="stylesheet" href="${asset('style.css')}">
</head>
<body class="auth-body">
<main class="auth-card wide">
  <img class="auth-logo" src="${asset('logo.png')}" alt="Loopix" width="72" height="72">
  <h1>PASSWORD <span>RESET</span></h1>
  <p class="muted">Hand this credential to the account holder now. It is stored hashed and
  cannot be shown again — reset it again if you lose it.</p>
  <dl class="kv">
    <dt>Account</dt><dd class="mono">${esc(username)}</dd>
  </dl>
  <p class="copy mono big">${esc(password)}</p>
  <p class="muted small">The client was signed out of every live session for this account.</p>
  <a class="btn" href="/accounts">Back to accounts</a>
</main>
</body>
</html>`;
}

function errorPage({ status, message }) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${status}</title><link rel="stylesheet" href="${asset('style.css')}"></head>
<body class="auth-body"><main class="auth-card">
<h1>${status}</h1><p class="muted">${esc(message)}</p>
<a class="btn" href="/">Back to panel</a>
</main></body></html>`;
}

module.exports = {
  esc,
  fmtDate,
  fmtDays,
  pill,
  setAssetVersion,
  layout,
  loginPage,
  dashboardPage,
  licensesPage,
  accountsPage,
  sessionsPage,
  auditPage,
  settingsPage,
  passwordRevealPage,
  errorPage
};

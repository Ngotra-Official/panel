'use strict';

/**
 * Server-rendered views. No client framework, no inline styles or scripts —
 * everything survives a strict CSP. Icons are inline SVG symbols, so the
 * panel has zero external requests.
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

const fmtBytes = (bytes) => {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
};

const pill = (label, tone) => `<span class="pill pill-${tone}">${esc(label)}</span>`;

/* ------------------------------------------------------------------ icons --- */

const ICON_PATHS = {
  grid: '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M14 9l3 3"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.6a3.5 3.5 0 0 1 0 6.8M17.6 20a6.5 6.5 0 0 0-3.1-5.5"/>',
  device: '<rect x="2.5" y="4" width="19" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  package: '<path d="M12 2.7l8.5 4.9v8.8L12 21.3l-8.5-4.9V7.6z"/><path d="M3.7 7.8L12 12.6l8.3-4.8M12 12.6V21"/>',
  list: '<path d="M9 6h12M9 12h12M9 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v2.2M12 19.3v2.2M4.2 4.2l1.6 1.6M18.2 18.2l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.2 19.8l1.6-1.6M18.2 5.8l1.6-1.6"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  download: '<path d="M12 4v12M7 11l5 5 5-5M4 20h16"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v5M14 11v5"/>',
  bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7M21 3v6h-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.2 1.2"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.2-1.2"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>'
};

const icon = (name, cls = '') =>
  `<svg class="ico ${cls}" aria-hidden="true" focusable="false"><use href="#i-${name}"/></svg>`;

function sprite() {
  return `<svg class="sprite" aria-hidden="true" focusable="false" width="0" height="0">
    ${Object.entries(ICON_PATHS)
      .map(([name, path]) => `<symbol id="i-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${path}</symbol>`)
      .join('')}
  </svg>`;
}

/* ----------------------------------------------------------------- layout --- */

function navLink(active, href, iconName, label) {
  return `<a href="${href}" class="${active === href ? 'on' : ''}">
    ${icon(iconName)}
    <span>${esc(label)}</span>
  </a>`;
}

function layout({ title, user, csrf, active, body, notice }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#08060d">
<title>${esc(title)} — Loopix Panel</title>
<link rel="icon" href="${asset('logo.png')}">
<link rel="stylesheet" href="${asset('style.css')}">
</head>
<body class="app-body">
${sprite()}
<input type="checkbox" id="navtoggle" class="nav-state" aria-hidden="true">

<div class="shell">
  <aside class="side">
    <a class="brand" href="/">
      <img src="${asset('logo.png')}" alt="" width="36" height="36">
      <span><b>LOOPIX</b><i>CONTROL PANEL</i></span>
    </a>

    <nav class="nav">
      ${navLink(active, '/', 'grid', 'Dashboard')}
      ${navLink(active, '/builds', 'package', 'Builds')}
      ${navLink(active, '/licenses', 'key', 'Licenses')}
      ${navLink(active, '/accounts', 'users', 'Accounts')}
      ${navLink(active, '/sessions', 'device', 'Devices')}
      ${navLink(active, '/audit', 'list', 'Audit log')}
      ${navLink(active, '/settings', 'gear', 'Settings')}
    </nav>

    <div class="side-foot">
      <div class="who">
        <span>signed in</span>
        <b>${esc(user)}</b>
      </div>
      <form method="post" action="/logout">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <button class="btn ghost block" type="submit">${icon('logout')} Sign out</button>
      </form>
    </div>
  </aside>

  <label class="scrim" for="navtoggle" aria-hidden="true"></label>

  <main class="main">
    <header class="mobile-bar">
      <label class="menu-btn" for="navtoggle" aria-label="Open menu">${icon('menu')}</label>
      <span class="mobile-brand"><img src="${asset('logo.png')}" alt="" width="24" height="24"><b>LOOPIX</b></span>
    </header>
    ${notice ? `<div class="notice">${esc(notice)}</div>` : ''}
    ${body}
  </main>
</div>
</body>
</html>`;
}

/* ------------------------------------------------------------------- auth --- */

function authShell({ title, body, wide }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#08060d">
<title>${esc(title)} — Loopix Panel</title>
<link rel="icon" href="${asset('logo.png')}">
<link rel="stylesheet" href="${asset('style.css')}">
</head>
<body class="auth-body">
${sprite()}
<main class="auth-card${wide ? ' wide' : ''}">
${body}
</main>
</body>
</html>`;
}

function loginPage({ error, csrf, locked, ip }) {
  return authShell({
    title: 'Sign in',
    body: `
  <span class="auth-badge">${icon('lock')}</span>
  <img class="auth-logo" src="${asset('logo.png')}" alt="Loopix" width="84" height="84">
  <h1>LOOPIX <span>CONTROL</span></h1>
  <p class="muted auth-sub">Restricted area. All access attempts are logged.</p>
  ${error ? `<div class="alert">${esc(error)}</div>` : ''}
  ${locked ? `<div class="alert">Locked until ${esc(locked)}.</div>` : ''}
  <form method="post" action="/login" autocomplete="off">
    <input type="hidden" name="csrf" value="${esc(csrf)}">
    <label>Username
      <input name="username" required maxlength="64" autofocus autocomplete="username" placeholder="admin">
    </label>
    <label>Password
      <input name="password" type="password" required maxlength="200" autocomplete="current-password" placeholder="••••••••">
    </label>
    <label>2FA code <small>(if enabled)</small>
      <input name="totp" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" placeholder="000000">
    </label>
    <button class="btn block" type="submit">${icon('shield')} Unlock panel</button>
  </form>
  <p class="foot">${esc(ip || '')}</p>`
  });
}

/* -------------------------------------------------------------- dashboard --- */

function dashboardPage({ stats, recentAudit, liveSessions, apiBase, notices, build, loaderDownloads }) {
  const buildLabel = build
    ? `${pill(build.version, 'good')} <span class="muted small">${esc(fmtBytes(build.lib_size + build.inject_size))}</span>`
    : pill('none published', 'warn');

  return `
  <header class="page-head">
    <div class="page-title">
      <span class="ico-badge">${icon('grid')}</span>
      <div>
        <h1>Dashboard</h1>
        <p class="muted">Licenses, accounts, builds and live devices.</p>
      </div>
    </div>
    <div class="page-actions">
      <a class="btn ghost" href="/sessions">${icon('device')} Devices</a>
      <a class="btn" href="/builds">${icon('upload')} Publish build</a>
    </div>
  </header>

  ${notices || ''}

  <section class="grid stats">
    <div class="card stat"><span class="stat-ico">${icon('key')}</span><span>Total keys</span><b>${stats.total}</b></div>
    <div class="card stat"><span class="stat-ico good">${icon('check')}</span><span>Active</span><b class="good">${stats.active}</b></div>
    <div class="card stat"><span class="stat-ico warn">${icon('clock')}</span><span>Expiring &lt; 7d</span><b class="warn">${stats.expiring}</b></div>
    <div class="card stat"><span class="stat-ico bad">${icon('shield')}</span><span>Banned</span><b class="bad">${stats.banned}</b></div>
    <div class="card stat"><span class="stat-ico">${icon('users')}</span><span>Accounts</span><b>${stats.users}</b></div>
    <div class="card stat"><span class="stat-ico good">${icon('device')}</span><span>Devices online</span><b class="good">${liveSessions}</b></div>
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

    <div class="stack-col">
      <div class="card">
        <h2>Active build</h2>
        <div class="build-line">
          <span class="ico-badge sm">${icon('package')}</span>
          <div>
            <div class="build-version">${buildLabel}</div>
            <div class="muted small">${build ? `published ${esc(fmtDate(build.created_at))} · ${build.downloads || 0} downloads` : 'upload binaries from the Builds page'}</div>
          </div>
        </div>
        <dl class="kv">
          <dt>loader auth</dt><dd class="mono">POST /api/v1/loader/auth</dd>
          <dt>loader file</dt><dd class="mono">GET /api/v1/loader/file/:name</dd>
          <dt>loader pings</dt><dd class="mono">${loaderDownloads || 0} total</dd>
        </dl>
        <a class="btn ghost block" href="/builds">${icon('package')} Manage builds</a>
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
    </div>
  </section>`;
}

/* ----------------------------------------------------------------- builds --- */

function buildsPage({ builds, csrf, activeBuild, stats, message }) {
  const rows = builds.map((b) => {
    const isActive = Boolean(b.active);
    return `<tr class="${isActive ? 'row-active' : ''}">
      <td class="mono build-ver">${esc(b.version)}</td>
      <td>${isActive ? pill('active', 'good') : pill('staged', 'warn')}</td>
      <td class="mono nowrap">${esc(b.lib_name)} <small class="muted">${esc(fmtBytes(b.lib_size))}</small></td>
      <td class="mono nowrap">${esc(b.inject_name)} <small class="muted">${esc(fmtBytes(b.inject_size))}</small></td>
      <td class="mono nowrap">${esc(b.downloads || 0)}</td>
      <td class="mono nowrap">${esc(fmtDate(b.created_at))}</td>
      <td class="actions">
        ${isActive
          ? `<span class="btn tiny ghost disabled">${icon('check')} live</span>`
          : `<form method="post" action="/builds/${b.id}/activate" class="inline">
               <input type="hidden" name="csrf" value="${esc(csrf)}">
               <button class="btn tiny" type="submit">${icon('bolt')} Activate</button>
             </form>`}
        <a class="btn tiny ghost" href="/builds/${b.id}/file/libClient.so">${icon('download')} .so</a>
        <a class="btn tiny ghost" href="/builds/${b.id}/file/inject">${icon('download')} inject</a>
        <form method="post" action="/builds/${b.id}/delete" class="inline" data-confirm="Delete build ${esc(b.version)} and its files?">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <button class="btn tiny danger" type="submit" aria-label="Delete build">${icon('trash')}</button>
        </form>
      </td>
    </tr>`;
  }).join('');

  return `
  <header class="page-head">
    <div class="page-title">
      <span class="ico-badge">${icon('package')}</span>
      <div>
        <h1>Builds</h1>
        <p class="muted">Publish client binaries. The loader pulls the active build after license auth.</p>
      </div>
    </div>
    <div class="page-actions">
      <span class="pill pill-good">${stats.total} builds</span>
    </div>
  </header>

  ${message ? `<div class="notice">${esc(message)}</div>` : ''}

  <section class="card">
    <h2>Upload a build</h2>
    <form method="post" action="/builds/upload" enctype="multipart/form-data" class="stack">
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <div class="row">
        <label>Version<input name="version" required maxlength="40" placeholder="1.2.0" autocomplete="off"></label>
        <label class="grow">Release notes<input name="notes" maxlength="300" placeholder="optional changelog"></label>
        <label class="check"><input type="checkbox" name="activate" value="1" checked> Publish immediately</label>
      </div>

      <div class="drop-grid">
        <label class="drop">
          <span class="drop-ico">${icon('upload')}</span>
          <b>libClient.so</b>
          <small>arm64 shared object · ELF</small>
          <input type="file" name="lib" accept=".so,application/octet-stream" required>
        </label>
        <label class="drop">
          <span class="drop-ico">${icon('upload')}</span>
          <b>inject</b>
          <small>arm64 injector binary · ELF</small>
          <input type="file" name="inject" accept="application/octet-stream" required>
        </label>
      </div>

      <div class="row end">
        <span class="muted small grow">Max 32 MB per file. Files are hashed and stored under <code>data/builds/</code>.</span>
        <button class="btn" type="submit">${icon('plus')} Upload build</button>
      </div>
    </form>
  </section>

  <section class="card">
    <div class="table-head">
      <h2>Published builds</h2>
      <span class="muted small">${activeBuild ? `active: ${esc(activeBuild.version)}` : 'no active build'}</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Version</th><th>State</th><th>Client</th><th>Injector</th><th>Downloads</th><th>Created</th><th>Actions</th></tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="7" class="muted">No builds yet. Upload one above.</td></tr>'}</tbody>
      </table>
    </div>
  </section>`;
}

/* --------------------------------------------------------------- licenses --- */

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
    <div class="page-title">
      <span class="ico-badge">${icon('key')}</span>
      <div>
        <h1>Licenses</h1>
        <p class="muted">${stats.active} active of ${stats.total}</p>
      </div>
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
      <button class="btn" type="submit">${icon('plus')} Create</button>
    </form>
    <p class="muted small">Days = 0 creates a lifetime key.</p>
  </section>

  <section class="card">
    <div class="table-head">
      <h2>${stats.total} keys</h2>
      <form method="get" action="/licenses" class="search">
        <input name="q" value="${esc(query || '')}" placeholder="search key, hwid, note">
        <button class="btn tiny" type="submit" aria-label="Search">${icon('search')}</button>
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

/* --------------------------------------------------------------- accounts --- */

function accountsPage({ accounts, page, pages, csrf, total }) {
  return `
  <header class="page-head">
    <div class="page-title">
      <span class="ico-badge">${icon('users')}</span>
      <div>
        <h1>Accounts</h1>
        <p class="muted">${total} username / password logins, each bound to a license.</p>
      </div>
    </div>
  </header>

  <section class="card">
    <h2>Create account</h2>
    <form method="post" action="/accounts/create" class="row">
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <label class="grow">Username<input name="username" required minlength="3" maxlength="32" pattern="[A-Za-z0-9_.-]+"></label>
      <label class="grow">Password<input name="password" type="password" required minlength="8" maxlength="200"></label>
      <label class="grow">License key <input name="license" maxlength="40" placeholder="LOOPIX-XXXX-XXXX-XXXX-XXXX — optional"></label>
      <button class="btn" type="submit">${icon('plus')} Create</button>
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

/* --------------------------------------------------------------- sessions --- */

function sessionsPage({ sessions, csrf }) {
  return `
  <header class="page-head">
    <div class="page-title">
      <span class="ico-badge">${icon('device')}</span>
      <div>
        <h1>Live devices</h1>
        <p class="muted">Clients currently holding a valid session.</p>
      </div>
    </div>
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

/* ------------------------------------------------------------------ audit --- */

function auditPage({ rows, page, pages }) {
  return `
  <header class="page-head">
    <div class="page-title">
      <span class="ico-badge">${icon('list')}</span>
      <div>
        <h1>Audit log</h1>
        <p class="muted">Every mutation, in order. Append-only.</p>
      </div>
    </div>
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

/* --------------------------------------------------------------- settings --- */

function settingsPage({ csrf, totpEnabled, totpSecret, admin, apiBase, secretSet, secretPlain, appHashes, message, activeBuild }) {
  return `
  <header class="page-head">
    <div class="page-title">
      <span class="ico-badge">${icon('gear')}</span>
      <div>
        <h1>Settings</h1>
        <p class="muted">Panel security, client API and loader link.</p>
      </div>
    </div>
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

    ${secretSet ? `<p class="muted small">Paste this into the loader's <code>PANEL_SECRET</code> constant and the native client's key 3. Rotating it cuts every live session and requires a rebuild.</p>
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
  </section>

  <section class="card">
    <h2>Loader link</h2>
    <p class="muted small">The loader authenticates with a license key, then downloads the active build. Set these two constants in <code>Android/loader/src/com/client/loader/MainActivity.java</code> and rebuild the APK.</p>
    <dl class="kv">
      <dt>PANEL_URL</dt><dd class="mono">${esc(apiBase)}</dd>
      <dt>PANEL_SECRET</dt><dd class="mono">${secretSet ? '(copy the signing secret above)' : '(signing disabled)'}</dd>
      <dt>auth</dt><dd class="mono">POST /api/v1/loader/auth</dd>
      <dt>download</dt><dd class="mono">GET /api/v1/loader/file/:name</dd>
      <dt>active build</dt><dd class="mono">${activeBuild ? esc(activeBuild.version) : 'none — upload one from Builds'}</dd>
    </dl>
  </section>`;
}

/* ---------------------------------------------------------------- reveal --- */

function passwordRevealPage({ username, password }) {
  return authShell({
    title: 'New password',
    wide: true,
    body: `
  <span class="auth-badge">${icon('key')}</span>
  <img class="auth-logo" src="${asset('logo.png')}" alt="Loopix" width="72" height="72">
  <h1>PASSWORD <span>RESET</span></h1>
  <p class="muted">Hand this credential to the account holder now. It is stored hashed and
  cannot be shown again — reset it again if you lose it.</p>
  <dl class="kv">
    <dt>Account</dt><dd class="mono">${esc(username)}</dd>
  </dl>
  <p class="copy mono big">${esc(password)}</p>
  <p class="muted small">The client was signed out of every live session for this account.</p>
  <a class="btn block" href="/accounts">Back to accounts</a>`
  });
}

function errorPage({ status, message }) {
  return authShell({
    title: String(status),
    body: `
  <span class="auth-badge">${icon('shield')}</span>
  <h1>${esc(status)}</h1>
  <p class="muted">${esc(message)}</p>
  <a class="btn block" href="/">Back to panel</a>`
  });
}

module.exports = {
  esc,
  fmtDate,
  fmtDays,
  fmtBytes,
  pill,
  icon,
  setAssetVersion,
  layout,
  loginPage,
  dashboardPage,
  buildsPage,
  licensesPage,
  accountsPage,
  sessionsPage,
  auditPage,
  settingsPage,
  passwordRevealPage,
  errorPage
};

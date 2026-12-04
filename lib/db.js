'use strict';

/**
 * Data layer. SQLite through Node's built-in driver — no native build step,
 * no third-party packages.
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.LOOPIX_DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'panel.db'));

db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA synchronous = NORMAL');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admins (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE,
  pass_hash     TEXT    NOT NULL,
  totp_secret   TEXT,
  totp_enabled  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER,
  last_login_ip TEXT,
  failed        INTEGER NOT NULL DEFAULT 0,
  locked_until  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  admin_id   INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  csrf       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip         TEXT,
  ua         TEXT
);

CREATE TABLE IF NOT EXISTS licenses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  license_key  TEXT    NOT NULL UNIQUE,
  tier         TEXT    NOT NULL DEFAULT 'standard',
  hwid         TEXT,
  note         TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  revoked      INTEGER NOT NULL DEFAULT 0,
  banned       INTEGER NOT NULL DEFAULT 0,
  activations  INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  last_ip      TEXT,
  created_by   TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash     TEXT    NOT NULL,
  license_id    INTEGER REFERENCES licenses(id) ON DELETE SET NULL,
  frozen        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER,
  last_ip       TEXT,
  created_by    TEXT
);

CREATE TABLE IF NOT EXISTS client_sessions (
  token      TEXT    PRIMARY KEY,
  license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  hwid       TEXT    NOT NULL,
  ip         TEXT,
  device     TEXT,
  started_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS audit (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  ts     INTEGER NOT NULL,
  actor  TEXT,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  ip     TEXT
);

/* Published client builds. Binaries live on disk under data/builds/<id>/. */
CREATE TABLE IF NOT EXISTS builds (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  version       TEXT    NOT NULL,
  lib_name      TEXT    NOT NULL DEFAULT 'libClient.so',
  lib_size      INTEGER NOT NULL,
  lib_sha256    TEXT    NOT NULL,
  inject_name   TEXT    NOT NULL DEFAULT 'inject',
  inject_size   INTEGER NOT NULL,
  inject_sha256 TEXT    NOT NULL,
  notes         TEXT,
  active        INTEGER NOT NULL DEFAULT 0,
  downloads     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  created_by    TEXT
);

/* Bearer sessions handed to the loader after it proves a license key. */
CREATE TABLE IF NOT EXISTS loader_sessions (
  token      TEXT    PRIMARY KEY,
  license_id INTEGER NOT NULL REFERENCES licenses(id) ON DELETE CASCADE,
  hwid       TEXT    NOT NULL,
  ip         TEXT,
  device     TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_licenses_state   ON licenses(revoked, banned);
CREATE INDEX IF NOT EXISTS idx_users_license    ON users(license_id);
CREATE INDEX IF NOT EXISTS idx_audit_ts         ON audit(ts DESC);
CREATE INDEX IF NOT EXISTS idx_client_active    ON client_sessions(active, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_builds_active    ON builds(active, id DESC);
CREATE INDEX IF NOT EXISTS idx_loader_active    ON loader_sessions(active, expires_at);
`);

/* ----------------------------------------------------------------- migration */

/**
 * Additive migrations only. Existing panel databases keep working across
 * versions because every upgrade is a nullable ADD COLUMN.
 */
function ensureColumns(table, columns) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
  for (const [name, ddl] of Object.entries(columns)) {
    if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
  }
}

ensureColumns('client_sessions', {
  expires_at: 'INTEGER',
  app_hash: 'TEXT',
  verify_count: 'INTEGER NOT NULL DEFAULT 0',
  last_verify: 'INTEGER'
});

/* ------------------------------------------------------------------ settings */

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

/* -------------------------------------------------------------------- admins */

const adminQueries = {
  byName: db.prepare('SELECT * FROM admins WHERE username = ?'),
  byId: db.prepare('SELECT * FROM admins WHERE id = ?'),
  insert: db.prepare('INSERT INTO admins (username, pass_hash, created_at) VALUES (?, ?, ?)'),
  countAll: db.prepare('SELECT COUNT(*) AS c FROM admins'),
  touchLogin: db.prepare('UPDATE admins SET last_login_at = ?, last_login_ip = ?, failed = 0, locked_until = 0 WHERE id = ?'),
  registerFailure: db.prepare('UPDATE admins SET failed = failed + 1, locked_until = ? WHERE id = ?'),
  setPassword: db.prepare('UPDATE admins SET pass_hash = ?, failed = 0, locked_until = 0 WHERE id = ?'),
  setTotp: db.prepare('UPDATE admins SET totp_secret = ?, totp_enabled = ? WHERE id = ?')
};

/* ----------------------------------------------------------- panel sessions */

const sessionQueries = {
  insert: db.prepare(
    'INSERT INTO sessions (id, admin_id, csrf, created_at, expires_at, ip, ua) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ),
  get: db.prepare('SELECT * FROM sessions WHERE id = ?'),
  touch: db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?'),
  remove: db.prepare('DELETE FROM sessions WHERE id = ?'),
  purgeExpired: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  list: db.prepare(`
    SELECT s.*, a.username FROM sessions s
    JOIN admins a ON a.id = s.admin_id
    ORDER BY s.created_at DESC LIMIT 50
  `),
  forAdmin: db.prepare('SELECT * FROM sessions WHERE admin_id = ?')
};

/* ------------------------------------------------------------------ licenses */

const licenseQueries = {
  insert: db.prepare(`
    INSERT INTO licenses (license_key, tier, note, created_at, expires_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?)
  `),
  byId: db.prepare('SELECT * FROM licenses WHERE id = ?'),
  byKey: db.prepare('SELECT * FROM licenses WHERE license_key = ?'),
  delete: db.prepare('DELETE FROM licenses WHERE id = ?'),
  setFlag: db.prepare('UPDATE licenses SET revoked = ? WHERE id = ?'),
  setBan: db.prepare('UPDATE licenses SET banned = ? WHERE id = ?'),
  resetHwid: db.prepare('UPDATE licenses SET hwid = NULL WHERE id = ?'),
  extend: db.prepare('UPDATE licenses SET expires_at = ? WHERE id = ?'),
  bindHwid: db.prepare('UPDATE licenses SET hwid = ?, activations = activations + 1 WHERE id = ?'),
  seen: db.prepare('UPDATE licenses SET last_seen_at = ?, last_ip = ? WHERE id = ?'),
  list: db.prepare('SELECT * FROM licenses ORDER BY id DESC LIMIT ? OFFSET ?'),
  search: db.prepare(`
    SELECT * FROM licenses
    WHERE license_key LIKE ? OR hwid LIKE ? OR note LIKE ?
    ORDER BY id DESC LIMIT ? OFFSET ?
  `),
  countSearch: db.prepare(`
    SELECT COUNT(*) AS c FROM licenses
    WHERE license_key LIKE ? OR hwid LIKE ? OR note LIKE ?
  `),
  stats: db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN revoked = 0 AND banned = 0 AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN banned = 1 THEN 1 ELSE 0 END) AS banned,
      SUM(CASE WHEN revoked = 1 THEN 1 ELSE 0 END) AS revoked,
      SUM(CASE WHEN revoked = 0 AND banned = 0 AND expires_at IS NOT NULL AND expires_at BETWEEN ? AND ? THEN 1 ELSE 0 END) AS expiring
    FROM licenses
  `)
};

/* --------------------------------------------------------------------- users */

const userQueries = {
  insert: db.prepare(
    'INSERT INTO users (username, pass_hash, license_id, created_at, created_by) VALUES (?, ?, ?, ?, ?)'
  ),
  byName: db.prepare('SELECT * FROM users WHERE username = ?'),
  byId: db.prepare('SELECT * FROM users WHERE id = ?'),
  list: db.prepare(`
    SELECT u.*, l.license_key, l.tier, l.expires_at, l.banned, l.revoked
    FROM users u LEFT JOIN licenses l ON l.id = u.license_id
    ORDER BY u.id DESC LIMIT ? OFFSET ?
  `),
  count: db.prepare('SELECT COUNT(*) AS c FROM users'),
  setFrozen: db.prepare('UPDATE users SET frozen = ? WHERE id = ?'),
  setPassword: db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?'),
  setLicense: db.prepare('UPDATE users SET license_id = ? WHERE id = ?'),
  touchLogin: db.prepare('UPDATE users SET last_login_at = ?, last_ip = ? WHERE id = ?'),
  remove: db.prepare('DELETE FROM users WHERE id = ?')
};

/* ---------------------------------------------------------- client sessions */

const clientQueries = {
  create: db.prepare(`
    INSERT INTO client_sessions
      (token, license_id, user_id, hwid, ip, device, started_at, last_seen, active, expires_at, app_hash, last_verify)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `),
  get: db.prepare('SELECT * FROM client_sessions WHERE token = ?'),
  touch: db.prepare(`
    UPDATE client_sessions
    SET last_seen = ?, last_verify = ?, expires_at = ?, verify_count = verify_count + 1, active = 1
    WHERE token = ?
  `),
  kill: db.prepare('UPDATE client_sessions SET active = 0 WHERE token = ?'),
  killByLicense: db.prepare('UPDATE client_sessions SET active = 0 WHERE license_id = ?'),
  listActive: db.prepare(`
    SELECT cs.*, l.license_key, l.tier, u.username
    FROM client_sessions cs
    JOIN licenses l ON l.id = cs.license_id
    LEFT JOIN users u ON u.id = cs.user_id
    WHERE cs.active = 1
    ORDER BY cs.last_seen DESC LIMIT 200
  `),
  countActive: db.prepare('SELECT COUNT(*) AS c FROM client_sessions WHERE active = 1'),
  countForLicense: db.prepare(
    'SELECT COUNT(*) AS c FROM client_sessions WHERE license_id = ? AND active = 1'
  ),
  purgeStale: db.prepare(`
    UPDATE client_sessions SET active = 0
    WHERE active = 1 AND (last_seen < ? OR (expires_at IS NOT NULL AND expires_at < ?))
  `)
};

/* -------------------------------------------------------------------- builds */

const buildQueries = {
  insert: db.prepare(`
    INSERT INTO builds
      (version, lib_name, lib_size, lib_sha256, inject_name, inject_size, inject_sha256, notes, active, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  byId: db.prepare('SELECT * FROM builds WHERE id = ?'),
  list: db.prepare('SELECT * FROM builds ORDER BY id DESC LIMIT ? OFFSET ?'),
  count: db.prepare('SELECT COUNT(*) AS c FROM builds'),
  active: db.prepare('SELECT * FROM builds WHERE active = 1 ORDER BY id DESC LIMIT 1'),
  clearActive: db.prepare('UPDATE builds SET active = 0'),
  activate: db.prepare('UPDATE builds SET active = 1 WHERE id = ?'),
  remove: db.prepare('DELETE FROM builds WHERE id = ?'),
  bumpDownloads: db.prepare('UPDATE builds SET downloads = downloads + 1 WHERE id = ?'),
  stats: db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS active,
           SUM(downloads) AS downloads
    FROM builds
  `)
};

/* ----------------------------------------------------------- loader sessions */

const loaderQueries = {
  create: db.prepare(`
    INSERT INTO loader_sessions (token, license_id, hwid, ip, device, created_at, expires_at, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  `),
  get: db.prepare('SELECT * FROM loader_sessions WHERE token = ?'),
  kill: db.prepare('UPDATE loader_sessions SET active = 0 WHERE token = ?'),
  killByLicense: db.prepare('UPDATE loader_sessions SET active = 0 WHERE license_id = ?'),
  purgeStale: db.prepare('UPDATE loader_sessions SET active = 0 WHERE active = 1 AND expires_at < ?'),
  countActive: db.prepare('SELECT COUNT(*) AS c FROM loader_sessions WHERE active = 1')
};

/* --------------------------------------------------------------------- audit */

const auditQueries = {
  insert: db.prepare('INSERT INTO audit (ts, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)'),
  recent: db.prepare('SELECT * FROM audit ORDER BY ts DESC LIMIT ?'),
  count: db.prepare('SELECT COUNT(*) AS c FROM audit'),
  page: db.prepare('SELECT * FROM audit ORDER BY ts DESC LIMIT ? OFFSET ?')
};

function audit(actor, action, target, detail, ip) {
  auditQueries.insert.run(Date.now(), actor || 'system', action, target || null, detail || null, ip || null);
}

function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

module.exports = {
  db,
  DATA_DIR,
  getSetting,
  setSetting,
  adminQueries,
  sessionQueries,
  licenseQueries,
  userQueries,
  clientQueries,
  buildQueries,
  loaderQueries,
  auditQueries,
  audit,
  transaction
};

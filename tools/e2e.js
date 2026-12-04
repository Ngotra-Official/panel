'use strict';

/*
 * Panel end-to-end check.
 *
 *   node tools/e2e.js
 *
 * Spins up a throwaway panel on a temp data dir, logs in, uploads the freshly
 * built libClient.so + inject, then exercises the loader API exactly the way
 * the APK does: signed auth, signed response, download both files, verify size
 * and sha256. Also checks that bad keys and bad signatures are rejected.
 */

const { spawn } = require('node:child_process');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PANEL = path.join(__dirname, '..');
const ANDROID = path.join(__dirname, '..', '..', 'Android');
const PORT = Number(process.env.E2E_PORT || 9137);
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'loopix-e2e-'));

process.env.LOOPIX_DATA_DIR = DATA;

const store = require(path.join(PANEL, 'lib', 'db.js'));

const LICENSE = 'LOOPIX-E2E0-0000-0000-0001';
const VERSION = '1.3.0';

store.licenseQueries.insert.run(LICENSE, 'premium', 'e2e seed', Date.now(), Date.now() + 30 * 86_400_000, 'e2e');
store.db.close();

const libPath = process.env.E2E_LIB || path.join(ANDROID, 'libs', 'arm64-v8a', 'libClient.so');
const injectPath = process.env.E2E_INJECT || path.join(ANDROID, 'injector', 'libs', 'arm64-v8a', 'inject');

for (const [name, file] of [['libClient.so', libPath], ['inject', injectPath]]) {
  if (!fs.existsSync(file)) {
    console.error(`\n  missing ${name}: ${file}`);
    console.error('  this check uploads the real client binaries.');
    console.error('  build them first (Client/Android: build.bat <ndk>), or point at copies with');
    console.error('  E2E_LIB=<path> E2E_INJECT=<path> node tools/e2e.js\n');
    process.exit(2);
  }
}

const libBytes = fs.readFileSync(libPath);
const injectBytes = fs.readFileSync(injectPath);

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let failures = 0;
function expect(name, cond, detail) {
  if (cond) {
    console.log('  ok    ' + name);
  } else {
    failures++;
    console.log('  FAIL  ' + name + (detail ? '  :: ' + detail : ''));
  }
}

const server = spawn(process.execPath, [path.join(PANEL, 'server.js')], {
  env: { ...process.env, LOOPIX_DATA_DIR: DATA, LOOPIX_PORT: String(PORT), LOOPIX_HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let bootLog = '';
const booted = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('panel did not boot\n' + bootLog)), 20_000);
  server.stdout.on('data', (chunk) => {
    bootLog += chunk.toString();
    if (/listening/.test(bootLog) && /^\s*password\s+\S+\s*$/m.test(bootLog) && /^\s*secret\s+\S+\s*$/m.test(bootLog)) {
      clearTimeout(timer);
      resolve();
    }
  });
  server.stderr.on('data', (chunk) => { bootLog += chunk.toString(); });
  server.on('exit', (code) => {
    if (code) reject(new Error('panel exited with ' + code + '\n' + bootLog));
  });
});

const jar = new Map();
const jarHeader = () => [...jar].map(([k, v]) => k + '=' + v).join('; ');

function request(method, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(jar.size ? { Cookie: jarHeader() } : {}), ...(options.headers || {}) };
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: pathname, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        for (const cookie of res.headers['set-cookie'] || []) {
          const pair = cookie.split(';')[0];
          const eq = pair.indexOf('=');
          if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function main() {
  await booted;

  const password = /^\s*password\s+(\S+)\s*$/m.exec(bootLog)[1];
  const secret = /^\s*secret\s+(\S+)\s*$/m.exec(bootLog)[1];

  const health = await request('GET', '/healthz');
  expect('healthz', health.status === 200, 'status ' + health.status);

  const loginPage = await request('GET', '/login');
  const csrfInput = /name="csrf" value="([^"]+)"/.exec(loginPage.body.toString('utf8'));
  expect('login page', loginPage.status === 200 && !!csrfInput && jar.has('loopix_csrf'));

  const form = new URLSearchParams({ csrf: csrfInput[1], username: 'admin', password }).toString();
  const login = await request('POST', '/login', {
    body: form,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form) },
  });
  expect('admin login', login.status === 302 || login.status === 303, 'status ' + login.status);

  const builds = await request('GET', '/builds');
  const csrf = /name="csrf" value="([^"]+)"/.exec(builds.body.toString('utf8'));
  expect('builds page', builds.status === 200 && !!csrf);

  // ---- multipart upload
  const boundary = '----e2e' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  const field = (name, value) => parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  const file = (name, filename, data) => parts.push(Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    data,
    Buffer.from('\r\n'),
  ]));

  field('csrf', csrf[1]);
  field('version', VERSION);
  field('notes', 'e2e upload');
  field('activate', '1');
  file('lib', 'libClient.so', libBytes);
  file('inject', 'inject', injectBytes);
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const uploadBody = Buffer.concat(parts);

  const upload = await request('POST', '/builds/upload', {
    body: uploadBody,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': uploadBody.length },
  });
  expect('build upload', upload.status === 302 || upload.status === 303,
    'status ' + upload.status + ' ' + upload.body.toString('utf8').slice(0, 200));

  // ---- loader auth (same body shape as MainActivity.panelAuth)
  const hwid = sha(Buffer.from('e2e-device')).slice(0, 32);
  const payload = JSON.stringify({
    key: LICENSE,
    hwid,
    device: 'e2e runner',
    ts: Date.now(),
    nonce: crypto.randomBytes(16).toString('hex'),
  });
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  const auth = await request('POST', '/api/v1/loader/auth', {
    body: payload,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'X-Loopix-Signature': signature,
    },
  });
  const authJson = JSON.parse(auth.body.toString('utf8'));
  expect('loader auth', auth.status === 200 && authJson.success === true, JSON.stringify(authJson).slice(0, 240));
  expect('build version', authJson.build && authJson.build.version === VERSION, authJson.build && authJson.build.version);

  const responseSig = auth.headers['x-loopix-signature'];
  expect('response signed', responseSig === crypto.createHmac('sha256', secret).update(auth.body).digest('hex'));

  for (const entry of authJson.build ? authJson.build.files : []) {
    const url = new URL(entry.url);
    const download = await request('GET', url.pathname + url.search);
    const actual = sha(download.body);
    expect(
      'download ' + entry.name,
      download.status === 200 && download.body.length === entry.size && actual === entry.sha256,
      `status ${download.status} size ${download.body.length}/${entry.size} sha ${actual.slice(0, 12)}`
    );
  }

  // ---- rejections
  const badKeyPayload = JSON.stringify({
    key: 'LOOPIX-BAD0-0000-0000-0000',
    hwid,
    ts: Date.now(),
    nonce: crypto.randomBytes(16).toString('hex'),
  });
  const badKey = await request('POST', '/api/v1/loader/auth', {
    body: badKeyPayload,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(badKeyPayload),
      'X-Loopix-Signature': crypto.createHmac('sha256', secret).update(badKeyPayload).digest('hex'),
    },
  });
  expect('unknown license rejected', badKey.status === 401, 'status ' + badKey.status);

  const tampered = JSON.stringify({ ...JSON.parse(payload), tier: 'reseller', ts: Date.now(), nonce: crypto.randomBytes(16).toString('hex') });
  const badSig = await request('POST', '/api/v1/loader/auth', {
    body: tampered,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(tampered),
      'X-Loopix-Signature': '00'.repeat(32),
    },
  });
  expect('bad signature rejected', badSig.status === 401, 'status ' + badSig.status);

  const noToken = await request('GET', '/api/v1/loader/file/libClient.so');
  expect('unsigned download rejected', noToken.status === 401, 'status ' + noToken.status);
}

main()
  .catch((err) => {
    failures++;
    console.log('  FAIL  ' + (err && err.message ? err.message : err));
  })
  .finally(async () => {
    server.kill();
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}

    console.log('');
    console.log(failures === 0 ? 'PASS  panel + loader end-to-end' : `FAIL  ${failures} check(s)`);
    process.exit(failures === 0 ? 0 : 1);
  });

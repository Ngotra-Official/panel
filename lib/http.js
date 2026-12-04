'use strict';

/**
 * Tiny HTTP toolkit: router, body parsing, cookies, responses, static files.
 * Deliberately dependency-free — the whole panel runs on node built-ins.
 */

const fs = require('node:fs');
const path = require('node:path');

/* ------------------------------------------------------------------ router --- */

const routes = [];

function add(method, pattern, handler, opts = {}) {
  const segments = pattern.split('/').filter(Boolean);
  routes.push({
    method,
    segments,
    handler,
    pattern,
    raw: Boolean(opts.raw),
    maxBody: opts.maxBody || 0
  });
}

const get = (p, h, opts) => add('GET', p, h, opts);
const post = (p, h, opts) => add('POST', p, h, opts);

/**
 * A POST route that receives the untouched request Buffer instead of a parsed
 * body. Needed for multipart uploads, which must never be UTF-8 decoded.
 */
const postRaw = (p, h, opts = {}) => add('POST', p, h, { ...opts, raw: true });

function match(method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  let pathMatched = false;
  for (const route of routes) {
    if (route.segments.length !== parts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < route.segments.length; i++) {
      const seg = route.segments[i];
      if (seg.startsWith(':')) params[seg.slice(1)] = decodeURIComponent(parts[i]);
      else if (seg !== parts[i]) { ok = false; break; }
    }
    if (!ok) continue;
    pathMatched = true;
    if (route.method === method) {
      return { handler: route.handler, params, raw: route.raw, maxBody: route.maxBody };
    }
  }
  return { handler: null, params: null, methodNotAllowed: pathMatched };
}

/* ------------------------------------------------------------------- body --- */

const MAX_BODY = 256 * 1024;

/**
 * The raw request bytes are needed to verify HMAC-signed client calls. Stash
 * them on a non-enumerable property so they never leak into loops, JSON
 * serialisation, or anything that iterates the body.
 */
function withRaw(body, raw) {
  Object.defineProperty(body, '__raw', {
    value: raw,
    enumerable: false,
    configurable: true,
    writable: false
  });
  return body;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!raw) return resolve(withRaw({}, raw));

      let parsed;
      try {
        if (type === 'application/json') parsed = JSON.parse(raw);
        else if (type === 'application/x-www-form-urlencoded') {
          parsed = {};
          for (const [k, v] of new URLSearchParams(raw)) parsed[k] = v;
        } else parsed = {};
      } catch {
        return reject(Object.assign(new Error('malformed body'), { statusCode: 400 }));
      }

      // Parsed bodies must be plain objects; arrays/scalars are rejected so
      // route handlers can dereference fields without guards.
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
      resolve(withRaw(parsed, raw));
    });
    req.on('error', reject);
  });
}

/* ----------------------------------------------------------------- raw body --- */

/**
 * Collects the request into a Buffer without touching its encoding. Used for
 * multipart uploads; the limit is enforced while streaming so a huge request
 * is cut off before it can exhaust memory.
 */
function readRawBody(req, maxBody = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBody) {
        reject(Object.assign(new Error('upload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Minimal multipart/form-data parser. Only the parts the panel needs: text
 * fields and file uploads. Binary-safe — file bytes are never decoded.
 */
function parseMultipart(buffer, contentType) {
  const fields = {};
  const files = {};
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { fields, files };

  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!match) return { fields, files };

  const boundary = Buffer.from('--' + (match[1] || match[2]).trim());
  let cursor = buffer.indexOf(boundary);

  while (cursor !== -1) {
    let start = cursor + boundary.length;

    // "--" right after a boundary marks the end of the payload.
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break;
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;

    const next = buffer.indexOf(boundary, start);
    if (next === -1) break;

    let part = buffer.subarray(start, next);
    if (part.length >= 2 && part[part.length - 2] === 0x0d && part[part.length - 1] === 0x0a) {
      part = part.subarray(0, part.length - 2);
    }

    const split = part.indexOf('\r\n\r\n');
    if (split !== -1) {
      const head = part.subarray(0, split).toString('utf8');
      const data = part.subarray(split + 4);
      const nameMatch = /name="([^"]*)"/i.exec(head);
      const fileMatch = /filename="([^"]*)"/i.exec(head);
      const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(head);

      if (nameMatch) {
        const name = nameMatch[1];
        if (fileMatch) {
          files[name] = {
            filename: fileMatch[1] || 'upload.bin',
            contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
            data
          };
        } else {
          fields[name] = data.toString('utf8');
        }
      }
    }
    cursor = next;
  }

  return { fields, files };
}

/* ---------------------------------------------------------------- cookies --- */

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) out[name] = decodeURIComponent(value);
  }
  return out;
}

function serializeCookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${opts.path || '/'}`);
  if (opts.maxAge != null) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${opts.sameSite || 'Strict'}`);
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}

/* --------------------------------------------------------------- context --- */

class Context {
  constructor(req, res, { params = {}, url }) {
    this.req = req;
    this.res = res;
    this.params = params;
    this.url = url;
    this.query = url.searchParams;
    this.cookies = parseCookies(req.headers.cookie);
    this.ip = clientIp(req);
    this.ua = String(req.headers['user-agent'] || '').slice(0, 300);
    this.secure = isSecure(req);
    this.state = {};
    this.sent = false;
  }

  header(name, value) {
    this.res.setHeader(name, value);
  }

  setCookie(name, value, opts) {
    const cookie = serializeCookie(name, value, { secure: this.secure, ...opts });
    const existing = this.res.getHeader('Set-Cookie');
    const list = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
    list.push(cookie);
    this.res.setHeader('Set-Cookie', list);
  }

  html(body, status = 200) {
    this.send(200, status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }, body);
  }

  json(value, status = 200) {
    this.send(status, status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(value));
  }

  text(body, status = 200) {
    this.send(status, status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, body);
  }

  redirect(location, status = 303) {
    this.res.statusCode = status;
    this.res.setHeader('Location', location);
    this.res.setHeader('Cache-Control', 'no-store');
    this.res.end();
    this.sent = true;
  }

  send(_a, status, headers, body) {
    if (this.sent) return;
    this.res.writeHead(status, headers);
    this.res.end(body);
    this.sent = true;
  }
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket.remoteAddress || 'unknown';
}

function isSecure(req) {
  if (req.socket.encrypted) return true;
  return String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

/* ----------------------------------------------------------------- static --- */

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function serveStatic(root, pathname, res) {
  const rel = pathname.replace(/^\/+/, '');
  if (!rel || rel.includes('..')) return false;
  const file = path.join(root, rel);
  if (!file.startsWith(root)) return false;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  const ext = path.extname(file).toLowerCase();
  const body = fs.readFileSync(file);
  const cacheable = ext === '.png' || ext === '.css' || ext === '.woff2' || ext === '.svg';
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    // Views append a content hash as ?v=, so a long cache is safe here.
    'Cache-Control': cacheable ? 'public, max-age=31536000, immutable' : 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
  return true;
}

/* ---------------------------------------------------------------- helpers --- */

function securityHeaders(res, secure) {
  res.setHeader('Content-Security-Policy', [
    "default-src 'none'",
    "style-src 'self'",
    "script-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

module.exports = {
  add,
  get,
  post,
  postRaw,
  match,
  readBody,
  readRawBody,
  parseMultipart,
  parseCookies,
  serializeCookie,
  Context,
  clientIp,
  serveStatic,
  securityHeaders
};

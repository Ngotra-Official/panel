'use strict';

/**
 * Password hashing, TOTP, tokens, constant-time compares, rate limiting.
 * Everything here is built on node:crypto — no external packages.
 */

const crypto = require('node:crypto');

/* ------------------------------------------------------------- passwords --- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem
  });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

function verifyPassword(password, stored) {
  try {
    const [scheme, N, r, p, saltB64, hashB64] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: SCRYPT.maxmem
    });
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------------- tokens --- */

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/* ------------------------------------------------------------------- TOTP --- */

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(input) {
  const clean = String(input).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of clean) {
    const idx = B32_ALPHABET.indexOf(char);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function totpCode(secret, step = 30, digits = 6, at = Date.now()) {
  const counter = Math.floor(at / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

function verifyTotp(secret, code, window = 1) {
  if (!secret || !code) return false;
  const clean = String(code).replace(/\D/g, '');
  if (clean.length !== 6) return false;
  const now = Date.now();
  for (let drift = -window; drift <= window; drift++) {
    const candidate = totpCode(secret, 30, 6, now + drift * 30_000);
    if (safeEqual(candidate, clean)) return true;
  }
  return false;
}

function newTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function otpauthUri(secret, account, issuer = 'Loopix Client') {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30'
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/* ------------------------------------------------------------------ keys --- */

// Crockford-ish alphabet: no I, L, O, U — nothing that misreads in a screenshot.
const KEY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function randomFromAlphabet(length) {
  let out = '';
  const bytes = crypto.randomBytes(length * 2);
  for (let i = 0; out.length < length && i < bytes.length; i++) {
    const value = bytes[i];
    if (value < 256 - (256 % KEY_ALPHABET.length)) {
      out += KEY_ALPHABET[value % KEY_ALPHABET.length];
    }
  }
  return out.length === length ? out : randomFromAlphabet(length);
}

function newLicenseKey(prefix = 'LOOPIX') {
  const groups = [4, 4, 4, 4].map((n) => randomFromAlphabet(n));
  return `${prefix}-${groups.join('-')}`;
}

/* ----------------------------------------------------------- rate limiter --- */

const buckets = new Map();

function rateLimit(key, { windowMs = 60_000, max = 20 } = {}) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > max) {
    return { ok: false, retryAfter: Math.ceil((bucket.resetAt - now) / 1000) };
  }
  return { ok: true, retryAfter: 0 };
}

function sweepBuckets() {
  const now = Date.now();
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
  for (const [key, at] of nonces) {
    if (at <= now) nonces.delete(key);
  }
}

/* ---------------------------------------------------------------- signing --- */

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

/**
 * Replay window for signed client calls. A request is only accepted if its
 * timestamp is inside +/- windowMs and its nonce has never been seen before.
 * The nonce is burned on acceptance, so a captured packet is worthless.
 */
const nonces = new Map();

function acceptFresh(nonce, ts, windowMs = 120_000) {
  const stamp = Number(ts);
  if (!Number.isFinite(stamp)) return false;
  if (Math.abs(Date.now() - stamp) > windowMs) return false;

  const key = String(nonce || '');
  if (key.length < 16 || key.length > 128) return false;
  if (nonces.has(key)) return false;

  nonces.set(key, Date.now() + windowMs * 2);
  return true;
}

module.exports = {
  hashPassword,
  verifyPassword,
  randomToken,
  sha256,
  safeEqual,
  hmacHex,
  acceptFresh,
  base32Encode,
  base32Decode,
  totpCode,
  verifyTotp,
  newTotpSecret,
  otpauthUri,
  newLicenseKey,
  rateLimit,
  sweepBuckets,
  KEY_ALPHABET
};

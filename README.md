# Loopix Client — Control Panel

The auth backend and admin UI for Loopix Client. This **is** the auth system — the
only one. One login path, one server, no account anywhere except yours.

- **Zero dependencies.** Node built-ins only (`http`, `crypto`, `node:sqlite`). No `npm install`.
- **SQLite** database created on first run. No external database server.
- **scrypt** password hashing, TOTP two-factor, CSRF on every mutation, rate limiting,
  append-only audit log, AES-256-GCM secret vault.
- Server-rendered HTML under a strict CSP. No client-side framework.

```
panel/
  server.js          routes, auth flow, client API, CLI
  lib/db.js          schema + prepared statements
  lib/security.js    scrypt, TOTP, key generation, rate limiter
  lib/http.js        router, body parsing, cookies, static, CSP
  lib/views.js       HTML templates
  public/            style.css, logo.png
  data/              created on first run: panel.db, vault.key
  .env.example       copy to .env
```

## Requirements

Node.js **22.5 or newer** (for `node:sqlite`). Verified on v22.23.5.

```bat
node --version
```

## First run

```bat
cd panel
node server.js
```

On a fresh database the panel creates an admin and prints the password **once**:

```
  first-run admin created
  username    admin
  password    kQ7dR2mXpL9vTa1!
  store this now — it is not shown again
```

Open <http://127.0.0.1:8080>, sign in, then immediately:

1. **Settings → Change password** — set your own.
2. **Settings → Two-factor authentication** — add the secret to your authenticator app
   (Google Authenticator, Aegis, 1Password…) and confirm a code.

After 2FA is on, a 6-digit code is required at every sign-in.

## Command line

| Command | Effect |
| --- | --- |
| `node server.js` | Start the panel |
| `node server.js --create-admin <user>` | Add another admin, prints a generated password |
| `node server.js --reset-password <user>` | New password for an admin, signs out every session |
| `node server.js --show-secret` | Print the client API signing secret |
| `node server.js --rotate-secret` | New signing secret, cuts every live client session |

The admin commands exit after printing.

## Environment

Copy `.env.example` to `.env` and edit, or set real environment variables
(they take precedence over the file).

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOOPIX_PORT` | `8080` | Listen port |
| `LOOPIX_HOST` | `127.0.0.1` | `0.0.0.0` to accept LAN clients |
| `LOOPIX_DATA_DIR` | `./data` | Where `panel.db` and `vault.key` live |
| `LOOPIX_ADMIN_USER` | `admin` | First-run admin name |
| `LOOPIX_ADMIN_PASS` | *(generated)* | First-run password |
| `LOOPIX_SESSION_IDLE_MS` | `28800000` | Session idle timeout (8h) |
| `LOOPIX_SESSION_MAX_MS` | `43200000` | Session hard ceiling (12h) |

## What lives in the panel

**Builds** — the update pipeline. Upload `libClient.so` and `inject` with a version
number, optionally publish immediately. One build is active at a time; the loader
always receives the active one. Every upload is checked for ELF magic, hashed with
SHA-256, and stored under `data/builds/<id>/`. Activate, download or delete any build
from the table. The loader never downloads a build without a valid license first.

**Licenses** — `LOOPIX-XXXX-XXXX-XXXX-XXXX` keys. Generate up to 50 at a time with a
tier and an expiry (`0` days = lifetime). Each key is bound to the first hardware ID
that redeems it. Row actions: ban/unban, revoke/restore, reset HWID, +30 days, delete.
Banning or revoking drops every live session for that key on the spot.

**Accounts** — username/password logins, each attached to a license. Useful when you
want to hand out credentials instead of keys. Freeze, reset password (the new password
is shown once, then stored hashed), or delete. Freezing and deleting also kill live sessions.

**Live devices** — every active client session with its hardware ID, device model, IP and
last heartbeat. **Kill** ends it; the client's next heartbeat fails and it is refused.

**Audit log** — every mutation and every client grant/denial, with actor, target, IP
and timestamp. Append-only; there is no delete route.

## Client API

The Android client talks to these endpoints. All are `POST`, `Content-Type: application/json`.

| Endpoint | Body | Success response |
| --- | --- | --- |
| `/api/v1/auth/init` | `{version, hwid, device, attest, ts, nonce}` | `{success, time, version, signed, sessionMs, verifyMs}` |
| `/api/v1/auth/license` | `{key, hwid, device, attest, ts, nonce}` | `{success, sessionid, tier, expiresAt, sessionExpiresAt, verifyMs}` |
| `/api/v1/auth/login` | `{username, password, hwid, device, attest, ts, nonce}` | same as above |
| `/api/v1/auth/verify` | `{sessionid, hwid, ts, nonce}` | `{success, tier, expiresAt, sessionExpiresAt, serverTime}` |
| `/api/v1/auth/heartbeat` | alias of `verify` | same |
| `/api/v1/auth/logout` | `{sessionid, ts, nonce}` | `{success}` |

Failures always come back as `{success: false, message, code}` where `code` is one of
`invalid`, `banned`, `revoked`, `expired`, `hwid`, `frozen`, `nolicense`, `session`,
`integrity`, `signature`.

`GET /healthz` returns `{ok: true}` — point your uptime monitor at it.

## Loader API

The loader authenticates with a license key and then downloads the active build. It
uses a separate session table from the in-game client, so updating a build never kicks
a running game.

| Endpoint | Method | Auth | Purpose |
| --- | --- | --- | --- |
| `/api/v1/loader/auth` | POST | HMAC + license key | Returns a bearer token and the active build manifest |
| `/api/v1/loader/file/:name` | GET | `?token=` | Streams `libClient.so` or `inject` |

`POST /api/v1/loader/auth` body:

```json
{
  "key": "LOOPIX-XXXX-XXXX-XXXX-XXXX",
  "hwid": "a1b2c3d4...",
  "device": "Xiaomi M2101K7AG",
  "ts": 1796370000000,
  "nonce": "3f9c...32-hex-chars"
}
```

Success:

```json
{
  "success": true,
  "sessionid": "…",
  "tier": "premium",
  "expiresAt": null,
  "sessionExpiresAt": 1796371800000,
  "build": {
    "id": 3,
    "version": "1.2.0",
    "files": [
      { "name": "libClient.so", "size": 1762328, "sha256": "…", "url": "https://panel/api/v1/loader/file/libClient.so?token=…" },
      { "name": "inject",       "size": 191448,  "sha256": "…", "url": "https://panel/api/v1/loader/file/inject?token=…" }
    ]
  }
}
```

The bearer token is good for **30 minutes**, is tied to the license, and is revoked
when the license is banned, revoked, expired or deleted. File downloads send
`X-Build-Version` and `X-Build-Sha256` headers; the loader still verifies size and hash
before replacing anything. Each download increments the build's counter.

If `api.publicUrl` is empty the manifest builds absolute URLs from the request's
`Host` header. Set *Settings → Public base URL* when the panel sits behind a proxy so
the URLs point at the public origin.

## Wiring the loader

Open `Android/loader/src/com/client/loader/MainActivity.java` and set:

```java
private static final String PANEL_URL    = "http://192.168.1.20:8080";
private static final String PANEL_SECRET = "<Settings → signing secret>";
```

Rebuild the APK (`cd Android\loader && build-apk.bat`). On the phone:

1. Install the APK and grant root.
2. Paste the license key into the **LICENSE KEY** field.
3. Tap **INSTALL & INJECT**.

The loader authenticates, binds the license to the device's Android ID, downloads the
active build, installs it to `/data/local/tmp`, and injects. If the panel is down it can
run a cached build for 72 hours after the last successful check; a bundled build is the
last resort.

Both constants can also be set at runtime: tap the `panel:` line at the bottom of the
loader to open the connection dialog. That is handy for testing on a LAN without
rebuilding.

## How a request is authenticated

Every client call must carry:

```
X-Loopix-Signature: <hex HMAC-SHA256(secret, exact request body)>
```

and its JSON body must include `ts` (unix ms) and `nonce` (random hex, 16+ chars).
The panel rejects the call if:

- the signature does not match the bytes it received,
- `ts` is more than two minutes away from server time,
- the nonce has been seen before (replay), or
- the shared secret is not configured on the client.

Miss any of these and the response is `401 {code: "signature"}`. The secret is generated
on first boot; `node server.js --show-secret` prints it, and Settings shows it too.

### How a response is authenticated

Every reply carries `X-Loopix-Signed: 1` and an `X-Loopix-Signature` over the exact
response body. The client verifies it before reading anything. A fake server, a proxy
rewriting bodies, or a "always return success" stub cannot produce that signature, so
it never reaches the gate.

### Sessions

A session token is random, single-use per license, and expires **30 minutes** after the
last successful `verify`. Clients re-verify every **10 minutes** (both values are sent
in every redeem/verify reply, so tuning happens server-side). Reconnecting replaces the
previous session — one device per license. Banning, revoking, resetting the HWID or
deleting the license cuts the session on the spot.

### Build attestation

The client sends `attest` = SHA-256 of its signing certificate. With an empty allowlist
the panel accepts any build and records the fingerprint in the audit log as
`client.build_seen`. Paste that value into *Settings → Allowed build fingerprints*
and the panel will refuse every other build with `403 {code: "integrity"}` — including
a repackaged APK that has a valid key but a different signature.

## Deploying

The panel speaks plain HTTP. If it is reachable from the internet, put it behind TLS.

**nginx**

```nginx
server {
    server_name panel.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

`X-Forwarded-Proto: https` is what flips on `Secure` cookies and HSTS, and
`X-Forwarded-For` is what gives the audit log real IPs. With the panel on
`127.0.0.1` nothing outside the proxy can reach it.

Keep `data/` out of any web root and back up `panel.db` plus `vault.key` together —
`vault.key` decrypts the stored API secret.

## Updating a live panel

`data/` is gitignored, so a pull never touches the database, the vault key or the
uploaded builds. The schema is additive — `lib/db.js` runs `CREATE TABLE IF NOT
EXISTS` plus nullable `ADD COLUMN` migrations on every start, so an existing
database keeps working across versions.

```bash
cd /path/to/panel

git pull --ff-only                 # 1. code
node server.js --migrate           # 2. schema (idempotent, safe any time)
node server.js --show-secret       # 3. confirm the secret did not change

pm2 restart loopix --update-env    # 4a. pm2
# systemctl restart loopix         # 4b. systemd
# node server.js                   # 4c. foreground

curl -s localhost:8080/healthz     # 5. {"ok":true,...}
```

`--migrate` opens the configured database, creates anything missing, applies the
column migrations, prints the table list and row counts, then exits — it does not
start the server and does not create an admin.

Back up before an update if the panel is live:

```bash
mkdir -p backups
tar czf backups/panel-$(date +%F-%H%M).tgz data/panel.db data/vault.key data/builds
```

### Rolling back

```bash
git log --oneline -5
git checkout <sha>
node server.js --migrate
pm2 restart loopix
```

Because migrations only add nullable columns, an older build reads a newer
database without losing data. Restore the tarball if you need to move forward
again.

## Wiring the Android client

**1. Base URL** — `app/src/main/jni/NativeGuard.cpp`, key `0`:

| Where the app runs | Value |
| --- | --- |
| Emulator | `http://10.0.2.2:8080` |
| Phone on your wifi | `http://192.168.x.x:8080` (run the panel with `LOOPIX_HOST=0.0.0.0`) |
| Public | `https://panel.yourdomain.com` |

**2. Signing secret** — `NativeGuard.cpp`, key `3`. Must equal the panel's secret
exactly. Get it with `node server.js --show-secret` or from Settings. If the two do not
match, every client call is refused with `code: "signature"` — that is the system
working, not a bug.

**3. Build allowlist** — optional, and the strongest lever you have. Launch the app
once, look at *Audit log* for `client.build_seen`, paste the hash into
*Settings → Allowed build fingerprints*, save. From then on only that exact signing
certificate is accepted.

Then rebuild the APK. `Login.java` auto-detects the sign-in style: a password field
with content means account login, an empty password means the username box is treated
as a license key.

## Security model — and its honest limits

What is enforced **server-side**, and therefore cannot be patched out of the APK:

- license state, hardware binding, session lifetime, build allowlist, rate limits.
- a client that lies gets nothing: the menu only opens on a session the panel granted.

What is enforced **in the APK**, which raises effort but is not immortal:

- the session lives in a checksummed native record, not a Java boolean. The Java
  `AuthGate` asks native code; `Menu` and every native feature entry point ask again.
  Editing a byte of that record breaks the checksum and the gate closes.
- responses are signature-checked, so a fake server or a body-rewriting proxy is
  rejected before the client believes anything.
- the remembered password is sealed with an Android Keystore key that never leaves
  the device. On API < 23 it is not stored at all.

What nobody can promise: a determined attacker with the APK, a disassembler and
unlimited time can always patch their own copy. That is true of every client-side
check ever shipped. What they cannot do is make *your server* accept them — the
license, the hardware binding and the build allowlist all live on your side of the
wire. That is the part that actually protects your keys.

## Security notes

- Passwords: scrypt (N=16384, r=8, p=1), per-password salt, constant-time compare.
- Panel sign-in: 12 attempts per IP per 10 minutes, plus a per-account lockout after 5
  failures (30s, doubling to 1h). Failed 2FA counts the same.
- Panel sessions: random 256-bit token, stored as a SHA-256 hash. Cookie is
  `HttpOnly; SameSite=Lax` (plus `Secure` behind TLS). Max 5 concurrent sessions per admin.
- CSRF: double-submit token on every POST, compared in constant time.
- Client API: 90 req/min per IP, 40 req/min per key or username, 150 req/min of
  `verify` per IP. Every call is HMAC-signed, timestamped and nonce-checked.
- Client sessions: 30 minute lifetime, 10 minute re-verify window, one live session
  per license, revoked instantly from the panel.
- Secret vault: AES-256-GCM with a 32-byte key file written `0600` on first run.
  `data/vault.key` is what decrypts the stored signing secret — back it up with the DB.
- CSP: `default-src 'none'` with only self-hosted CSS, images and forms allowed.
- Audit log: every admin mutation plus every client grant, denial, build sighting and
  session kill. Append-only; there is no delete route.

## Wiring the loader APK

The Android loader in `../Android/loader` uses the **Loader API** above, not the
game client API. Set `PANEL_URL` + `PANEL_SECRET` in
`loader/src/com/client/loader/MainActivity.java` (or paste them at runtime from
the footer dialog) and publish a build from **Builds**.

Sign-in calls `POST /api/v1/loader/auth`; on success the loader downloads the
active build, signs a local grant for the injected client, starts the game and
injects. The grant is HMAC-signed with a build-time key shared only with
`jni/Auth.cpp`, so it keeps working while the panel secret is rotated and dies on
its own after 24 hours (or the license expiry, if sooner). **SIGN OUT** in the
loader deletes it immediately.

### Verifying the panel

```
node tools/e2e.js
```

Starts a throwaway panel on a temp data dir, logs in as the auto-created admin,
uploads the current `libClient.so` + `inject` from `../Android`, performs a signed
loader auth, downloads both files and checks size + SHA-256, then confirms that an
unknown license, a tampered signature and an unsigned download are all rejected.

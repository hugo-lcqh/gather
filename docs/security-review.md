# Comprehensive Security Review & Threat Model Audit

**Project:** `gdrive-team-uploader`  
**Role:** Principal Security Engineer  
**Date:** 2026-11-03  
**Status:** Completed (All release boundaries verified; 0 Critical, 0 High findings)

---

## 1. Executive Summary

This security review covers the architecture, transport boundaries, cryptographic implementations, and input validation layers of `gdrive-team-uploader`. The system implements a **zero-media-proxy** architecture where media bytes stream directly from the user's browser to Google Drive via resumable upload capabilities. The backend acts strictly as an authentication, authorization, metadata validation, capability broker, and reconciliation controller.

All 7 core trust boundaries specified in the architecture specification (spec T11) were systematically audited and verified with automated test suites (`tests/security-boundaries.test.ts`, `tests/auth.test.ts`, `tests/security.test.ts`, `tests/uploads.test.ts`):
1. **Admin Authentication & scrypt KDF**
2. **Share Link PIN Token & Access Control**
3. **Resumable Upload Capability & Cryptographic Storage**
4. **Google Drive Folder ID / URL Injection & Ownership Verification**
5. **Rate Limiting & Admission Control**
6. **SSRF, CORS, CSP & Security Headers**
7. **Input Validation, DTO Schemas & Body Guards**

No **Critical** or **High** severity vulnerabilities were identified in the codebase. All residual risks are documented with clear operational mitigations.

---

## 2. Deep-Dive Security Boundaries Audit

### 2.1 Admin Authentication & scrypt KDF
- **Implementation:** `server/auth.ts`, `server/security.ts`.
- **Key Derivation:** Versioned `scrypt` with parameters `N=16384, r=8, p=1`, key length 64 bytes (128 hex characters), and cryptographically secure 16-byte random salt generated via `randomBytes(16)`.
- **Parameter Tamper Defense:** Strict regex validation (`/^scrypt\$16384\$8\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/u`) rejects modified cost parameters, preventing CPU/memory exhaustion DoS attacks via elevated $N$.
- **Input Guard:** Secrets are checked for string type and length capped at 1024 bytes (`validSecret`) prior to KDF execution.
- **Timing Defense:** Verification uses `timingSafeEqual` over derived 64-byte buffers.
- **Configuration Enforcement:** Fails closed at startup if `ADMIN_PASSWORD` is fewer than 14 characters or `SESSION_PEPPER` is fewer than 32 bytes.
- **Session Tokens:** 256-bit CSPRNG tokens (`randomBytes(32).toString('base64url')`). Stored in memory as SHA-256 hashes (`tokenHash`), preventing plaintext credential extraction from heap memory dumps.
- **CSRF Tokens:** Generated as HMAC-SHA256 (`createHmac('sha256', pepper).update('csrf:' + token)`), verified with `constantTimeEqual`.
- **Cookies:** Cookie name `__Host-team_session` with `HttpOnly: true, Secure: true, SameSite: Strict, Path: /`. `readCookie` strictly returns `undefined` if duplicate cookies are detected, neutralizing HTTP Cookie Smuggling / Poisoning attacks.
- **Session Lifetime:** Enforces 8-hour idle timeout and 24-hour absolute session expiration.

### 2.2 Share Link PIN Token & Access Control
- **Implementation:** `server/auth.ts`, `server/uploads.ts`, `server/db.ts`.
- **PIN Storage:** Optional share passcodes are hashed with the identical versioned `scrypt` scheme and stored in SQLite as `passcode_hash`. The hash is never returned in client DTOs (`shareDto` returns boolean `requiresPasscode`).
- **Slug Enumeration Mitigation:** `unlockShare` derives scrypt against `adminHash` even when a requested slug does not exist or has no passcode. This guarantees timing parity and eliminates slug enumeration side channels.
- **Concurrent Modification Defense:** In `unlockShare`, the share record is re-fetched from the database after the asynchronous scrypt derivation finishes (`this.shares.getShare(share.id)`). If an administrator updated the PIN or deactivated the share while the KDF was computing, access is rejected.
- **Instant Revocation:** `authenticate('share', shareId)` verifies `share.active` and `share.passcode_hash === session.pinHash` on every request. Updating a PIN or toggling `active: false` immediately invalidates all active sessions for that share.
- **Share Isolation:** Share session cookies (`__Host-team_share`) cannot access administrative endpoints (`requireAdmin` rejects role `'share'`) nor uploads belonging to other shares.

### 2.3 Resumable Upload Capability & Cryptographic Storage
- **Implementation:** `server/upload-store.ts`, `server/uploads.ts`, `server/schema.sql`.
- **Capability URL Encryption:** Google resumable upload URLs are bearer capabilities. In SQLite, capability URLs are encrypted using AES-256-GCM (`SessionCipher`).
- **Initialization Vector:** Unique 12-byte cryptographically random IV (`randomBytes(12)`) per encryption operation.
- **AAD Binding:** Additional Authenticated Data (`AAD`) binds ciphertext to `[upload.id, upload.member_id, upload.share_id]`. Decrypting ciphertext under a different upload ID or share ID fails authentication.
- **Terminal Capability Sanitization:** When an upload transitions to a terminal state (`completed`, `cancelled`, `expired`, `failed`), SQLite constraints and `updateUpload` nullify `session_ciphertext`, `session_iv`, `session_tag`, and `key_version`. The capability is permanently purged.
- **IDOR Protection:** Upload management endpoints (`/api/uploads/:id`, `/api/uploads/:id/session`, `/api/uploads/:id/complete`, `/api/uploads/:id` DELETE) enforce `uploadAccess`:
  - If the upload does not exist, returns 404.
  - If the caller's session does not match `upload.share_id`, returns 404 (preventing IDOR and existence enumeration).

### 2.4 Google Drive Folder ID / URL Injection & Ownership Verification
- **Implementation:** `server/google.ts`, `tools/google-bootstrap.ts`, `server/uploads.ts`.
- **Folder ID Restrictions:** Client upload requests (`memberUploadRequestSchema`) strictly forbid `folderId`. Any injection attempt is rejected by strict DTO schema validation.
- **Admin Configuration Validation:** When an admin configures a share folder, `checkFolderAccess` performs strict Google Drive checks:
  1. `validId(folderId)`: Alphanumeric and dashes only, 1-200 characters.
  2. Not trashed (`folder.trashed === false`).
  3. Folder MIME type (`application/vnd.google-apps.folder`).
  4. Shared Drive rejection (`folder.driveId === undefined`).
  5. Permission check: `capabilities.canAddChildren === true`.
  6. Ownership verification: Compares owner permission ID against `about.user.permissionId`. Rejects folders where the OAuth identity is merely an Editor.
- **Preallocation & Integrity Markers:**
  - File IDs are preallocated via Google Drive `files.generateIds` and persisted in SQLite prior to initiating the resumable session.
  - Upload sessions inject `appProperties`: `uploaderUploadId` and `uploaderInstanceId`.
- **Completion Verification (`verifyFile`):**
  - Prior to marking an upload `completed`, the server queries Google Drive (`files.get`).
  - Verifies exact `id`, `name`, `mimeType`, `sizeBytes`, `parents` (must match configured folder), `owners` (owner ID match), `trashed: false`, and `appProperties`. Mismatches trigger `UPLOAD_MISMATCH` (HTTP 409).

### 2.5 Rate Limiting & Admission Control
- **Implementation:** `server/security.ts`, `server/db.ts`, `server/app.ts`.
- **Rate Limiting:** Process-local fixed-window rate limiter (`createRateLimiter`).
  - Default IP key: `req.socket.remoteAddress ?? 'unknown'`.
  - Spoofing mitigation: `app.set('trust proxy', false)` ensures untrusted `X-Forwarded-For` headers are ignored.
  - Memory bounds: Buckets capped at 10,000 keys (`maxKeys`) with automatic timestamp expiration cleanup.
  - Throttled endpoints:
    - `/api/auth/login`: 5 attempts / 15 minutes.
    - `/api/shares/:slug/unlock`: 5 attempts / 15 minutes.
    - `/api/shares/:slug/uploads`: 20 capability issuances / hour per share.
- **Admission Control:**
  - Active uploads system-wide capped at 16.
  - Active uploads per member/share capped at 2.
  - Byte reservations tracked in SQLite transactions (`reserved_bytes`). Capacity saturation returns HTTP 429 `CAPACITY_EXCEEDED`.

### 2.6 SSRF, CORS, CSP & Security Headers
- **Implementation:** `server/security.ts`, `server/google.ts`, `server/app.ts`.
- **SSRF Defense:**
  - `validateUploadUrl`: Validates protocol (`https:`), exact hostname (`www.googleapis.com`), default port, no userinfo/credentials, no hash, exact pathname (`/upload/drive/v3/files`), `uploadType=resumable`, and present `upload_id`.
  - HTTP redirects: All internal fetch calls explicitly set `redirect: 'error'`.
- **Origin Guard:**
  - Mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) require an `Origin` header matching `APP_ORIGIN`.
  - Requests with `Sec-Fetch-Site: cross-site` are blocked.
  - Preflight (`OPTIONS`) only permits allowlisted methods and headers (`content-type`, `x-csrf-token`, `idempotency-key`).
- **Security Headers:**
  - `Content-Security-Policy`: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self' https://www.googleapis.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`.
  - `X-Frame-Options: DENY`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `Cache-Control: no-store`
  - `Cross-Origin-Resource-Policy: same-origin`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=()`

### 2.7 Input Validation & Body Guards
- **Implementation:** `shared/contracts.ts`, `server/app.ts`.
- **Body Guard Middleware:**
  - Request body size capped at 16 KiB (`Content-Length` header check + `express.json({ limit: '16kb', inflate: false })`).
  - `inflate: false` disables zip-bomb / gzip decompression attacks.
  - GET/HEAD requests with body or Transfer-Encoding are rejected with HTTP 415.
  - Non-JSON mutating requests rejected with HTTP 415.
- **Filename Sanitization:** `normalizeFileName` applies Unicode NFC normalization, strips path separators (`/` and `\`), rejects `.`, `..`, empty names, strings > 255 characters, and ASCII control characters (< 32, 127).
- **MIME Allowlist:** Strictly 11 verified MIME types (`image/jpeg`, `image/png`, `image/gif`, `image/webp`, `image/avif`, `image/heic`, `image/heif`, `video/mp4`, `video/quicktime`, `video/webm`, `video/x-matroska`).
- **Prototype Pollution Defense:** `object()` validates `Object.getPrototypeOf(value)` to prevent `__proto__` pollution.

---

## 3. OWASP Top 10 Evaluation

| Category | Status | Evaluation Summary |
|---|---|---|
| **A01: Broken Access Control** | **PASS** | Role boundaries (admin vs share), IDOR-safe 404 responses, instantaneous PIN revocation, strict Origin/CSRF checks on all mutations. |
| **A02: Cryptographic Failures** | **PASS** | scrypt KDF with verified parameters, AES-256-GCM capability encryption with random IV and AAD, constant-time comparisons, HMAC-SHA256 CSRF tokens. |
| **A03: Injection** | **PASS** | SQLite parameterized queries exclusively; no dynamic SQL concatenation; Google Drive folder ID and file ID validated against strict regex allowlists; path traversal stripped. |
| **A04: Insecure Design** | **PASS** | Zero media proxy architecture ensures credentials and media bytes never transit backend RAM; CAS state transitions prevent race conditions. |
| **A05: Security Misconfiguration** | **PASS** | `trust proxy: false`; no wildcard CORS; no-store cache headers; strict CSP with no unsafe-inline; `__Host-` prefixed secure cookies. |
| **A06: Vulnerable Components** | **PASS** | `npm audit` reports 0 vulnerabilities across 378 total dependencies. |
| **A07: Identification & Auth** | **PASS** | scrypt password hashing; brute force rate-limiting; idle and absolute session timeouts; timing-equal dummy KDF execution on non-existent share slugs. |
| **A08: Software & Data Integrity** | **PASS** | Preallocated Drive IDs stored in SQLite; completion verifies Google Drive metadata (parent, owner, size, mimeType, appProperties). |
| **A09: Security Logging & Monitoring** | **PASS** | `safeAuditEvent` sanitizes all logged events; zero logging of credentials, session tokens, passwords, capability URLs, filenames, or Google responses. |
| **A10: SSRF** | **PASS** | Fixed Google API endpoints; strict `validateUploadUrl` allowlisting; `redirect: 'error'` on all upstream fetches. |

---

## 4. Concurrency, Race Conditions & Resource Management

1. **Synchronous SQLite Transactions:** All database transactions in `server/db.ts` execute synchronously using WAL mode and 5000ms busy timeout. Throws `TypeError` if a Promise/async function is passed into a transaction, guaranteeing locks are never held across external Google network calls.
2. **Idempotency State Machine:**
   - Same `Idempotency-Key` with identical payload returns the allocated upload.
   - Same `Idempotency-Key` with altered payload throws HTTP 409 Conflict.
   - Concurrent `initiate` requests: The first claims `allocating -> initiating`. The second observes `status === 'initiating'` and returns HTTP 202 `retryAfterMs: 2000`, preventing duplicate Google sessions.
3. **Cancel vs Complete Race:** Compare-And-Swap (CAS) state machine strictly enforces one terminal state. If an upload completes while cancel is requested, reconciliation inspects Google Drive integrity and marks it completed to prevent data loss.
4. **Reconciliation Lease:** Background reconciliation job acquires a time-bounded distributed lease in SQLite (`upload_reconciliation_lock`), preventing overlapping reconciliation runs.
5. **Memory Management:** In-memory session store and rate limiter maps enforce hard capacity limits (10,000 entries), failing closed with cleanup rather than causing Node.js OOM.

---

## 5. Security Risks & Residual Risks Matrix

### Active Risks Logged:
- `[Medium] server/google.ts:67` - Resumable upload capability URLs are bearer tokens valid for ~1 week on Google Drive infrastructure and cannot be unilaterally revoked via Drive API if intercepted by a malicious client before expiration - Maintain no-referrer policy, browser memory-only capability lifetime, immediate SQLite capability ciphertext purging on terminal state, and document upstream capability lifecycle as an accepted operational residual risk.
- `[Medium] server/auth.ts:61` - In-memory session and rate limiter state is process-local and resets upon server restart or process crash, and does not synchronize across multi-instance clusters - Accepted for single-instance v1 per architectural spec; migrate to persistent SQLite tables or distributed cache before multi-instance deployment.
- `[Low] shared/contracts.ts:163` - File MIME types and extensions are validated based on client declaration rather than magic-byte inspection because backend never receives file bytes - Google Drive validates internal media format on processing; implement asynchronous post-upload DLP/antivirus scanning if corporate compliance mandates byte inspection.
- `[Low] server/reconcile.ts:59` - Reconciliation defers rather than terminalizes stale uploads when Google Drive returns transient or 404 errors, temporarily holding byte reservations - Enhance adapter to distinguish permanent Google 404 from transient 5xx errors to enable definitive release of reserved bytes after lease expiration.

---

## 6. Verification Evidence

- **Unit & Security Boundary Tests:**
  - `npm test -- tests/security-boundaries.test.ts`: **24/24 PASS**
  - `npm test -- tests/security-boundaries.test.ts tests/auth.test.ts tests/security.test.ts tests/uploads.test.ts`: **55/55 PASS**
  - Full repo test suite (`npm test`): **273/273 PASS (14 test files)**
- **Static Analysis & Type Safety:**
  - `npm run typecheck`: **Clean (0 errors)**
  - `npm run lint` (`oxlint --deny-warnings .`): **Clean (0 warnings)**
  - `npm run build`: **Clean (Vite web bundle + esbuild server bundle completed)**
- **Dependency Audit:**
  - `npm audit --json`: **0 vulnerabilities (0 critical, 0 high, 0 moderate, 0 low)**

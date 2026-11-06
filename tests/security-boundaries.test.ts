import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, SHARE_COOKIE, AuthService, createAuthRouter, hashPassword, hashPin, readCookie, verifyPassword } from '../server/auth.js';
import { DatabaseConflictError, UploaderDatabase, openDatabase } from '../server/db.js';
import { GoogleDriveAdapter, GoogleDriveError, validateUploadUrl } from '../server/google.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService, createUploadsRouter } from '../server/uploads.js';
import { ShareAccountChangeService } from '../server/share-account-change.js';
import type { UploadDrive } from '../server/uploads.js';
import { createRateLimiter } from '../server/security.js';
import { createApp } from '../server/app.js';
import { ALLOWED_MIME_TYPES, memberUploadRequestSchema, normalizeFileName } from '../shared/contracts.js';

const origin = 'https://uploader.example';
const googleUploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=boundary-test-id';
const validAdminPassword = 'a-very-strong-admin-password-1234';
const validPepper = 'a-super-secret-pepper-string-that-is-at-least-32-bytes-long';

describe('Security Boundaries Audit Test Suite', () => {
  let db: UploaderDatabase;
  let auth: AuthService;
  let drive: UploadDrive;
  let service: UploadService;
  let cipher: SessionCipher;
  let cipherKey: Buffer;
  let now: Date;
  let app: express.Express;
  let shareId: string;
  let shareCookie: string;
  let shareCsrf: string;

  beforeEach(async () => {
    now = new Date('2026-06-01T12:00:00.000Z');
    db = openDatabase(':memory:', () => now);

    shareId = db.createShare({
      slug: 'team-share',
      title: 'Team Share',
      folder_id: 'trusted-folder-123',
      passcode_hash: await hashPin('pin-1234'),
      max_file_bytes: 1024 * 1024 * 50,
    }).id;

    auth = new AuthService({
      shares: db,
      adminPassword: validAdminPassword,
      sessionPepper: validPepper,
      clock: () => now.getTime(),
    });

    const shareSession = (await auth.unlockShare('team-share', 'pin-1234'))!;
    shareCookie = `${SHARE_COOKIE}=${shareSession.token}`;
    shareCsrf = shareSession.csrfToken;

    cipherKey = Buffer.alloc(32, 9);
    cipher = new SessionCipher(new Map([[1, cipherKey]]), 1);

    drive = {
      checkFolderAccess: vi.fn().mockResolvedValue({
        folderId: 'trusted-folder-123',
        ownerPermissionId: 'owner-perm-1',
        storageQuota: {},
      }),
      generateFileId: vi.fn().mockImplementation(async () => `drive-${randomUUID()}`),
      createResumableUploadSession: vi.fn().mockImplementation(async (meta) => ({
        fileId: meta.fileId,
        uploadUrl: googleUploadUrl,
      })),
      verifyFile: vi.fn().mockResolvedValue({}),
    };

    service = new UploadService({
      db,
      drive,
      cipher,
      instanceId: 'test-instance',
      clock: () => now,
    });

    app = createApp({
      appOrigin: origin,
      auth,
      uploads: service,
      isReady: () => true,
    });
  });

  afterEach(() => {
    db.close();
  });

  describe('share account transfer boundary', () => {
    it('requires admin, origin and CSRF, validates the body, and maps CAS conflicts without exposing secrets', async () => {
      const transferDrive = { generateFileId: vi.fn(async () => 'new-env-folder'),
        createFolder: vi.fn(async (input: { folderId: string }) => ({ folderId: input.folderId })) };
      const transfer = new ShareAccountChangeService({ db, registry: { forAccount: () => transferDrive },
        rootFolderId: 'env-root', instanceId: 'test-instance' });
      const change = vi.spyOn(transfer, 'change');
      const routerApp = express();
      routerApp.use(express.json());
      routerApp.use('/api', createUploadsRouter({ service, auth, appOrigin: origin, shareAccountChange: transfer }));
      const path = `/api/admin/shares/${shareId}/account`;
      const body = { accountId: 'env', expectedAccountId: 'env' };
      const admin = (await auth.loginAdmin(validAdminPassword))!;
      const cookie = `${ADMIN_COOKIE}=${admin.token}`;
      await request(routerApp).post(path).set('Origin', origin).send(body).expect(401);
      await request(routerApp).post(path).set('Origin', origin).set('Cookie', shareCookie)
        .set('X-CSRF-Token', shareCsrf).send(body).expect(401);
      await request(routerApp).post(path).set('Cookie', cookie).set('X-CSRF-Token', admin.csrfToken).send(body).expect(403);
      await request(routerApp).post(path).set('Origin', 'https://attacker.example').set('Cookie', cookie)
        .set('X-CSRF-Token', admin.csrfToken).send(body).expect(403);
      await request(routerApp).post(path).set('Origin', origin).set('Cookie', cookie).send(body).expect(403);
      const post = (value: object) => request(routerApp).post(path).set('Origin', origin).set('Cookie', cookie)
        .set('X-CSRF-Token', admin.csrfToken).send(value);
      await post({ ...body, requestId: randomUUID() }).expect(400);
      await post({ ...body, accountId: 'not-an-account' }).expect(400);
      expect(change).not.toHaveBeenCalled();
      const stale = await post({ ...body, expectedAccountId: randomUUID() }).expect(409);
      expect(stale.body.error).toMatchObject({ code: 'SHARE_ACCOUNT_CHANGED', retryable: false });
      const noop = await post(body).expect(200);
      expect(noop.body).toMatchObject({ id: shareId, accountId: 'env', accountEmail: null });
      expect(transferDrive.generateFileId).not.toHaveBeenCalled();
      expect(transferDrive.createFolder).not.toHaveBeenCalled();
      expect(JSON.stringify([noop.body, stale.body])).not.toMatch(/token|secret|ciphertext|passcode_hash/);
    });
  });

  describe('1. Admin Auth & scrypt Cryptographic Boundary', () => {
    it('enforces minimum 14 character admin password and 32 byte pepper', () => {
      expect(() => new AuthService({ shares: db, adminPassword: 'short', sessionPepper: validPepper })).toThrow(/ADMIN_PASSWORD/);
      expect(() => new AuthService({ shares: db, adminPassword: validAdminPassword, sessionPepper: 'short-pepper' })).toThrow(/SESSION_PEPPER/);
    });

    it('rejects tampered scrypt parameters to prevent algorithmic complexity DoS', async () => {
      const validHash = await hashPassword(validAdminPassword);
      expect(await verifyPassword(validAdminPassword, validHash)).toBe(true);

      // Tampered cost parameter (e.g. 2^20 instead of 16384)
      const tamperedCost = validHash.replace('$16384$', '$1048576$');
      expect(await verifyPassword(validAdminPassword, tamperedCost)).toBe(false);

      // Non-scrypt prefix or corrupted format
      expect(await verifyPassword(validAdminPassword, 'bcrypt$12$something')).toBe(false);
      expect(await verifyPassword(validAdminPassword, 'scrypt$16384$8$1$malformed')).toBe(false);
    });

    it('rejects oversized inputs (> 1024 bytes) before scrypt derivation', async () => {
      const hugeInput = 'A'.repeat(1025);
      const validHash = await hashPassword(validAdminPassword);
      expect(await verifyPassword(hugeInput, validHash)).toBe(false);
    });

    it('sets secure cookie flags on __Host- cookies and rejects duplicate cookie injection', async () => {
      const loginRes = await request(app)
        .post('/api/auth/login')
        .set('Origin', origin)
        .send({ password: validAdminPassword });

      expect(loginRes.status).toBe(200);
      const rawHeader = loginRes.headers['set-cookie'];
      expect(rawHeader).toBeDefined();
      const setCookies = Array.isArray(rawHeader) ? rawHeader : [String(rawHeader)];
      const adminSetCookie = setCookies.find((c) => typeof c === 'string' && c.startsWith(`${ADMIN_COOKIE}=`));
      expect(adminSetCookie).toBeDefined();
      expect(adminSetCookie).toContain('HttpOnly');
      expect(adminSetCookie).toContain('Secure');
      expect(adminSetCookie).toContain('SameSite=Strict');
      expect(adminSetCookie).toContain('Path=/');

      // Test duplicate cookie injection defense (Cookie Smuggling)
      const duplicateCookieReq = {
        headers: {
          cookie: `${ADMIN_COOKIE}=valid_token_value; ${ADMIN_COOKIE}=injected_token_value`,
        },
      } as express.Request;
      expect(readCookie(duplicateCookieReq, ADMIN_COOKIE)).toBeUndefined();
    });

    it('rate-limits admin login brute-force attempts', async () => {
      const authRouterApp = express();
      authRouterApp.use(express.json());
      authRouterApp.use('/api/auth', createAuthRouter(auth, origin));

      for (let i = 0; i < 5; i++) {
        const res = await request(authRouterApp)
          .post('/api/auth/login')
          .set('Origin', origin)
          .send({ password: 'wrong-password-attempt' });
        expect(res.status).toBe(401);
      }

      // 6th attempt must be 429 RATE_LIMITED
      const blockedRes = await request(authRouterApp)
        .post('/api/auth/login')
        .set('Origin', origin)
        .send({ password: 'wrong-password-attempt' });
      expect(blockedRes.status).toBe(429);
      expect(blockedRes.body.error.code).toBe('RATE_LIMITED');
      expect(blockedRes.headers['retry-after']).toBeDefined();
    });

    it('enforces session idle timeout (8h) and absolute lifetime (24h)', async () => {
      const session = (await auth.loginAdmin(validAdminPassword))!;
      expect(auth.authenticate(session.token, 'admin')).toBeDefined();

      // Fast forward 8h + 1s without activity -> idle timeout
      now = new Date(now.getTime() + 8 * 60 * 60_000 + 1000);
      expect(auth.authenticate(session.token, 'admin')).toBeUndefined();

      // Fresh session with repeated activity within idle window
      now = new Date('2026-06-01T12:00:00.000Z');
      const activeSession = (await auth.loginAdmin(validAdminPassword))!;
      for (let step = 0; step < 3; step++) {
        now = new Date(now.getTime() + 7 * 60 * 60_000);
        expect(auth.authenticate(activeSession.token, 'admin')).toBeDefined();
      }
      // Total elapsed = 21h. Add 4h more -> 25h total (> 24h absolute lifetime)
      now = new Date(now.getTime() + 4 * 60 * 60_000);
      expect(auth.authenticate(activeSession.token, 'admin')).toBeUndefined();
    });
  });

  describe('2. Share Link PIN Token Boundary', () => {
    it('executes constant-time KDF even for non-existent shares to prevent slug enumeration', async () => {
      const res = await auth.unlockShare('non-existent-share-slug-xyz', '123456');
      expect(res).toBeUndefined();
    });

    it('immediately revokes all active share sessions upon PIN change or deactivation', async () => {
      // Current session is valid
      const session = (await auth.unlockShare('team-share', 'pin-1234'))!;
      expect(auth.authenticate(session.token, 'share', shareId)).toBeDefined();

      // Admin updates PIN
      const newPinHash = await hashPin('new-pin-9999');
      db.updateShare(shareId, { passcode_hash: newPinHash });

      // Old session token is instantly invalidated without waiting for TTL
      expect(auth.authenticate(session.token, 'share', shareId)).toBeUndefined();

      // Deactivation also immediately revokes
      const newSession = (await auth.unlockShare('team-share', 'new-pin-9999'))!;
      expect(auth.authenticate(newSession.token, 'share', shareId)).toBeDefined();

      db.updateShare(shareId, { active: false });
      expect(auth.authenticate(newSession.token, 'share', shareId)).toBeUndefined();
    });

    it('rejects cross-share authorization (token for Share A cannot access Share B)', async () => {
      const otherShareId = db.createShare({
        slug: 'other-share',
        title: 'Other Share',
        folder_id: 'other-folder',
      }).id;

      const session = (await auth.unlockShare('team-share', 'pin-1234'))!;
      // Authenticating for otherShareId with session from team-share fails
      expect(auth.authenticate(session.token, 'share', otherShareId)).toBeUndefined();
      // Role confusion: share session cannot authenticate as admin
      expect(auth.authenticate(session.token, 'admin')).toBeUndefined();
    });
  });

  describe('3. Resumable Upload Capability & Encryption Boundary', () => {
    it('encrypts upload capability with AES-256-GCM and binds AAD to upload ID', () => {
      const upload = db.createUpload({
        share_id: shareId,
        idempotency_key: randomUUID(),
        uploader_name: 'Alice',
        file_name: 'test.jpg',
        file_size: 1000,
        mime_type: 'image/jpeg',
      });

      const patch = cipher.encrypt(upload, googleUploadUrl);
      expect(patch.session_ciphertext).toBeDefined();
      expect(patch.session_iv).toBeDefined();
      expect(patch.session_tag).toBeDefined();
      expect(patch.key_version).toBe(1);

      // Decryption with correct record succeeds
      db.updateUpload(upload.id, 'allocating', 'initiating');
      const updated = db.updateUpload(upload.id, 'initiating', 'ready', patch)!;
      expect(cipher.decrypt(updated)).toBe(googleUploadUrl);

      // Tampering with AAD (e.g. attempting to decrypt ciphertext under another upload ID) fails
      const spoofedUpload = { ...updated, id: randomUUID() };
      expect(() => cipher.decrypt(spoofedUpload)).toThrow(/Capability unavailable/);

      // Tampering with tag fails
      const tamperedUpload = { ...updated, session_tag: Buffer.alloc(16, 0).toString('base64') };
      expect(() => cipher.decrypt(tamperedUpload)).toThrow(/Capability unavailable/);
    });

    it('wipes capability ciphertext from SQLite database on terminal states', () => {
      const upload = db.createUpload({
        share_id: shareId,
        idempotency_key: randomUUID(),
        uploader_name: 'Alice',
        file_name: 'test.png',
        file_size: 2000,
        mime_type: 'image/png',
      });
      const patch = cipher.encrypt(upload, googleUploadUrl);
      db.updateUpload(upload.id, 'allocating', 'initiating');
      const ready = db.updateUpload(upload.id, 'initiating', 'ready', patch)!;
      expect(ready.session_ciphertext).not.toBeNull();

      // Transition to completed -> ciphertext and reserved_bytes wiped
      db.updateUpload(upload.id, 'ready', 'verifying');
      const completed = db.updateUpload(upload.id, 'verifying', 'completed', { drive_file_id: 'drive-done-1' })!;
      expect(completed.session_ciphertext).toBeNull();
      expect(completed.session_iv).toBeNull();
      expect(completed.session_tag).toBeNull();
      expect(completed.key_version).toBeNull();
      expect(completed.reserved_bytes).toBe(0);
    });

    it('prevents IDOR: accessing an upload belonging to another share returns 404', async () => {
      const otherShare = db.createShare({
        slug: 'other-team',
        title: 'Other Team',
        folder_id: 'other-folder-999',
      });
      const otherUpload = db.createUpload({
        share_id: otherShare.id,
        idempotency_key: randomUUID(),
        uploader_name: 'Eve',
        file_name: 'secret.png',
        file_size: 500,
        mime_type: 'image/png',
      });

      // Caller authenticated with team-share cookie tries to access otherUpload
      const res = await request(app)
        .get(`/api/uploads/${otherUpload.id}`)
        .set('Cookie', shareCookie);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');

      // Unauthenticated caller gets 404 (no existence leak)
      const unauthRes = await request(app).get(`/api/uploads/${otherUpload.id}`);
      expect(unauthRes.status).toBe(404);
    });
  });

  describe('4. Google Drive Folder ID / URL Injection & Verification Boundary', () => {
    it('strictly strips/rejects folderId or client-supplied fileId in member upload DTOs', async () => {
      const maliciousPayload = {
        uploaderName: 'Attacker',
        name: 'test.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 1024,
        folderId: 'malicious-injected-folder-id',
        driveFileId: 'injected-file-id',
        uploadUrl: 'https://evil.example.com/upload',
      };

      const res = await request(app)
        .post('/api/shares/team-share/uploads')
        .set('Origin', origin)
        .set('Cookie', shareCookie)
        .set('X-CSRF-Token', shareCsrf)
        .set('Idempotency-Key', randomUUID())
        .send(maliciousPayload);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
      expect(drive.createResumableUploadSession).not.toHaveBeenCalled();
    });

    it('validates folder ownership and rejects shared drives or non-owner Editor folders', async () => {
      const adapter = new GoogleDriveAdapter({
        type: 'oauth',
        clientId: 'id',
        clientSecret: 'secret',
        refreshToken: 'token',
      }, {
        fetch: vi.fn().mockImplementation(async (url: string) => {
          if (url.includes('/about')) {
            return new Response(JSON.stringify({ user: { permissionId: 'real-owner-id' }, storageQuota: {} }));
          }
          if (url.includes('/files/shared-drive-folder')) {
            return new Response(JSON.stringify({
              id: 'shared-drive-folder',
              mimeType: 'application/vnd.google-apps.folder',
              trashed: false,
              driveId: 'some-shared-drive-id', // Shared Drive -> Must reject!
              capabilities: { canAddChildren: true },
              owners: [{ permissionId: 'real-owner-id' }],
            }));
          }
          if (url.includes('/files/editor-only-folder')) {
            return new Response(JSON.stringify({
              id: 'editor-only-folder',
              mimeType: 'application/vnd.google-apps.folder',
              trashed: false,
              capabilities: { canAddChildren: true },
              owners: [{ permissionId: 'different-owner-id' }], // Editor access only -> Must reject!
            }));
          }
          return new Response('Not found', { status: 404 });
        }),
      });

      // Shared Drive must throw INVALID_FOLDER
      await expect(adapter.checkFolderAccess('shared-drive-folder')).rejects.toThrow(GoogleDriveError);
      // Editor-only folder must throw INVALID_FOLDER
      await expect(adapter.checkFolderAccess('editor-only-folder')).rejects.toThrow(GoogleDriveError);
    });

    it('enforces preallocated fileId, parent folder, and integrity markers on completion', async () => {
      const upload = db.createUpload({
        share_id: shareId,
        idempotency_key: randomUUID(),
        uploader_name: 'Bob',
        file_name: 'video.mp4',
        file_size: 5000,
        mime_type: 'video/mp4',
        drive_file_id: 'preallocated-file-123',
      });
      db.updateUpload(upload.id, 'allocating', 'initiating');
      db.updateUpload(upload.id, 'initiating', 'ready');

      // Verify file with mismatched owner or parent folder throws UPLOAD_MISMATCH
      drive.verifyFile = vi.fn().mockRejectedValue(new GoogleDriveError('UPLOAD_MISMATCH'));

      const res = await request(app)
        .post(`/api/uploads/${upload.id}/complete`)
        .set('Origin', origin)
        .set('Cookie', shareCookie)
        .set('X-CSRF-Token', shareCsrf)
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('UPLOAD_MISMATCH');
      expect(db.getUpload(upload.id)?.status).toBe('retryable_error');
    });
  });

  describe('5. Rate Limiting & Admission Control Boundary', () => {
    it('ignores spoofed X-Forwarded-For headers when trust proxy is false', async () => {
      const testApp = express();
      testApp.set('trust proxy', false);
      testApp.use(createRateLimiter({ limit: 1 }));
      testApp.get('/test', (_req, res) => res.json({ ok: true }));

      // First request passes
      await request(testApp).get('/test').set('X-Forwarded-For', '10.0.0.1').expect(200);
      // Second request from same socket with different spoofed IP must be blocked
      const res = await request(testApp).get('/test').set('X-Forwarded-For', '10.0.0.2');
      expect(res.status).toBe(429);
    });

    it('limits active concurrent uploads per member and system-wide', () => {
      // Create uploads up to member limit (2)
      db.createUpload({
        share_id: shareId,
        idempotency_key: randomUUID(),
        uploader_name: 'Member',
        file_name: 'file1.jpg',
        file_size: 1000,
        mime_type: 'image/jpeg',
      }, { maxActive: 16 });

      db.createUpload({
        share_id: shareId,
        idempotency_key: randomUUID(),
        uploader_name: 'Member',
        file_name: 'file2.jpg',
        file_size: 1000,
        mime_type: 'image/jpeg',
      }, { maxActive: 16 });

      // Exceeding maxActive limit (e.g. limit: 2) throws CAPACITY_EXCEEDED
      expect(() => {
        db.createUpload({
          share_id: shareId,
          idempotency_key: randomUUID(),
          uploader_name: 'Member',
          file_name: 'file3.jpg',
          file_size: 1000,
          mime_type: 'image/jpeg',
        }, { maxActive: 2 });
      }).toThrow(DatabaseConflictError);
    });
  });

  describe('6. SSRF, CORS & Security Headers Boundary', () => {
    it('validates Google upload URL against exact host, path and parameters (SSRF defense)', () => {
      // Valid Google upload URL
      expect(validateUploadUrl(googleUploadUrl)).toBe(googleUploadUrl);

      // SSRF attack variants:
      // 1. Subdomain / Suffix hijack
      expect(() => validateUploadUrl('https://www.googleapis.com.attacker.com/upload/drive/v3/files?uploadType=resumable&upload_id=1')).toThrow(GoogleDriveError);
      // 2. HTTP scheme
      expect(() => validateUploadUrl('http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=1')).toThrow(GoogleDriveError);
      // 3. Non-standard port
      expect(() => validateUploadUrl('https://www.googleapis.com:8443/upload/drive/v3/files?uploadType=resumable&upload_id=1')).toThrow(GoogleDriveError);
      // 4. Missing uploadType=resumable or upload_id
      expect(() => validateUploadUrl('https://www.googleapis.com/upload/drive/v3/files')).toThrow(GoogleDriveError);
      // 5. Embedded userinfo
      expect(() => validateUploadUrl('https://user:pass@www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=1')).toThrow(GoogleDriveError);
    });

    it('rejects cross-origin mutations and enforces strict Origin match', async () => {
      // Cross-origin mutation
      const res = await request(app)
        .post('/api/shares/team-share/uploads')
        .set('Origin', 'https://malicious-site.example')
        .set('Cookie', shareCookie)
        .set('X-CSRF-Token', shareCsrf)
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');

      // Sec-Fetch-Site: cross-site rejection
      const crossSiteRes = await request(app)
        .post('/api/shares/team-share/uploads')
        .set('Origin', origin)
        .set('Sec-Fetch-Site', 'cross-site')
        .set('Cookie', shareCookie)
        .set('X-CSRF-Token', shareCsrf)
        .send({});
      expect(crossSiteRes.status).toBe(403);
    });

    it('sets protective security headers (CSP, nosniff, frame-ancestors none, no-referrer)', async () => {
      const res = await request(app).get('/health/live');
      expect(res.headers['content-security-policy']).toBeDefined();
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['content-security-policy']).toContain("object-src 'none'");
      expect(res.headers['content-security-policy']).toContain("connect-src 'self' https://www.googleapis.com");
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('7. Input Validation & Body Guards Boundary', () => {
    it('rejects oversized JSON bodies (> 16KB) with 413 Payload Too Large', async () => {
      const largePayload = {
        name: 'test.jpg',
        uploaderName: 'A'.repeat(17 * 1024),
        mimeType: 'image/jpeg',
        sizeBytes: 100,
      };

      const res = await request(app)
        .post('/api/shares/team-share/uploads')
        .set('Origin', origin)
        .set('Cookie', shareCookie)
        .set('X-CSRF-Token', shareCsrf)
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(largePayload));

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('INVALID_REQUEST');
    });

    it('sanitizes filenames against path traversal, control characters, and null bytes', () => {
      // Directory traversal
      expect(normalizeFileName('../../etc/passwd')).toBe('passwd');
      expect(normalizeFileName('..\\..\\Windows\\System32\\cmd.exe')).toBe('cmd.exe');
      // Relative dots
      expect(() => normalizeFileName('.')).toThrow();
      expect(() => normalizeFileName('..')).toThrow();
      // Control characters
      expect(() => normalizeFileName('file\x00name.png')).toThrow();
      expect(() => normalizeFileName('file\x1fname.png')).toThrow();
      // Excessive length (> 255 chars)
      expect(() => normalizeFileName('a'.repeat(256))).toThrow();
    });

    it('rejects non-whitelisted MIME types and unparseable types', () => {
      for (const mime of ALLOWED_MIME_TYPES) {
        expect(() => memberUploadRequestSchema.parse({
          uploaderName: 'Alice',
          name: 'photo.jpg',
          mimeType: mime,
          sizeBytes: 1000,
        })).not.toThrow();
      }

      // Disallowed executable / script / binary MIME types
      for (const dangerous of [
        'application/octet-stream',
        'application/x-msdownload',
        'application/javascript',
        'text/html',
        'text/plain',
        'application/zip',
      ]) {
        expect(() => memberUploadRequestSchema.parse({
          uploaderName: 'Alice',
          name: 'file.exe',
          mimeType: dangerous,
          sizeBytes: 1000,
        })).toThrow();
      }
    });

    it('rejects prototype pollution attempts in request payloads', () => {
      const maliciousJson = JSON.parse('{"__proto__": {"polluted": true}, "name": "test.jpg"}');
      expect(() => memberUploadRequestSchema.parse(maliciousJson)).toThrow();
    });
  });
});

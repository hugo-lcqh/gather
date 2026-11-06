import express from 'express';
import request from 'supertest';
import { createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, SHARE_COOKIE, AuthService } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveError } from '../server/google.js';
import { SessionCipher } from '../server/upload-store.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { UploadService, createUploadsRouter } from '../server/uploads.js';
import type { UploadDrive } from '../server/uploads.js';

const origin = 'https://uploader.example';
const url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret';
const body = { uploaderName: 'Member', name: 'photo.png', mimeType: 'image/png', sizeBytes: 100 };
let db: UploaderDatabase;
let auth: AuthService;
let drive: UploadDrive;
let service: UploadService;
let now: Date;
let app: express.Express;
let shareId: string;
let adminCookie: string;
let adminCsrf: string;
let shareCookie: string;
let csrf: string;
async function unlock(slug = 'photos', passcode = '') {
  const session = (await auth.unlockShare(slug, passcode))!;
  return { cookie: `${SHARE_COOKIE}=${session.token}`, csrf: session.csrfToken };
}
function initiate(key = randomUUID(), data = body) {
  return request(app).post('/api/shares/photos/uploads').set('Origin', origin).set('Cookie', shareCookie)
    .set('X-CSRF-Token', csrf).set('Idempotency-Key', key).send(data);
}
beforeEach(async () => {
  now = new Date('2026-01-01T00:00:00.000Z');
  db = new UploaderDatabase(':memory:', () => now);
  shareId = db.createShare({ slug: 'photos', title: 'Photos', folder_id: 'dynamic-folder' }).id;
  auth = new AuthService({ shares: db, adminPassword: 'long admin test password', sessionPepper: 'p'.repeat(32), clock: () => now.getTime() });
  const admin = (await auth.loginAdmin('long admin test password'))!;
  adminCookie = `${ADMIN_COOKIE}=${admin.token}`; adminCsrf = admin.csrfToken;
  const member = await unlock(); shareCookie = member.cookie; csrf = member.csrf;
  drive = { checkFolderAccess: vi.fn().mockResolvedValue({ folderId: 'dynamic-folder', ownerPermissionId: 'owner', storageQuota: {} }),
    generateFileId: vi.fn().mockImplementation(async () => `drive-${randomUUID()}`),
    createResumableUploadSession: vi.fn().mockImplementation(async (metadata) => ({ fileId: metadata.fileId, uploadUrl: url })),
    verifyFile: vi.fn().mockResolvedValue({}) };
  service = new UploadService({ db, drive, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1), instanceId: 'instance', clock: () => now });
  app = express(); app.use(express.json({ limit: '16kb' })); app.use('/api', createUploadsRouter({ service, auth, appOrigin: origin }));
});
afterEach(() => db.close());

describe('admin shares and access', () => {
  it('creates a validated dynamic folder share with a hashed PIN; lists, updates, deletes', async () => {
    const created = await request(app).post('/api/admin/shares').set('Origin', origin).set('Cookie', adminCookie).set('X-CSRF-Token', adminCsrf)
      .send({ title: 'Videos', folderId: 'another-folder', passcode: '123456', expiresAt: '2026-02-01T00:00:00.000Z' });
    expect(created.status).toBe(201);
    expect(drive.checkFolderAccess).toHaveBeenCalledWith('another-folder');
    expect(created.body).toMatchObject({ title: 'Videos', folderId: 'another-folder', requiresPasscode: true });
    const record = db.getShare(created.body.id)!;
    expect(record.passcode_hash).toMatch(/^scrypt\$/u);
    expect(JSON.stringify(created.body)).not.toContain(record.passcode_hash);
    expect((await request(app).get('/api/admin/shares').set('Cookie', adminCookie)).body.shares).toHaveLength(2);
    const changed = await request(app).patch(`/api/admin/shares/${record.id}`).set('Origin', origin).set('Cookie', adminCookie).set('X-CSRF-Token', adminCsrf).send({ active: false, passcode: null });
    expect(changed.body).toMatchObject({ active: false, requiresPasscode: false });
    expect((await request(app).delete(`/api/admin/shares/${record.id}`).set('Origin', origin).set('Cookie', adminCookie).set('X-CSRF-Token', adminCsrf).send({})).status).toBe(204);
  });
  it('protects admin operations and checks Origin, CSRF and strict DTOs before Google', async () => {
    expect((await request(app).get('/api/admin/shares')).status).toBe(401);
    expect((await request(app).get('/api/admin/shares').set('Cookie', shareCookie)).status).toBe(401);
    expect((await request(app).post('/api/admin/shares').set('Origin', 'https://evil.example').set('Cookie', adminCookie).send({})).status).toBe(403);
    expect((await request(app).post('/api/admin/shares').set('Origin', origin).set('Cookie', adminCookie).send({})).status).toBe(403);
    expect((await initiate(randomUUID(), { ...body, folderId: 'evil' } as typeof body)).status).toBe(400);
    expect(drive.createResumableUploadSession).not.toHaveBeenCalled();
  });
  it('exposes safe share info and supports PIN/no-PIN unlock with secure cookies', async () => {
    const info = await request(app).get('/api/shares/photos');
    expect(info.headers['cache-control']).toBe('no-store');
    expect(info.body).toMatchObject({ title: 'Photos', requiresPasscode: false });
    expect(info.body.folderId).toBeUndefined();
    const open = await request(app).post('/api/shares/photos/unlock').set('Origin', origin).send({});
    expect(open.status).toBe(200);
    expect(open.headers['set-cookie'][0]).toContain('HttpOnly');
    const pin = await request(app).post('/api/admin/shares').set('Origin', origin).set('Cookie', adminCookie).set('X-CSRF-Token', adminCsrf).send({ title: 'PIN', folderId: 'folder', passcode: '1234' });
    const path = `/api/shares/${pin.body.slug}/unlock`;
    expect((await request(app).post(path).set('Origin', origin).send({ passcode: 'wrong' })).status).toBe(401);
    expect((await request(app).post(path).set('Origin', origin).send({ passcode: '1234' })).status).toBe(200);
  });
});

describe('allocation ownership and rate limits', () => {
  it('binds admission to the authenticated sender and hides capabilities from another same-share sender', async () => {
    const key = randomUUID();
    const first = await initiate(key);
    const saved = db.getUpload(first.body.id)!;
    expect(saved.sender_id).toBe(auth.authenticate(shareCookie.split('=')[1], 'share', shareId)?.senderId);
    const other = await unlock();
    shareCookie = other.cookie; csrf = other.csrf;
    for (const data of [body, { ...body, sizeBytes: 101 }]) {
      const replay = await initiate(key, data);
      expect(replay.status).toBe(404);
      expect(JSON.stringify(replay.body)).not.toContain(url);
    }
    const session = await request(app).post(`/api/uploads/${first.body.id}/session`).set('Origin', origin)
      .set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({});
    expect(session.status).toBe(404);
    // The legacy metadata read remains share-scoped, but never includes capability.
    expect((await request(app).get(`/api/uploads/${first.body.id}`).set('Cookie', shareCookie)).status).toBe(200);
    expect(db.listUploads()).toHaveLength(1);
    expect(drive.createResumableUploadSession).toHaveBeenCalledTimes(1);
  });
  it('returns retryable capacity 429 with a two-second deadline and allows replay at capacity', async () => {
    const keys = Array.from({ length: 4 }, () => randomUUID());
    const results = await Promise.all(keys.map((key) => initiate(key)));
    expect(results.map((result) => result.status)).toEqual([201, 201, 201, 201]);
    expect((await initiate(keys[0])).status).toBe(201);
    const rejected = await initiate();
    expect(rejected.status).toBe(429);
    expect(rejected.headers['retry-after']).toBe('2');
    expect(rejected.body.error).toMatchObject({ code: 'CAPACITY_EXCEEDED', retryable: true, retryAfterMs: 2000 });
    expect(db.reservedBytes()).toBe(400);
  });
  it('accepts a batch of fifty and counts committed allocations only, not replay or rejected requests', async () => {
    const key = randomUUID();
    const initial = await initiate(key);
    for (let i = 0; i < 50; i++) expect((await initiate(key)).status).toBe(201);
    // Rollback after insertion must not consume hourly quota.
    const create = vi.spyOn(db, 'createUpload');
    const originalCreate = db.createUpload.bind(db);
    create.mockImplementationOnce((...args) => { originalCreate(...args); throw new Error('rollback'); });
    expect((await initiate()).status).toBe(503);
    create.mockRestore();
    db.updateUpload(initial.body.id, 'ready', 'failed');
    for (let i = 1; i < 200; i++) {
      const result = await initiate();
      expect(result.status).toBe(201);
      db.updateUpload(result.body.id, 'ready', 'failed');
    }
    now = new Date(now.getTime() + 12_345);
    const rejected = await initiate();
    expect(rejected.status).toBe(429);
    expect(rejected.headers['retry-after']).toBe('3588');
    expect(rejected.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterMs: 3_587_655 });
    expect(db.listUploads(undefined, 1000)).toHaveLength(200);
    // A terminal replay still reaches lifecycle validation, rather than spending allocation quota.
    expect((await initiate(key)).status).toBe(409);
    expect(db.reservedBytes()).toBe(0);
    now = new Date('2026-01-01T01:00:00.000Z');
    expect((await initiate()).status).toBe(201);
  });
  it('admits fifty files in four-file waves without the legacy twenty-request share limit', async () => {
    let completed = 0;
    for (let start = 0; start < 50; start += 4) {
      const results = await Promise.all(Array.from({ length: Math.min(4, 50 - start) }, () => initiate()));
      for (const result of results) {
        expect(result.status).toBe(201);
        const verified = await request(app).post(`/api/uploads/${result.body.id}/complete`).set('Origin', origin)
          .set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({});
        expect(verified.body.state).toBe('completed');
        completed++;
      }
    }
    expect(completed).toBe(50);
    expect(db.reservedBytes()).toBe(0);
    expect(drive.createResumableUploadSession).toHaveBeenCalledTimes(50);
  });
  it('limits replay floods to 300 requests per sender per minute without overwriting the remaining window', async () => {
    const key = randomUUID();
    const created = await initiate(key);
    for (let i = 1; i < 300; i++) expect((await initiate(key)).status).toBe(201);
    now = new Date(now.getTime() + 1234);
    const limited = await initiate(key);
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('59');
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterMs: 58_766 });
    now = new Date('2026-01-01T00:01:00.000Z');
    expect((await initiate(key)).body.id).toBe(created.body.id);
    expect(db.listUploads()).toHaveLength(1);
  });
  it('limits the share to 1000 committed allocations across senders without spending another sender token on rejection', async () => {
    for (let sender = 0; sender < 5; sender++) {
      const senderId = randomUUID();
      for (let i = 0; i < 200; i++) {
        const result = await service.initiate('photos', body, randomUUID(), senderId);
        db.updateUpload(result.id, 'ready', 'failed');
      }
    }
    const rejected = await initiate();
    expect(rejected.status).toBe(429);
    expect(rejected.headers['retry-after']).toBe('3600');
    expect(rejected.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterMs: 3_600_000 });
    expect(db.listUploads(undefined, 1000)).toHaveLength(1000);
    expect(db.reservedBytes()).toBe(0);
    now = new Date('2026-01-01T01:00:00.000Z');
    expect((await initiate()).status).toBe(201);
  });
});

describe('direct upload lifecycle', () => {
  it('decrypts the legacy AES-GCM URL format and keeps new capabilities readable by the old format', async () => {
    const created = await initiate();
    const saved = db.getUpload(created.body.id)!;
    const key = Buffer.alloc(32, 7);
    // Independent legacy algorithm: exact tuple order, null member, no domain prefix.
    for (const memberId of [null, 'legacy-member']) {
      const upload = { ...saved, member_id: memberId };
      const aad = Buffer.from(JSON.stringify([upload.id, upload.member_id, upload.share_id]));
      const iv = Buffer.alloc(12, 3);
      const legacy = createCipheriv('aes-256-gcm', key, iv);
      legacy.setAAD(aad);
      const ciphertext = Buffer.concat([legacy.update(url, 'utf8'), legacy.final()]);
      const fixture = { ...upload, session_ciphertext: ciphertext.toString('base64'),
        session_iv: iv.toString('base64'), session_tag: legacy.getAuthTag().toString('base64'), key_version: 1 };
      expect(service.cipher.decrypt(fixture)).toBe(url);
      const patch = service.cipher.encrypt(upload, url);
      const oldReader = createDecipheriv('aes-256-gcm', key, Buffer.from(patch.session_iv!, 'base64'));
      oldReader.setAAD(aad);
      oldReader.setAuthTag(Buffer.from(patch.session_tag!, 'base64'));
      expect(Buffer.concat([oldReader.update(Buffer.from(patch.session_ciphertext!, 'base64')), oldReader.final()]).toString('utf8')).toBe(url);
      if (memberId === null) {
        db.connection.prepare('UPDATE uploads SET session_ciphertext = ?, session_iv = ?, session_tag = ?, key_version = ? WHERE id = ?')
          .run(fixture.session_ciphertext, fixture.session_iv, fixture.session_tag, fixture.key_version, saved.id);
        const session = await request(app).post(`/api/uploads/${saved.id}/session`).set('Origin', origin)
          .set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({});
        expect(session.status).toBe(200);
        expect(session.body.uploadUrl).toBe(url);
      }
    }
  });
  it('fails safely for changed legacy context, keys, versions and non-upload plaintext', async () => {
    const created = await initiate();
    const saved = db.getUpload(created.body.id)!;
    for (const patch of [{ id: 'other' }, { member_id: 'other' }, { share_id: 'other' },
      { key_version: 99 }, { key_version: null }, { session_tag: 'invalid' }]) {
      expect(() => service.cipher.decrypt({ ...saved, ...patch })).toThrow(/^Capability unavailable$/u);
    }
    const wrongKey = new SessionCipher(new Map([[1, Buffer.alloc(32, 8)]]), 1);
    expect(() => wrongKey.decrypt(saved)).toThrow(/^Capability unavailable$/u);
    const secrets = new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1);
    const invalidUrl = secrets.encrypt('private-not-an-upload-url', [saved.id, saved.member_id, saved.share_id]);
    expect(() => service.cipher.decrypt({ ...saved, session_ciphertext: invalidUrl.ciphertext,
      session_iv: invalidUrl.iv, session_tag: invalidUrl.tag, key_version: invalidUrl.keyVersion })).toThrow(/^Capability unavailable$/u);
    for (const domain of ['google-account', 'google-oauth-client', 'google-oauth-state']) {
      const secret = secrets.encrypt(url, [domain, saved.id]);
      expect(() => service.cipher.decrypt({ ...saved, session_ciphertext: secret.ciphertext,
        session_iv: secret.iv, session_tag: secret.tag, key_version: secret.keyVersion })).toThrow(/^Capability unavailable$/u);
    }
    db.connection.prepare('UPDATE uploads SET key_version = 99 WHERE id = ?').run(saved.id);
    const failed = await request(app).post(`/api/uploads/${saved.id}/session`).set('Origin', origin)
      .set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({});
    expect(failed.status).toBe(503);
    expect(JSON.stringify(failed.body)).not.toContain(url);
    expect(JSON.stringify(failed.body)).not.toContain(saved.session_ciphertext);
  });
  it('allocates once, persists ID before initiation and encrypts capability bound to upload', async () => {
    drive.createResumableUploadSession = vi.fn(async (metadata) => {
      expect(db.getUpload(metadata.uploadId)?.drive_file_id).toBe(metadata.fileId);
      expect(metadata.folderId).toBe('dynamic-folder');
      return { fileId: metadata.fileId, uploadUrl: url };
    });
    const key = randomUUID();
    const [first, second] = await Promise.all([initiate(key), initiate(key)]);
    const ready = [first, second].find((result) => result.status === 201)!;
    expect(ready.body.uploadUrl).toBe(url);
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
    expect(drive.createResumableUploadSession).toHaveBeenCalledTimes(1);
    const saved = db.getUpload(ready.body.id)!;
    expect(JSON.stringify(saved)).not.toContain('upload_id');
    expect(service.cipher.decrypt(saved)).toBe(url);
    expect(() => service.cipher.decrypt({ ...saved, id: 'different' })).toThrow('Capability unavailable');
    expect(db.reservedBytes()).toBe(100);
    expect((await initiate(key, { ...body, sizeBytes: 101 })).status).toBe(409);
  });
  it('verifies only persisted metadata, completes idempotently and releases once', async () => {
    const created = await initiate();
    const path = `/api/uploads/${created.body.id}/complete`;
    expect((await request(app).post(path).set('Origin', origin).set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({ fileId: 'forged' })).status).toBe(400);
    for (let count = 0; count < 2; count++) {
      expect((await request(app).post(path).set('Origin', origin).set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({})).body.state).toBe('completed');
    }
    expect(drive.verifyFile).toHaveBeenCalledTimes(1);
    expect(drive.verifyFile).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'dynamic-folder', sizeBytes: 100, uploadId: created.body.id }));
    expect(db.reservedBytes()).toBe(0);
    expect(db.getUpload(created.body.id)?.session_ciphertext).toBeNull();
    expect((await request(app).delete(`/api/uploads/${created.body.id}`).set('Origin', origin).set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({})).status).toBe(409);
  });
  it('hides other shares uploads and refuses reissue after share deactivation or lease expiry', async () => {
    const created = await initiate();
    db.createShare({ slug: 'other', title: 'Other', folder_id: 'other-folder' });
    const other = await unlock('other');
    expect((await request(app).get(`/api/uploads/${created.body.id}`).set('Cookie', other.cookie)).status).toBe(404);
    expect((await request(app).get(`/api/uploads/${created.body.id}`).set('Cookie', shareCookie)).body.uploadUrl).toBeUndefined();
    now = new Date(now.getTime() + 24 * 60 * 60_000);
    expect(() => service.session(db.getUpload(created.body.id)!)).toThrow('SESSION_EXPIRED');
    db.updateShare(shareId, { active: false });
    expect((await initiate()).status).toBe(410);
  });
  it('does not retry ambiguous initiation or accept media and enforces byte reservations', async () => {
    drive.createResumableUploadSession = vi.fn().mockRejectedValue(new Error(`sensitive ${url}`));
    const key = randomUUID();
    const failed = await initiate(key);
    expect(failed.status).toBe(503);
    expect(JSON.stringify(failed.body)).not.toContain('upload_id');
    expect((await initiate(key)).status).toBe(202);
    expect(drive.createResumableUploadSession).toHaveBeenCalledTimes(1);
    expect((await request(app).put('/api/uploads/media').set('Origin', origin).send(Buffer.from('media'))).status).toBe(404);
    service = new UploadService({ db, drive, cipher: service.cipher, instanceId: 'instance', admission: { availableBytes: 150 } });
    await expect(service.initiate('photos', body, randomUUID())).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED' });
  });
  it('rejects mismatching Google metadata and preserves reservation for reconciliation', async () => {
    const created = await initiate();
    drive.verifyFile = vi.fn().mockRejectedValue(new GoogleDriveError('UPLOAD_MISMATCH'));
    const result = await request(app).post(`/api/uploads/${created.body.id}/complete`).set('Origin', origin).set('Cookie', shareCookie).set('X-CSRF-Token', csrf).send({});
    expect(result.status).toBe(409);
    expect(db.getUpload(created.body.id)?.status).toBe('retryable_error');
    expect(db.reservedBytes()).toBe(100);
  });
});

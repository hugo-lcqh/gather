import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, SHARE_COOKIE, AuthService } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveError } from '../server/google.js';
import { SessionCipher } from '../server/upload-store.js';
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

describe('direct upload lifecycle', () => {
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

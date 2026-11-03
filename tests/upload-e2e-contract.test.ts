import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService, SHARE_COOKIE } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { validateUploadUrl } from '../server/google.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService, createUploadsRouter } from '../server/uploads.js';
import type { UploadDrive } from '../server/uploads.js';

// Diagnostic regression coverage for the capability contract used by the E2E fixture.
const origin = 'https://uploader.example';
const incompleteUrl = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=mock-upload-test';
const validUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=mock-upload-test';
const databases: UploaderDatabase[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function fixture(uploadUrl: string) {
  const db = new UploaderDatabase(':memory:');
  databases.push(db);
  db.createShare({ slug: 'rca-upload', title: 'RCA upload', folder_id: 'test-folder' });
  const auth = new AuthService({ shares: db, adminPassword: 'admin-e2e-secure-password', sessionPepper: 'p'.repeat(32) });
  const session = (await auth.unlockShare('rca-upload', ''))!;
  const drive: UploadDrive = {
    checkFolderAccess: vi.fn().mockResolvedValue({ folderId: 'test-folder', ownerPermissionId: 'owner', storageQuota: {} }),
    generateFileId: vi.fn().mockResolvedValue('drive-file-test'),
    createResumableUploadSession: vi.fn(async (metadata) => ({ fileId: metadata.fileId, uploadUrl })),
    verifyFile: vi.fn().mockResolvedValue({}),
  };
  const service = new UploadService({ db, drive, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1), instanceId: 'e2e-instance' });
  const app = express();
  app.use(express.json());
  app.use('/api', createUploadsRouter({ service, auth, appOrigin: origin }));
  const post = (path: string, body: object) => request(app).post(path)
    .set('Origin', origin).set('Cookie', `${SHARE_COOKIE}=${session.token}`)
    .set('X-CSRF-Token', session.csrfToken).set('Idempotency-Key', randomUUID()).send(body);
  return { db, drive, post };
}

const input = { uploaderName: 'E2E member', name: 'photo-model-01.jpg', mimeType: 'image/jpeg', sizeBytes: 23 };

describe('E2E mock capability contract', () => {
  it('rejects a session URL without uploadType=resumable, but accepts the proposed URL', () => {
    expect(() => validateUploadUrl(incompleteUrl)).toThrow('INVALID_UPLOAD_URL');
    expect(validateUploadUrl(validUrl)).toBe(validUrl);
  });

  it('reproduces the E2E 503 at initiation, before completion can run', async () => {
    const { db, drive, post } = await fixture(incompleteUrl);
    const result = await post('/api/shares/rca-upload/uploads', input);
    expect(result.status).toBe(503);
    expect(result.body.error).toMatchObject({ code: 'DRIVE_UNAVAILABLE', retryable: false });
    expect(drive.generateFileId).toHaveBeenCalledOnce();
    expect(drive.createResumableUploadSession).toHaveBeenCalledOnce();
    expect(drive.verifyFile).not.toHaveBeenCalled();
    const saved = db.listUploads(db.getShareBySlug('rca-upload')!.id)[0];
    expect(saved.status).toBe('retryable_error');
    expect(saved.session_ciphertext).toBeNull();
  });

  it.each([
    { ...input },
    { ...input, name: 'scene-01-take-02.mp4', mimeType: 'video/mp4', sizeBytes: 24 },
  ])('allows initiation and completion for $name with only the capability corrected', async (metadata) => {
    const { db, drive, post } = await fixture(validUrl);
    const created = await post('/api/shares/rca-upload/uploads', metadata);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ state: 'ready', uploadUrl: validUrl });
    const completed = await post(`/api/uploads/${created.body.id}/complete`, {});
    expect(completed.status).toBe(200);
    expect(completed.body.state).toBe('completed');
    expect(drive.verifyFile).toHaveBeenCalledOnce();
    expect(drive.verifyFile).toHaveBeenCalledWith(expect.objectContaining({
      name: metadata.name, mimeType: metadata.mimeType, sizeBytes: metadata.sizeBytes,
      fileId: 'drive-file-test', uploadId: created.body.id,
    }));
    expect(db.getUpload(created.body.id)?.status).toBe('completed');
    expect(db.reservedBytes()).toBe(0);
  });
});

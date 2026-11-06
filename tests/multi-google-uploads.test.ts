import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, AuthService } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { assertAccountOperation } from '../server/drive-registry.js';
import type { DriveOperation } from '../server/drive-registry.js';
import type { GoogleAccountRecord } from '../server/google-accounts-store.js';
import { reconcileUploads } from '../server/reconcile.js';
import { ShareAccountChangeService } from '../server/share-account-change.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService, createUploadsRouter } from '../server/uploads.js';

const origin = 'https://uploader.example.test';
const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=test-only';
const body = { uploaderName: 'Sender', name: 'photo.jpg', sizeBytes: 123, mimeType: 'image/jpeg' };
let db: UploaderDatabase;
let service: UploadService;
let now: Date;
let accountA: string;
let accountB: string;
let share: ReturnType<UploaderDatabase['createShare']>;
function mockDrive(label: string) {
  return {
    checkFolderAccess: vi.fn(async (folderId: string) => ({ folderId, ownerPermissionId: label, storageQuota: {} })),
    generateFileId: vi.fn(async () => `${label}-${randomUUID()}`),
    createFolder: vi.fn(async (input: { folderId: string }) => ({ folderId: input.folderId })),
    createResumableUploadSession: vi.fn(async (input: { fileId: string }) => ({ fileId: input.fileId, uploadUrl })),
    verifyFile: vi.fn(async () => ({ id: 'verified', name: 'photo.jpg', mimeType: 'image/jpeg', size: '123',
      parents: [], owners: [], trashed: false, appProperties: { uploaderUploadId: 'test', uploaderInstanceId: 'test-instance' } })),
  };
}
let driveA: ReturnType<typeof mockDrive>;
let driveB: ReturnType<typeof mockDrive>;
let registry: { forAccount: ReturnType<typeof vi.fn<(id: string | null, operation?: DriveOperation) => ReturnType<typeof mockDrive>>> };
function account() {
  const id = randomUUID();
  db.connection.prepare(`INSERT INTO google_accounts
    (id,email,display_name,permission_id,oauth_client_id,root_folder_id,root_folder_request_id,
      token_ciphertext,token_iv,token_tag,key_version,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,'active',?,?)`).run(id, `${id}@example.test`, 'Test', id, 'client', `root-${id}`, randomUUID(),
    'test-ciphertext', 'test-iv', 'test-tag', now.toISOString(), now.toISOString());
  return id;
}
function status(id: string, value: string) {
  db.connection.prepare('UPDATE google_accounts SET status = ? WHERE id = ?').run(value, id);
}
beforeEach(() => {
  now = new Date('2026-06-01T12:00:00.000Z');
  db = new UploaderDatabase(':memory:', () => now);
  accountA = account(); accountB = account();
  driveA = mockDrive('A'); driveB = mockDrive('B');
  registry = { forAccount: vi.fn((id, operation = 'verify') => {
    const row = db.connection.prepare('SELECT status,disabled FROM google_accounts WHERE id = ?').get(id) as
      Pick<GoogleAccountRecord, 'status'> & { disabled: number };
    assertAccountOperation(row.status, operation, row.disabled !== 0);
    return id === accountA ? driveA : driveB;
  }) };
  service = new UploadService({ db, driveRegistry: registry, instanceId: 'test-instance', clock: () => now,
    cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1) });
  share = db.createShare({ title: 'Photos', folder_id: 'folder-A' });
  db.connection.prepare('UPDATE shares SET account_id = ? WHERE id = ?').run(accountA, share.id);
});
afterEach(() => db.close());

describe('upload account operation policy', () => {
  it('keeps in-flight verify/reconcile on A after the admin route switches the share to B; new sessions use B', async () => {
    const first = await service.initiate(share.slug, body, randomUUID());
    const second = await service.initiate(share.slug, { ...body, name: 'other.jpg' }, randomUUID());
    const auth = new AuthService({ shares: db, adminPassword: 'test-password-only', sessionPepper: 'p'.repeat(32) });
    const admin = (await auth.loginAdmin('test-password-only'))!;
    const change = new ShareAccountChangeService({ db, registry, instanceId: 'test-instance' });
    const app = express();
    app.use(express.json());
    app.use('/api', createUploadsRouter({ service, auth, appOrigin: origin, shareAccountChange: change, driveRegistry: registry }));
    const switched = await request(app).post(`/api/admin/shares/${share.id}/account`).set('Origin', origin)
      .set('Cookie', `${ADMIN_COOKIE}=${admin.token}`).set('X-CSRF-Token', admin.csrfToken)
      .send({ accountId: accountB, expectedAccountId: accountA }).expect(200);
    expect(switched.body).toMatchObject({ accountId: accountB, accountEmail: `${accountB}@example.test` });
    expect(driveB.createFolder).toHaveBeenCalledWith(expect.objectContaining({ parentFolderId: `root-${accountB}` }));
    await service.complete(first.id);
    expect(driveA.verifyFile).toHaveBeenCalledWith(expect.objectContaining({ uploadId: first.id, folderId: 'folder-A' }));
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await reconcileUploads({ service, clock: () => now })).completed).toBe(1);
    expect(db.getUpload(second.id)?.status).toBe('completed');
    expect(driveA.verifyFile).toHaveBeenLastCalledWith(expect.objectContaining({ uploadId: second.id, folderId: 'folder-A' }));
    const third = await service.initiate(share.slug, body, randomUUID());
    expect(db.getUpload(third.id)).toMatchObject({ account_id: accountB, folder_id: switched.body.folderId });
    expect(driveB.createResumableUploadSession).toHaveBeenCalledWith(expect.objectContaining({ uploadId: third.id, folderId: switched.body.folderId }));
    expect(driveB.verifyFile).not.toHaveBeenCalled();
    expect(registry.forAccount).toHaveBeenCalledWith(accountA);
    expect(registry.forAccount).toHaveBeenCalledWith(accountB, 'create');
  });

  it('blocks disabled new allocations without persisting a row, but allows capability replay, completion and reconciliation', async () => {
    const key = randomUUID();
    const first = await service.initiate(share.slug, body, key);
    const second = await service.initiate(share.slug, { ...body, name: 'other.jpg' }, randomUUID());
    db.connection.prepare('UPDATE google_accounts SET disabled = 1 WHERE id = ?').run(accountA);
    expect(await service.initiate(share.slug, body, key)).toEqual(first);
    expect(service.session(db.getUpload(first.id)!)).toEqual(first);
    await expect(service.initiate(share.slug, body, randomUUID())).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(db.listUploads(share.id)).toHaveLength(2);
    expect(driveA.createResumableUploadSession).toHaveBeenCalledTimes(2);
    await service.complete(first.id);
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await reconcileUploads({ service, clock: () => now })).completed).toBe(1);
    expect(db.getUpload(second.id)?.status).toBe('completed');
    expect(driveA.verifyFile).toHaveBeenCalledTimes(2);
  });

  it.each(['needs_reauth', 'provisioning', 'deleted'])('fails closed for %s on both new session and verify', async value => {
    const first = await service.initiate(share.slug, body, randomUUID());
    status(accountA, value);
    await expect(service.initiate(share.slug, body, randomUUID())).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    await expect(service.complete(first.id)).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(db.listUploads(share.id)).toHaveLength(1);
    expect(driveA.verifyFile).not.toHaveBeenCalled();
    expect(driveB.createResumableUploadSession).not.toHaveBeenCalled();
  });
});

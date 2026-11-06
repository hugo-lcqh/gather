import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveError } from '../server/google.js';
import { reconcileUploads } from '../server/reconcile.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';
import type { UploadDrive } from '../server/uploads.js';

const body = { uploaderName: 'Member', name: 'photo.png', mimeType: 'image/png', sizeBytes: 100 };
const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret';
let db: UploaderDatabase;
let service: UploadService;
let shareId: string;
let accountA: string;
let accountB: string;
let driveA: UploadDrive;
let driveB: UploadDrive;
let forAccount: ReturnType<typeof vi.fn<(accountId: string | null) => UploadDrive>>;
function fakeDrive(): UploadDrive {
  return { checkFolderAccess: vi.fn(), generateFileId: vi.fn().mockImplementation(async () => `drive-${randomUUID()}`),
    createResumableUploadSession: vi.fn().mockImplementation(async (metadata) => ({ fileId: metadata.fileId, uploadUrl })),
    verifyFile: vi.fn().mockResolvedValue({}) };
}
function account(): string {
  const id = randomUUID();
  db.connection.prepare(`INSERT INTO google_accounts
    (id,email,display_name,permission_id,oauth_client_id,root_folder_id,root_folder_request_id,
      token_ciphertext,token_iv,token_tag,key_version,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,'active',?,?)`).run(id, 'test@example.com', 'Test', id, 'client', 'root', randomUUID(),
    'ciphertext', 'iv', 'tag', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  return id;
}
function switchTo(accountId: string | null, folderId: string) {
  db.connection.prepare('UPDATE shares SET account_id = ?, folder_id = ? WHERE id = ?').run(accountId, folderId, shareId);
}
function saved(key = randomUUID()) {
  return db.createUpload({ share_id: shareId, idempotency_key: key, uploader_name: body.uploaderName,
    file_name: body.name, file_size: body.sizeBytes, mime_type: body.mimeType });
}
beforeEach(() => {
  db = new UploaderDatabase(':memory:');
  shareId = db.createShare({ slug: 'photos', title: 'Photos', folder_id: 'folder-a' }).id;
  accountA = account(); accountB = account();
  switchTo(accountA, 'folder-a');
  driveA = fakeDrive(); driveB = fakeDrive();
  forAccount = vi.fn((id: string | null) => {
    if (id === accountA) return driveA;
    if (id === accountB) return driveB;
    throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
  });
  service = new UploadService({ db, driveRegistry: { forAccount },
    cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1), instanceId: 'instance' });
});
afterEach(() => db.close());

describe('upload destination snapshots', () => {
  it('uses only upload metadata, without reading a live share destination', () => {
    const upload = saved();
    const allocated = db.updateUpload(upload.id, 'allocating', 'initiating', { drive_file_id: 'file-a' })!;
    switchTo(accountB, 'folder-b');
    const getShare = vi.spyOn(db, 'getShare').mockImplementation(() => { throw new Error('must not read share'); });
    expect(service.metadata(allocated)).toMatchObject({ folderId: 'folder-a', fileId: 'file-a' });
    expect(getShare).not.toHaveBeenCalled();
  });

  it('retries allocating and ready uploads at the old account/folder, then admits new uploads at the new destination', async () => {
    const key = randomUUID();
    const upload = saved(key);
    switchTo(accountB, 'folder-b');
    const ready = await service.initiate('photos', body, key);
    expect(ready).toMatchObject({ id: upload.id, state: 'ready' });
    expect(await service.initiate('photos', body, key)).toEqual(ready);
    expect(service.session(db.getUpload(upload.id)!)).toEqual(ready);
    expect(driveA.createResumableUploadSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ folderId: 'folder-a' }));
    await service.complete(upload.id);
    expect(driveA.verifyFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ folderId: 'folder-a' }));
    expect(driveB.generateFileId).not.toHaveBeenCalled();
    const next = await service.initiate('photos', body, randomUUID());
    expect(db.getUpload(next.id)).toMatchObject({ account_id: accountB, folder_id: 'folder-b' });
    expect(driveB.createResumableUploadSession).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'folder-b' }));
    expect(db.reservedBytes()).toBe(100);
  });

  it('reconciles a DB-account upload with its original adapter after switching the share', async () => {
    const ready = await service.initiate('photos', body, randomUUID());
    switchTo(accountB, 'folder-b');
    const lease = db.getUpload(ready.id)!.lease_expires_at;
    const result = await reconcileUploads({ service, clock: () => new Date(Date.parse(lease) + 1000) });
    expect(result.completed).toBe(1);
    expect(forAccount).toHaveBeenLastCalledWith(accountA);
    expect(driveA.verifyFile).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'folder-a' }));
    expect(driveB.verifyFile).not.toHaveBeenCalled();
    expect(db.reservedBytes()).toBe(0);
  });

  it('retains the committed snapshot when a switch happens during Drive ID allocation', async () => {
    driveA.generateFileId = vi.fn(async () => {
      expect(db.connection.inTransaction).toBe(false);
      switchTo(accountB, 'folder-b');
      return 'file-a';
    });
    const ready = await service.initiate('photos', body, randomUUID());
    expect(db.getUpload(ready.id)).toMatchObject({ account_id: accountA, folder_id: 'folder-a' });
    expect(driveA.createResumableUploadSession).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'folder-a' }));
    expect(driveB.createResumableUploadSession).not.toHaveBeenCalled();
  });

  it('uses the fresh share in admission rather than the pre-transaction share', async () => {
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce((work) => {
      switchTo(accountB, 'folder-b');
      return transaction(work);
    });
    const ready = await service.initiate('photos', body, randomUUID());
    expect(db.getUpload(ready.id)).toMatchObject({ account_id: accountB, folder_id: 'folder-b' });
    expect(driveA.generateFileId).not.toHaveBeenCalled();
    expect(driveB.createResumableUploadSession).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'folder-b' }));
  });

  it('keeps legacy env injection working but never falls back for a DB account', async () => {
    const envDrive = fakeDrive();
    const legacy = new UploadService({ db, drive: envDrive, cipher: service.cipher, instanceId: 'instance' });
    await expect(legacy.initiate('photos', body, randomUUID())).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(envDrive.generateFileId).not.toHaveBeenCalled();
    switchTo(null, 'env-folder');
    const ready = await legacy.initiate('photos', body, randomUUID());
    await legacy.complete(ready.id);
    expect(envDrive.verifyFile).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'env-folder' }));
  });

  it('fails closed on legacy unknown folders before resolving an adapter or reading the live share', async () => {
    const upload = saved();
    db.updateUpload(upload.id, 'allocating', 'initiating', { drive_file_id: 'legacy-file' });
    // Migration leaves member-only legacy rows with NULL folder; simulate that persisted shape.
    const memberId = randomUUID();
    const now = new Date().toISOString();
    db.connection.prepare('INSERT INTO members (id,username,display_name,password_hash,created_at) VALUES (?,?,?,?,?)')
      .run(memberId, 'legacy', 'Legacy', 'unused-hash', now);
    db.connection.prepare('UPDATE uploads SET share_id = NULL, member_id = ?, account_id = NULL, folder_id = NULL WHERE id = ?')
      .run(memberId, upload.id);
    expect(() => service.metadata(db.getUpload(upload.id)!)).toThrow('CONFLICT');
    await expect(service.complete(upload.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(forAccount).not.toHaveBeenCalled();
    expect(driveA.verifyFile).not.toHaveBeenCalled();
    expect(db.getUpload(upload.id)).toMatchObject({ status: 'retryable_error', reserved_bytes: 100 });
  });
});

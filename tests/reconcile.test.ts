import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveError } from '../server/google.js';
import { reconcileUploads } from '../server/reconcile.js';
import { SessionCipher, UploadStore } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';
import type { UploadDrive } from '../server/uploads.js';

let now: Date;
let db: UploaderDatabase;
let service: UploadService;
let store: UploadStore;
let drive: UploadDrive;
let shareId: string;
const body = { uploaderName: 'Member', name: 'photo.png', mimeType: 'image/png', sizeBytes: 100 };
async function ready() { return service.initiate('photos', body, randomUUID()); }
function run() { return reconcileUploads({ service, store, clock: () => now }); }
function stale() { now = new Date(now.getTime() + 25 * 60 * 60_000); }
beforeEach(() => {
  now = new Date('2026-01-01T00:00:00.000Z');
  db = new UploaderDatabase(':memory:', () => now);
  shareId = db.createShare({ slug: 'photos', title: 'Photos', folder_id: 'folder' }).id;
  drive = { checkFolderAccess: vi.fn(), generateFileId: vi.fn().mockImplementation(async () => `drive-${randomUUID()}`),
    createResumableUploadSession: vi.fn().mockImplementation(async (metadata) => ({ fileId: metadata.fileId,
      uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret' })), verifyFile: vi.fn().mockResolvedValue({}) };
  service = new UploadService({ db, drive, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1), instanceId: 'instance', clock: () => now });
  store = new UploadStore(db);
});
afterEach(() => db.close());

describe('reconciliation', () => {
  it('cleans expired uninitiated reservations, but leaves fresh pending uploads', async () => {
    const first = db.createUpload({ share_id: shareId, idempotency_key: randomUUID(), uploader_name: 'Member', file_name: 'photo.png', file_size: 100, mime_type: 'image/png' });
    expect((await run()).inspected).toBe(0);
    stale();
    const result = await run();
    expect(result.expired).toBe(1);
    expect(db.getUpload(first.id)?.status).toBe('expired');
    expect(db.reservedBytes()).toBe(0);
    expect((await run()).inspected).toBe(0);
    expect(drive.verifyFile).not.toHaveBeenCalled();
  });
  it('recovers a lost final response past the application lease without deleting a completed file', async () => {
    const upload = await ready();
    stale();
    expect((await run()).completed).toBe(1);
    expect(db.getUpload(upload.id)).toMatchObject({ status: 'completed', reserved_bytes: 0, session_ciphertext: null });
    expect(drive.verifyFile).toHaveBeenCalledWith(expect.objectContaining({ uploadId: upload.id, folderId: 'folder' }));
    expect((await run()).completed).toBe(0);
  });
  it('cancel does not claim revocation; a completed file racing cancel is preserved', async () => {
    const upload = await ready();
    expect(service.cancel(upload.id)).toMatchObject({ state: 'cancel_requested', upstreamRevoked: false });
    expect(db.reservedBytes()).toBe(100);
    expect((await run()).completed).toBe(1);
    expect(db.getUpload(upload.id)?.status).toBe('completed');
  });
  it('releases cancellation before Drive allocation safely', async () => {
    const upload = db.createUpload({ share_id: shareId, idempotency_key: randomUUID(), uploader_name: 'Member', file_name: 'photo.png', file_size: 100, mime_type: 'image/png' });
    service.cancel(upload.id);
    expect((await run()).cancelled).toBe(1);
    expect(db.reservedBytes()).toBe(0);
  });
  it('releases expired local capacity even when Google is temporarily unavailable', async () => {
    const upload = await ready(); stale();
    drive.verifyFile = vi.fn().mockRejectedValue(new GoogleDriveError('DRIVE_UNAVAILABLE', true));
    expect((await run()).expired).toBe(1);
    expect(db.getUpload(upload.id)?.status).toBe('expired');
    expect(db.reservedBytes()).toBe(0);
  });
  it('terminates integrity mismatches without deleting unverified Drive files', async () => {
    const upload = await ready(); stale();
    drive.verifyFile = vi.fn().mockRejectedValue(new GoogleDriveError('UPLOAD_MISMATCH'));
    expect((await run()).failed).toBe(1);
    expect(db.getUpload(upload.id)).toMatchObject({ status: 'failed', last_error_code: 'UPLOAD_MISMATCH', reserved_bytes: 0, session_ciphertext: null });
  });
  it('uses a durable lease, skips competing jobs and recovers after lease expiry', async () => {
    await ready(); stale();
    const token = store.acquireLease(now, 1000)!;
    expect((await run()).acquired).toBe(false);
    now = new Date(now.getTime() + 1001);
    expect((await run()).completed).toBe(1);
    store.releaseLease(token);
    expect((await run()).acquired).toBe(true);
  });
  it('does not overwrite a concurrent cancellation with stale verification results', async () => {
    const upload = await ready(); stale();
    drive.verifyFile = vi.fn(async () => {
      service.cancel(upload.id);
      return {} as Awaited<ReturnType<UploadDrive['verifyFile']>>;
    });
    expect((await run()).deferred).toBe(1);
    expect(db.getUpload(upload.id)?.status).toBe('cancel_requested');
    expect(db.reservedBytes()).toBe(100);
    drive.verifyFile = vi.fn().mockResolvedValue({});
    expect((await run()).completed).toBe(1);
  });
  it('releases the job lease after exceptions and does not hold a DB transaction over network', async () => {
    await ready(); stale();
    drive.verifyFile = vi.fn(async () => {
      expect(db.connection.inTransaction).toBe(false);
      throw new Error('unknown upstream failure');
    });
    expect((await run()).expired).toBe(1);
    const token = store.acquireLease(now, 1000);
    expect(token).toBeDefined();
    store.releaseLease(token!);
  });
});

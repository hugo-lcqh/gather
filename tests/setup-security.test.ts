import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploaderDatabase, UPLOAD_CANCEL_TIMEOUT_MS } from '../server/db.js';
import { GoogleDriveAdapter, GoogleDriveError } from '../server/google.js';
import { reconcileUploads } from '../server/reconcile.js';
import { SessionCipher, UploadStore } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';
import type { UploadDrive } from '../server/uploads.js';

const folderId = 'mock-drive-folder-id-for-testing';
const body = { uploaderName: 'Mock member', name: 'mock.png', mimeType: 'image/png', sizeBytes: 100 };
let now: Date;
let db: UploaderDatabase;
let service: UploadService;
let drive: UploadDrive;
let shareId: string;
function advance(ms: number) { now = new Date(now.getTime() + ms); }
function run() { return reconcileUploads({ service, clock: () => now }); }
function initiate() { return service.initiate('mock-share', body, randomUUID()); }
function allocate(memberId?: string) {
  return db.createUpload({ share_id: shareId, member_id: memberId, idempotency_key: randomUUID(),
    uploader_name: body.uploaderName, file_name: body.name, file_size: body.sizeBytes, mime_type: body.mimeType },
  { maxActive: 1, maxActivePerMember: 1, availableBytes: 100 });
}
function expectReleased(id: string, status: string) {
  expect(db.getUpload(id)).toMatchObject({ status, reserved_bytes: 0,
    session_ciphertext: null, session_iv: null, session_tag: null, key_version: null });
  expect(db.reservedBytes()).toBe(0);
}
beforeEach(() => {
  now = new Date('2026-01-01T00:00:00.000Z');
  db = new UploaderDatabase(':memory:', () => now);
  shareId = db.createShare({ slug: 'mock-share', title: 'Mock share', folder_id: folderId }).id;
  drive = {
    checkFolderAccess: vi.fn(), generateFileId: vi.fn(async () => `mock-file-${randomUUID()}`),
    createResumableUploadSession: vi.fn(async (metadata) => ({ fileId: metadata.fileId,
      uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=mock-capability' })),
    verifyFile: vi.fn().mockRejectedValue(new GoogleDriveError('DRIVE_UNAVAILABLE', true, 503)),
  };
  service = new UploadService({ db, drive, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1),
    instanceId: 'mock-instance', clock: () => now, admission: { maxActive: 1, availableBytes: 100 } });
});
afterEach(() => db.close());

describe('setup security: bounded admission reservations', () => {
  it.each([false, true])('reclaims abandoned uploads at the exact lease deadline, Drive allocated: %s', async (initiated) => {
    const upload = initiated ? await initiate() : allocate();
    advance(24 * 60 * 60_000 - 1);
    expect(() => allocate()).toThrow('CAPACITY_EXCEEDED');
    advance(1);
    expect((await run()).expired).toBe(1);
    expectReleased(upload.id, 'expired');
    expect(allocate().reserved_bytes).toBe(100);
  });

  it('admission recovers global bytes/slots even while a reconciliation lease is held', async () => {
    const upload = await initiate();
    advance(24 * 60 * 60_000);
    const store = new UploadStore(db);
    const token = store.acquireLease(now, 120_000)!;
    expect((await run()).acquired).toBe(false);
    const next = allocate();
    expect(db.getUpload(upload.id)).toMatchObject({ status: 'expired', reserved_bytes: 0, session_ciphertext: null });
    expect(next.reserved_bytes).toBe(100);
    expect(drive.verifyFile).not.toHaveBeenCalled();
    store.releaseLease(token);
  });

  it('reclaims member slots as well as the global slot without a background worker', () => {
    db.connection.prepare('INSERT INTO members (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('mock-member', 'mock-member', 'Mock member', 'mock-not-a-real-password-hash', now.toISOString());
    const upload = allocate('mock-member');
    advance(24 * 60 * 60_000);
    expect(allocate('mock-member').reserved_bytes).toBe(100);
    expect(db.getUpload(upload.id)).toMatchObject({ status: 'expired', reserved_bytes: 0 });
  });

  it.each(['reconcile', 'admission'])('bounds cancelled sessions despite repeated transient errors via %s', async (path) => {
    const upload = await initiate();
    expect(service.cancel(upload.id)).toMatchObject({ upstreamRevoked: false });
    advance(UPLOAD_CANCEL_TIMEOUT_MS - 1);
    expect((await run()).deferred).toBe(1);
    expect(() => allocate()).toThrow('CAPACITY_EXCEEDED');
    // Duplicate cancellation must not extend the cancellation deadline.
    service.cancel(upload.id);
    advance(1);
    if (path === 'reconcile') {
      expect((await run()).cancelled).toBe(1);
      expectReleased(upload.id, 'cancelled');
      expect(allocate().reserved_bytes).toBe(100);
    } else {
      expect(allocate().reserved_bytes).toBe(100);
      expect(db.getUpload(upload.id)).toMatchObject({ status: 'cancelled', reserved_bytes: 0, session_ciphertext: null });
    }
  });

  it('defers an absent, still-live file but releases a cancelled 404 without claiming revocation', async () => {
    const upload = await initiate();
    drive.verifyFile = vi.fn().mockRejectedValue(new GoogleDriveError('DRIVE_UNAVAILABLE', false, 404));
    advance(16 * 60_000);
    expect((await run()).deferred).toBe(1);
    expect(db.reservedBytes()).toBe(100);
    service.cancel(upload.id);
    expect((await run()).cancelled).toBe(1);
    expectReleased(upload.id, 'cancelled');
  });

  it.each([
    new GoogleDriveError('DRIVE_UNAVAILABLE', false, 403),
    new GoogleDriveError('UPLOAD_MISMATCH'),
  ])('terminates permanent errors without deleting Drive files: $code', async (error) => {
    const upload = await initiate();
    advance(16 * 60_000);
    drive.verifyFile = vi.fn().mockRejectedValue(error);
    expect((await run()).failed).toBe(1);
    expectReleased(upload.id, 'failed');
  });

  it('defers DRIVE_AUTH_UNAVAILABLE until the deadline without deleting Drive files', async () => {
    const upload = await initiate();
    const deleteFile = vi.fn();
    Object.assign(drive, { deleteFile });
    drive.verifyFile = vi.fn().mockRejectedValue(new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE'));
    advance(24 * 60 * 60_000 - 1);
    expect(await run()).toMatchObject({ deferred: 1, failed: 0, expired: 0 });
    expect(db.getUpload(upload.id)).toMatchObject({ status: 'ready', reserved_bytes: 100 });
    expect(db.reservedBytes()).toBe(100);
    expect(() => allocate()).toThrow('CAPACITY_EXCEEDED');
    advance(2);
    expect(await run()).toMatchObject({ expired: 1, failed: 0 });
    expectReleased(upload.id, 'expired');
    expect(drive.verifyFile).toHaveBeenCalledTimes(2);
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it('bounds unknown failures too, while preserving recoverable completed files', async () => {
    const upload = await initiate();
    advance(16 * 60_000);
    drive.verifyFile = vi.fn().mockRejectedValue(new Error('untrusted upstream detail'));
    expect((await run()).deferred).toBe(1);
    advance(24 * 60 * 60_000);
    drive.verifyFile = vi.fn().mockResolvedValue({});
    expect((await run()).completed).toBe(1);
    expectReleased(upload.id, 'completed');
    const second = await initiate();
    advance(24 * 60 * 60_000);
    drive.verifyFile = vi.fn().mockRejectedValue(new Error('untrusted upstream detail'));
    expect((await run()).expired).toBe(1);
    expectReleased(second.id, 'expired');
  });

  it.each([
    [404, false, ''], [410, false, ''], [403, false, 'insufficientPermissions'],
    [403, true, 'rateLimitExceeded'], [429, true, ''], [503, true, ''],
  ] as const)('preserves safe HTTP classification for upstream %s', async (status, retryable, reason) => {
    const adapter = new GoogleDriveAdapter({ type: 'oauth', clientId: 'mock-client', clientSecret: 'mock-secret', refreshToken: 'mock-token' }, {
      fetch: vi.fn<typeof fetch>(async (url) => String(url).includes('oauth2.')
        ? Response.json({ access_token: 'mock-access', expires_in: 3600 })
        : Response.json({ error: { errors: [{ reason }], message: 'private upstream detail' } }, { status })),
    });
    await expect(adapter.generateFileId()).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', httpStatus: status,
      retryable, message: 'DRIVE_UNAVAILABLE' });
  });

  it('uses only unmistakable mock folder identifiers throughout the upload E2E suite', () => {
    const source = readFileSync(new URL('./e2e/upload.spec.ts', import.meta.url), 'utf8');
    const ids = [...source.matchAll(/folder_id:\s*'([^']+)'|getByLabel\('Google Drive Folder ID \/ URL'\)\.fill\('([^']+)'\)/gu)]
      .map((match) => match[1] ?? match[2]);
    expect(ids).toHaveLength(4);
    expect(ids.every((id) => id === folderId)).toBe(true);
  });
});

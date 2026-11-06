import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveError } from '../server/google.js';
import { reconcileUploads } from '../server/reconcile.js';
import { ShareAccountChangeService } from '../server/share-account-change.js';
import type { ShareAccountChangeDrive } from '../server/share-account-change.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';
import type { UploadDrive } from '../server/uploads.js';

let db: UploaderDatabase;
let service: ShareAccountChangeService;
let shareId: string;
let accountA: string;
let accountB: string;
let drive: ShareAccountChangeDrive;
let forAccount: ReturnType<typeof vi.fn<(id: string | null, operation: 'create') => ShareAccountChangeDrive>>;

function account(): string {
  const id = randomUUID();
  db.connection.prepare(`INSERT INTO google_accounts
    (id,email,display_name,permission_id,oauth_client_id,root_folder_id,root_folder_request_id,
      token_ciphertext,token_iv,token_tag,key_version,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,1,'active',?,?)`).run(id, 'test@example.com', 'Test', id, 'client', `root-${id}`, randomUUID(),
    'ciphertext', 'iv', 'tag', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  return id;
}
function destination(accountId: string | null, folderId = 'old-folder') {
  db.connection.prepare('UPDATE shares SET account_id = ?, folder_id = ? WHERE id = ?').run(accountId, folderId, shareId);
}
function change(accountId = accountB, expectedAccountId = 'env') {
  return service.change(shareId, { accountId, expectedAccountId });
}
beforeEach(() => {
  db = new UploaderDatabase(':memory:');
  shareId = db.createShare({ title: 'Photos', folder_id: 'old-folder' }).id;
  accountA = account(); accountB = account();
  drive = {
    generateFileId: vi.fn(async () => {
      expect(db.connection.inTransaction).toBe(false);
      return 'new-folder';
    }),
    createFolder: vi.fn(async (input) => {
      expect(db.connection.inTransaction).toBe(false);
      return { folderId: input.folderId };
    }),
  };
  forAccount = vi.fn(() => drive);
  service = new ShareAccountChangeService({ db, registry: { forAccount }, rootFolderId: 'env-root', instanceId: 'instance' });
});
afterEach(() => db.close());

describe('share account change CAS', () => {
  it('creates under the target root outside a transaction and changes only the destination', async () => {
    const before = db.getShare(shareId)!;
    const result = await change();
    expect(result).toEqual({ ...before, account_id: accountB, folder_id: 'new-folder' });
    expect(forAccount).toHaveBeenCalledExactlyOnceWith(accountB, 'create');
    expect(drive.generateFileId).toHaveBeenCalledOnce();
    expect(drive.createFolder).toHaveBeenCalledExactlyOnceWith({ folderId: 'new-folder', parentFolderId: `root-${accountB}`,
      name: 'Photos', requestId: 'new-folder', instanceId: 'instance' });
  });

  it('maps env to NULL and uses DRIVE_FOLDER_ID rather than the old or DB root', async () => {
    destination(accountA);
    await change('env', accountA);
    expect(forAccount).toHaveBeenCalledExactlyOnceWith(null, 'create');
    expect(drive.createFolder).toHaveBeenCalledWith(expect.objectContaining({ parentFolderId: 'env-root' }));
    expect(db.getShare(shareId)).toMatchObject({ account_id: null, folder_id: 'new-folder' });
  });

  it('rejects stale expectedAccountId before resolving an adapter, including stale no-ops', async () => {
    await expect(change(accountB, accountA)).rejects.toMatchObject({ status: 409, code: 'SHARE_ACCOUNT_CHANGED' });
    await expect(change('env', accountA)).rejects.toMatchObject({ status: 409, code: 'SHARE_ACCOUNT_CHANGED' });
    expect(forAccount).not.toHaveBeenCalled();
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expect(db.getShare(shareId)).toMatchObject({ account_id: null, folder_id: 'old-folder' });
  });

  it('returns the share for env or DB no-ops without consulting Google or account usability', async () => {
    expect(await change('env')).toEqual(db.getShare(shareId));
    destination(accountB);
    db.connection.prepare('UPDATE google_accounts SET disabled = 1 WHERE id = ?').run(accountB);
    expect(await change(accountB, accountB)).toEqual(db.getShare(shareId));
    expect(forAccount).not.toHaveBeenCalled();
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expect(drive.createFolder).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'needs_reauth', 'provisioning', 'deleted'])('rejects a %s target without Google calls', async (status) => {
    db.connection.prepare('UPDATE google_accounts SET status = ?, disabled = ? WHERE id = ?')
      .run(status === 'disabled' ? 'active' : status, Number(status === 'disabled'), accountB);
    await expect(change()).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(forAccount).not.toHaveBeenCalled();
    expect(drive.createFolder).not.toHaveBeenCalled();
  });

  it('rejects missing accounts, unusable roots, unavailable env and registry credentials', async () => {
    await expect(change(randomUUID())).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    db.connection.prepare('UPDATE google_accounts SET root_folder_id = ? WHERE id = ?').run('x'.repeat(201), accountB);
    await expect(change()).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    destination(accountA);
    const withoutEnv = new ShareAccountChangeService({ db, registry: { forAccount }, instanceId: 'instance' });
    await expect(withoutEnv.change(shareId, { accountId: 'env', expectedAccountId: accountA }))
      .rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    forAccount.mockImplementation(() => { throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE'); });
    await expect(change('env', accountA)).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(drive.generateFileId).not.toHaveBeenCalled();
  });

  it.each(['account', 'folder', 'deleted'])('returns 409 when the %s changes during folder creation', async (race) => {
    vi.mocked(drive.createFolder).mockImplementationOnce(async (input) => {
      expect(db.connection.inTransaction).toBe(false);
      if (race === 'account') destination(accountA, 'winner-folder');
      else if (race === 'folder') destination(null, 'winner-folder');
      else db.deleteShare(shareId);
      return { folderId: input.folderId };
    });
    await expect(change()).rejects.toMatchObject({ status: 409, code: 'SHARE_ACCOUNT_CHANGED' });
    expect(db.getShare(shareId)?.folder_id).toBe(race === 'deleted' ? undefined : 'winner-folder');
    expect(drive.createFolder).toHaveBeenCalledOnce();
  });

  it('allows only one overlapping switch from the same account and folder snapshot', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(drive.generateFileId).mockResolvedValueOnce('loser-folder').mockResolvedValueOnce('winner-folder');
    vi.mocked(drive.createFolder).mockImplementationOnce(async (input) => {
      await pending;
      return { folderId: input.folderId };
    });
    const first = change();
    await change(accountA);
    release();
    await expect(first).rejects.toMatchObject({ status: 409, code: 'SHARE_ACCOUNT_CHANGED' });
    expect(db.getShare(shareId)).toMatchObject({ account_id: accountA, folder_id: 'winner-folder' });
  });

  it('rejects a target disabled while Google is pending and preserves the old destination', async () => {
    vi.mocked(drive.createFolder).mockImplementationOnce(async (input) => {
      db.connection.prepare('UPDATE google_accounts SET disabled = 1 WHERE id = ?').run(accountB);
      return { folderId: input.folderId };
    });
    await expect(change()).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(db.getShare(shareId)).toMatchObject({ account_id: null, folder_id: 'old-folder' });
  });

  it('does not update the share on upstream failure or unexpected folder ID', async () => {
    vi.mocked(drive.createFolder).mockRejectedValueOnce(new GoogleDriveError('DRIVE_UNAVAILABLE'));
    await expect(change()).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
    vi.mocked(drive.createFolder).mockResolvedValueOnce({ folderId: 'wrong-folder' });
    await expect(change()).rejects.toMatchObject({ code: 'FOLDER_MISMATCH' });
    vi.mocked(drive.generateFileId).mockResolvedValueOnce('invalid/id');
    await expect(change()).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
    expect(db.getShare(shareId)).toMatchObject({ account_id: null, folder_id: 'old-folder' });
  });

  it('revalidates input and returns 404 for missing shares before any Drive allocation', async () => {
    await expect(service.change(randomUUID(), { accountId: accountB, expectedAccountId: 'env' }))
      .rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    for (const input of [{ accountId: accountB }, { accountId: 'invalid', expectedAccountId: 'env' },
      { accountId: accountB, expectedAccountId: null }, { accountId: accountB, expectedAccountId: 'env', requestId: randomUUID() }]) {
      // Deliberately cross the embedded-call trust boundary with untyped JSON.
      await expect(service.change(shareId, input as never)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
    expect(forAccount).not.toHaveBeenCalled();
  });

  it('keeps old uploads on their snapshots for verify/reconcile and sends new uploads to the new account', async () => {
    destination(accountA);
    const fakeUploadDrive = (): UploadDrive => ({ checkFolderAccess: vi.fn(),
      generateFileId: vi.fn(async () => `file-${randomUUID()}`),
      createResumableUploadSession: vi.fn(async (metadata) => ({ fileId: metadata.fileId,
        uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=test' })),
      verifyFile: vi.fn().mockResolvedValue({}) });
    const oldDrive = fakeUploadDrive();
    const newDrive = fakeUploadDrive();
    const uploads = new UploadService({ db, driveRegistry: { forAccount: (id) => id === accountA ? oldDrive : newDrive },
      cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1), instanceId: 'instance' });
    const body = { uploaderName: 'Sender', name: 'photo.png', sizeBytes: 100, mimeType: 'image/png' };
    const slug = db.getShare(shareId)!.slug;
    const old = await uploads.initiate(slug, body, randomUUID());
    const pending = await uploads.initiate(slug, body, randomUUID());
    await change(accountB, accountA);
    await uploads.complete(old.id);
    expect(oldDrive.verifyFile).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'old-folder' }));
    const next = await uploads.initiate(slug, body, randomUUID());
    expect(db.getUpload(old.id)).toMatchObject({ account_id: accountA, folder_id: 'old-folder' });
    expect(db.getUpload(pending.id)).toMatchObject({ account_id: accountA, folder_id: 'old-folder' });
    expect(db.getUpload(next.id)).toMatchObject({ account_id: accountB, folder_id: 'new-folder' });
    expect(newDrive.createResumableUploadSession).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'new-folder' }));
    const lease = db.getUpload(pending.id)!.lease_expires_at;
    await reconcileUploads({ service: uploads, clock: () => new Date(Date.parse(lease) + 1000) });
    expect(oldDrive.verifyFile).toHaveBeenCalledTimes(2);
    expect(oldDrive.verifyFile).toHaveBeenLastCalledWith(expect.objectContaining({ folderId: 'old-folder' }));
    expect(newDrive.verifyFile).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'new-folder' }));
  });
});

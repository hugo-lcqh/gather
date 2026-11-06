import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { GoogleAccountsStore } from '../server/google-accounts-store.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreateShareRequest } from '../shared/contracts.js';
import * as auth from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveAdapter, GoogleDriveError } from '../server/google.js';
import type { DriveFolderExpectation } from '../server/google.js';
import { SHARE_CREATION_LEASE_MS, ShareCreationStore, shareCreationRequestHash } from '../server/share-creation-store.js';
import { ShareCreationService } from '../server/share-creation.js';

const KEY = '12345678-1234-4234-8234-123456789abc';
const OTHER_KEY = '22345678-1234-4234-8234-123456789abc';
const INPUT = { title: 'Ngày hội 2026', folderMode: 'auto' as const };
let directory: string;
let db: UploaderDatabase;
let store: ShareCreationStore;
let now: number;
const clock = () => new Date(now);
const drive = {
  generateFileId: vi.fn<GoogleDriveAdapter['generateFileId']>(),
  createFolder: vi.fn<GoogleDriveAdapter['createFolder']>(),
  checkFolderAccess: vi.fn<GoogleDriveAdapter['checkFolderAccess']>(),
};
function service(rootFolderId = 'root') {
  return new ShareCreationService({ store, drive, rootFolderId, instanceId: 'installation' });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function expectReleased() {
  expect(store.get(KEY)).toMatchObject({ lease_token: null, lease_expires_at: null });
}
beforeEach(() => {
  now = Date.parse('2026-11-04T10:00:00.000Z');
  directory = mkdtempSync(join(tmpdir(), 'share-creation-'));
  db = new UploaderDatabase(join(directory, 'test.sqlite'), clock);
  store = new ShareCreationStore(db, clock);
  drive.generateFileId.mockReset().mockResolvedValue('child');
  drive.createFolder.mockReset().mockImplementation(async expected => ({ folderId: expected.folderId }));
  drive.checkFolderAccess.mockReset().mockResolvedValue({ folderId: 'manual', ownerPermissionId: 'owner', storageQuota: {} });
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('keyed share creation', () => {
  it('persists the fixed ID before provisioning and publishes only after verification', async () => {
    drive.createFolder.mockImplementation(async expected => {
      expect(store.get(KEY)).toMatchObject({ folder_id: 'child', state: 'pending', parent_folder_id: 'root' });
      expect(db.listShares()).toEqual([]);
      expect(expected).toEqual({ folderId: 'child', parentFolderId: 'root', name: INPUT.title,
        requestId: store.get(KEY)!.request_id, instanceId: 'installation' });
      return { folderId: 'child' };
    });
    const share = await service().create(INPUT, KEY.toUpperCase());
    expect(share).toMatchObject({ title: INPUT.title, folder_id: 'child' });
    expect(store.get(KEY)).toMatchObject({ state: 'completed', share_id: share.id, share_slug: share.slug });
    expectReleased();
    expect(drive.checkFolderAccess).not.toHaveBeenCalled(); // Parent/child verification belongs to createFolder.
    expect(await service().create(INPUT, KEY)).toEqual(share);
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
    expect(db.listShares()).toHaveLength(1);
  });

  it.each([undefined, 'manual'] as const)('checks a keyed manual destination without allocating a folder: %s', async folderMode => {
    const input = { title: ' Manual / title ', folderId: 'manual', ...(folderMode ? { folderMode } : {}) };
    const share = await service().create(input, KEY);
    expect(share).toMatchObject({ title: 'Manual / title', folder_id: 'manual' });
    expect(drive.checkFolderAccess).toHaveBeenCalledExactlyOnceWith('manual');
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expect(drive.createFolder).not.toHaveBeenCalled();
    expectReleased();
    expect(await service().create({ ...input, folderMode: 'manual' }, KEY)).toEqual(share);
    expect(drive.checkFolderAccess).toHaveBeenCalledTimes(1);
  });

  it('normalizes auto names and defaults while retaining canonical UTC dates', async () => {
    const share = await service().create({ ...INPUT, title: ' Ngày hội 2026 ', expiresAt: '2027-01-01T00:00:00.000Z' }, KEY);
    expect(share.title).toBe(INPUT.title);
    expect(await service().create({ ...INPUT, maxFileBytes: 10737418240, expiresAt: '2027-01-01T00:00:00.000Z' }, KEY)).toEqual(share);
  });

  it('creates independent destinations for identical titles with different keys', async () => {
    drive.generateFileId.mockResolvedValueOnce('first').mockResolvedValueOnce('second');
    const first = await service().create(INPUT, KEY);
    const second = await service().create(INPUT, OTHER_KEY);
    expect(first.folder_id).toBe('first');
    expect(second.folder_id).toBe('second');
    expect(second.id).not.toBe(first.id);
    expect(drive.createFolder.mock.calls[0][0].requestId).not.toBe(drive.createFolder.mock.calls[1][0].requestId);
  });

  it.each([
    { ...INPUT, title: 'Different' }, { ...INPUT, maxFileBytes: 100 },
    { ...INPUT, expiresAt: '2027-01-01T00:00:00.000Z' }, { ...INPUT, passcode: '1234' },
    { title: INPUT.title, folderId: 'manual', folderMode: 'manual' as const },
  ])('rejects changed normalized payloads on completed replay: %j', async changed => {
    await service().create(INPUT, KEY);
    await expect(service().create(changed, KEY)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
    expect(db.listShares()).toHaveLength(1);
  });

  it('rejects changed manual IDs and preserves the original destination', async () => {
    await service().create({ title: 'Manual', folderId: 'manual' }, KEY);
    await expect(service().create({ title: 'Manual', folderId: 'other' }, KEY)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(drive.checkFolderAccess).toHaveBeenCalledExactlyOnceWith('manual');
  });

  it('returns current edited metadata but compares against the original creation PIN snapshot', async () => {
    const verify = vi.spyOn(auth, 'verifyPin');
    const hash = vi.spyOn(auth, 'hashPin');
    const input = { ...INPUT, passcode: '1234' };
    const share = await service().create(input, KEY);
    const snapshot = store.get(KEY)!;
    expect(snapshot.passcode_hash).toMatch(/^scrypt\$16384\$8\$1\$/u);
    expect(snapshot.request_hash).toBe(shareCreationRequestHash({ ...INPUT, passcode: '9876' }));
    expect(Object.values(snapshot)).not.toContain('1234');
    db.updateShare(share.id, { title: 'Renamed', active: false, passcode_hash: await auth.hashPin('5678') });
    hash.mockClear();
    verify.mockClear();
    const replay = await service().create(input, KEY);
    expect(replay).toEqual(db.getShare(share.id));
    expect(replay).toMatchObject({ title: 'Renamed', active: false });
    expect(verify).toHaveBeenCalledExactlyOnceWith('1234', snapshot.passcode_hash);
    expect(hash).not.toHaveBeenCalled();
    await expect(service().create({ ...input, passcode: '5678' }, KEY)).rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
    await expect(service().create(INPUT, KEY)).rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
  });

  it('retains deleted-share tombstones and never recreates a link', async () => {
    const share = await service().create(INPUT, KEY);
    db.deleteShare(share.id);
    await expect(service().create(INPUT, KEY)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(store.get(KEY)?.state).toBe('completed');
    expect(db.listShares()).toEqual([]);
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ ...INPUT, title: '../bad' }, KEY], [{ ...INPUT, title: 'bad\u0000name' }, KEY],
    [{ ...INPUT, folderId: 'injected' }, KEY], [{ title: 'Missing destination' }, KEY],
    [{ ...INPUT, parentId: 'injected' }, KEY], [{ title: 'Manual', folderId: 'bad/url' }, KEY],
    [INPUT, 'bad-key'], [INPUT, [KEY, KEY]],
  ])('rejects invalid input before any reservation or allocation: %j', async (input, key) => {
    await expect(service().create(input as CreateShareRequest, key as string)).rejects.toThrow();
    expect(store.get(KEY)).toBeUndefined();
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expect(drive.createFolder).not.toHaveBeenCalled();
    expect(drive.checkFolderAccess).not.toHaveBeenCalled();
  });
});

describe('account snapshots and legacy replay', () => {
  function accounts() {
    return new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1));
  }
  function addAccount(root = 'db_root') {
    const manager = accounts();
    manager.saveClient({ clientId: 'client', clientSecret: 'test-secret' });
    const row = manager.upsertAccount({ email: `${root}@example.test`, displayName: root, permissionId: root,
      oauthClientId: 'client', refreshToken: 'test-refresh', rootFolderId: root });
    return manager.activateAccount(row.id, row.updated_at);
  }
  function registered(rootFolderId: string | null = 'root') {
    const forAccount = vi.fn((_id: string | null, _operation: 'create') => drive);
    return { creator: new ShareCreationService({ store, registry: { forAccount }, rootFolderId: rootFolderId ?? undefined, instanceId: 'installation' }), forAccount };
  }
  it('uses a canonical active default and persists account/root on both request and share', async () => {
    const account = addAccount();
    const { creator, forAccount } = registered();
    const share = await creator.create({ ...INPUT, accountId: account.id }, KEY);
    expect(share.account_id).toBe(account.id);
    expect(store.get(KEY)).toMatchObject({ account_id: account.id, parent_folder_id: 'db_root' });
    expect(forAccount).toHaveBeenCalledExactlyOnceWith(account.id, 'create');
    expect(drive.createFolder).toHaveBeenCalledWith(expect.objectContaining({ parentFolderId: 'db_root' }));
    expect((await creator.create(INPUT, OTHER_KEY)).account_id).toBe(account.id);
  });
  it('recovers with the winning account/root after default and root changes, and conflicts on another explicit account', async () => {
    const a = addAccount('root_a');
    const { creator, forAccount } = registered(null);
    drive.createFolder.mockRejectedValueOnce(new GoogleDriveError('DRIVE_UNAVAILABLE', true));
    await expect(creator.create(INPUT, KEY)).rejects.toThrow('DRIVE_UNAVAILABLE');
    const b = addAccount('root_b');
    accounts().setDefault(b.id);
    db.connection.prepare('UPDATE google_accounts SET root_folder_id = ? WHERE id = ?').run('changed_root', a.id);
    const hash = store.get(KEY)!.request_hash;
    await expect(creator.create({ ...INPUT, accountId: b.id }, KEY)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await creator.create(INPUT, KEY)).account_id).toBe(a.id);
    expect(forAccount.mock.calls).toEqual([[a.id, 'create'], [a.id, 'create']]);
    expect(drive.createFolder.mock.calls[1][0].parentFolderId).toBe('root_a');
    expect(store.get(KEY)!.request_hash).toBe(hash);
  });
  it('uses the winning reservation when the default changes during concurrent PIN hashing', async () => {
    const a = addAccount('root_a');
    const { creator } = registered();
    const entered = deferred<void>();
    const proceed = deferred<string>();
    const pin = await auth.hashPin('1234');
    vi.spyOn(auth, 'hashPin').mockImplementationOnce(() => { entered.resolve(); return proceed.promise; });
    const first = creator.create({ ...INPUT, passcode: '1234' }, KEY);
    await entered.promise;
    store.reserve({ idempotency_key: KEY, title: INPUT.title, folder_mode: 'auto', passcode_hash: pin });
    const b = addAccount('root_b');
    accounts().setDefault(b.id);
    proceed.resolve(pin);
    expect((await first).account_id).toBe(a.id);
    expect(drive.createFolder).toHaveBeenCalledWith(expect.objectContaining({ parentFolderId: 'root_a' }));
  });
  it('returns the current share after a transfer but compares explicit account to the creation snapshot', async () => {
    const a = addAccount('root_a');
    const b = addAccount('root_b');
    const { creator, forAccount } = registered();
    const share = await creator.create({ ...INPUT, accountId: a.id }, KEY);
    db.connection.prepare('UPDATE shares SET account_id = ?, folder_id = ? WHERE id = ?').run(b.id, 'transferred', share.id);
    expect(await creator.create(INPUT, KEY)).toMatchObject({ account_id: b.id, folder_id: 'transferred' });
    expect(await creator.create({ ...INPUT, accountId: a.id }, KEY)).toMatchObject({ account_id: b.id });
    await expect(creator.create({ ...INPUT, accountId: b.id }, KEY)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(forAccount).toHaveBeenCalledTimes(1);
  });
  it('ignores an inactive default for env fallback, without falling back for an explicit account', async () => {
    const account = addAccount();
    accounts().updateAccount(account.id, { disabled: true });
    const { creator } = registered();
    expect((await creator.create(INPUT, KEY)).account_id).toBeNull();
    await expect(creator.create({ ...INPUT, accountId: account.id }, OTHER_KEY)).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.get(OTHER_KEY)).toBeUndefined();
  });
  it('uses env fallback, supports explicit env despite a DB default, and fails closed without either', async () => {
    const { creator } = registered();
    expect((await creator.create(INPUT, KEY)).account_id).toBeNull();
    addAccount();
    expect((await creator.create({ ...INPUT, accountId: 'env' }, OTHER_KEY)).account_id).toBeNull();
    db.connection.prepare('UPDATE google_accounts SET is_default = 0').run();
    await expect(registered(null).creator.create(INPUT, '32345678-1234-4234-8234-123456789abc')).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
  });
  it.each(['disabled', 'needs_reauth', 'provisioning', 'deleted'] as const)('never allocates for an explicit %s account', async status => {
    const account = addAccount();
    db.connection.prepare('UPDATE google_accounts SET status = ?, disabled = ?, is_default = 0 WHERE id = ?')
      .run(status === 'disabled' ? 'active' : status, Number(status === 'disabled'), account.id);
    await expect(registered().creator.create({ ...INPUT, accountId: account.id }, KEY)).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.get(KEY)).toBeUndefined();
    expect(drive.generateFileId).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'deleted', 'client-changed'])('does not publish when %s happens while a fake registry folder call is pending', async reason => {
    const account = addAccount();
    const { creator } = registered();
    const pending = deferred<{ folderId: string }>();
    drive.createFolder.mockReturnValueOnce(pending.promise);
    const creating = creator.create({ ...INPUT, accountId: account.id }, KEY);
    const rejected = expect(creating).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    await vi.waitFor(() => expect(drive.createFolder).toHaveBeenCalledTimes(1));
    const snapshot = store.get(KEY)!;
    if (reason === 'disabled') accounts().updateAccount(account.id, { disabled: true });
    else if (reason === 'client-changed') db.connection.prepare("UPDATE google_oauth_client SET client_id='changed'").run();
    // Simulate deletion by a stale writer bypassing the new pending-request deletion guard.
    else db.connection.prepare("UPDATE google_accounts SET status='deleted',is_default=0,token_ciphertext=NULL,token_iv=NULL,token_tag=NULL,key_version=NULL WHERE id=?").run(account.id);
    pending.resolve({ folderId: 'child' });
    await rejected;
    expect(db.listShares()).toEqual([]);
    expect(store.get(KEY)).toMatchObject({ ...snapshot, state: 'pending', lease_token: null, lease_expires_at: null });
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
  });
  it('rejects manual folders for DB accounts but permits explicit env manual folders', async () => {
    const account = addAccount();
    const { creator } = registered();
    await expect(creator.create({ title: 'Manual', folderId: 'manual', accountId: account.id }, KEY)).rejects.toMatchObject({ code: 'INVALID_REQUEST', field: 'folderMode' });
    expect(store.get(KEY)).toBeUndefined();
    expect((await creator.create({ title: 'Manual', folderId: 'manual', accountId: 'env' }, KEY)).account_id).toBeNull();
  });
  it.each([false, true])('replays a v3 env hash without resolving the changed default (completed=%s)', async completed => {
    const snapshot = store.reserve({ idempotency_key: KEY, folder_mode: 'auto', title: INPUT.title, parent_folder_id: 'old_root' });
    if (completed) {
      const claim = store.claim(KEY)!;
      store.saveFolderId(KEY, claim.lease_token!, 'legacy_child');
      store.complete(KEY, claim.lease_token!);
    }
    const legacyHash = createHash('sha256').update(JSON.stringify([1, 'auto', INPUT.title, null, 10737418240, null, false])).digest('hex');
    db.connection.prepare('UPDATE share_creation_requests SET request_hash = ? WHERE idempotency_key = ?').run(legacyHash, KEY);
    const account = addAccount();
    const { creator, forAccount } = registered(null);
    await expect(creator.create({ ...INPUT, accountId: account.id }, KEY)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await creator.create(INPUT, KEY)).id).toBe(snapshot.share_id);
    expect(store.get(KEY)!.request_hash).toBe(legacyHash);
    expect(forAccount.mock.calls).toEqual(completed ? [] : [[null, 'create']]);
    if (!completed) expect(drive.createFolder).toHaveBeenCalledWith(expect.objectContaining({ parentFolderId: 'old_root' }));
  });
});

describe('leases and forward recovery', () => {
  it('rejects concurrent same-key work and releases its lease on completion', async () => {
    const pending = deferred<{ folderId: string }>();
    drive.createFolder.mockReturnValue(pending.promise);
    const first = service().create(INPUT, KEY);
    await vi.waitFor(() => expect(drive.createFolder).toHaveBeenCalledTimes(1));
    await expect(service().create(INPUT, KEY)).rejects.toMatchObject({ status: 409, code: 'CONFLICT', retryable: true, retryAfterMs: 2000 });
    pending.resolve({ folderId: 'child' });
    const share = await first;
    expectReleased();
    expect(await service().create(INPUT, KEY)).toEqual(share);
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
  });

  it('does not let a different PIN claim an active or pending request', async () => {
    const pinHash = await auth.hashPin('1234');
    store.reserve({ idempotency_key: KEY, title: INPUT.title, folder_mode: 'auto', parent_folder_id: 'root', passcode_hash: pinHash });
    const claim = vi.spyOn(store, 'claim');
    await expect(service().create({ ...INPUT, passcode: '5678' }, KEY)).rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(claim).not.toHaveBeenCalled();
    expectReleased();
    await service().create({ ...INPUT, passcode: '1234' }, KEY);
    expect(store.get(KEY)?.passcode_hash).toBe(pinHash);
  });

  it('checks PIN against the winning reservation after concurrent salted hashing', async () => {
    const entered = deferred<void>();
    const proceed = deferred<string>();
    const winningHash = await auth.hashPin('5678');
    vi.spyOn(auth, 'hashPin').mockImplementationOnce(() => { entered.resolve(); return proceed.promise; });
    const first = service().create({ ...INPUT, passcode: '1234' }, KEY);
    await entered.promise;
    store.reserve({ idempotency_key: KEY, title: INPUT.title, folder_mode: 'auto', parent_folder_id: 'root', passcode_hash: winningHash });
    proceed.resolve(await auth.hashPassword('1234'));
    await expect(first).rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expectReleased();
  });

  it('resumes a crash after ID persistence across database reopen using the saved root', async () => {
    store.reserve({ idempotency_key: KEY, title: INPUT.title, folder_mode: 'auto', parent_folder_id: 'old_root' });
    const attempt = store.claim(KEY)!;
    store.saveFolderId(KEY, attempt.lease_token!, 'persisted_child');
    db.close();
    db = new UploaderDatabase(join(directory, 'test.sqlite'), clock);
    store = new ShareCreationStore(db, clock);
    await expect(service('new_root').create(INPUT, KEY)).rejects.toMatchObject({ retryable: true });
    now += SHARE_CREATION_LEASE_MS;
    const share = await service('new_root').create(INPUT, KEY);
    expect(share.folder_id).toBe('persisted_child');
    expect(drive.createFolder).toHaveBeenCalledWith(expect.objectContaining({ folderId: 'persisted_child', parentFolderId: 'old_root' }));
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expectReleased();
  });

  it.each(['generation', 'save', 'provision', 'commit'] as const)('releases the lease after a %s failure and safely retries', async phase => {
    if (phase === 'generation') drive.generateFileId.mockRejectedValueOnce(new GoogleDriveError('DRIVE_UNAVAILABLE', true));
    if (phase === 'save') vi.spyOn(store, 'saveFolderId').mockImplementationOnce(() => { throw new Error('simulated save failure'); });
    if (phase === 'provision') drive.createFolder.mockRejectedValueOnce(new GoogleDriveError('DRIVE_UNAVAILABLE', true));
    if (phase === 'commit') {
      db.connection.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE OF state ON share_creation_requests
        WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END`);
    }
    await expect(service().create(INPUT, KEY)).rejects.toThrow();
    expectReleased();
    expect(db.listShares()).toEqual([]);
    if (phase === 'generation' || phase === 'save') {
      expect(store.get(KEY)?.folder_id).toBeNull();
      expect(drive.createFolder).not.toHaveBeenCalled();
    } else {
      expect(store.get(KEY)?.folder_id).toBe('child');
    }
    if (phase === 'commit') db.connection.exec('DROP TRIGGER fail_completion');
    expect((await service().create(INPUT, KEY)).folder_id).toBe('child');
    expect(drive.generateFileId).toHaveBeenCalledTimes(phase === 'generation' || phase === 'save' ? 2 : 1);
    expect(db.listShares()).toHaveLength(1);
    expectReleased();
  });

  it('does not POST an allocated ID if the save CAS loses its lease', async () => {
    drive.generateFileId.mockImplementationOnce(async () => { now += SHARE_CREATION_LEASE_MS; return 'unused'; });
    await expect(service().create(INPUT, KEY)).rejects.toMatchObject({ code: 'CONFLICT', retryable: true });
    expect(store.get(KEY)?.folder_id).toBeNull();
    expect(drive.createFolder).not.toHaveBeenCalled();
    expectReleased();
  });

  it('fences stale completion and release when a slow call outlives its lease', async () => {
    const oldCall = deferred<{ folderId: string }>();
    drive.createFolder.mockReturnValueOnce(oldCall.promise);
    const oldAttempt = service().create(INPUT, KEY);
    await vi.waitFor(() => expect(drive.createFolder).toHaveBeenCalledTimes(1));
    const oldToken = store.get(KEY)!.lease_token;
    now += SHARE_CREATION_LEASE_MS;
    const newCall = deferred<{ folderId: string }>();
    drive.createFolder.mockReturnValueOnce(newCall.promise);
    const newAttempt = service('changed_root').create(INPUT, KEY);
    await vi.waitFor(() => expect(drive.createFolder).toHaveBeenCalledTimes(2));
    const newToken = store.get(KEY)!.lease_token;
    expect(newToken).not.toBe(oldToken);
    oldCall.resolve({ folderId: 'child' });
    await expect(oldAttempt).rejects.toMatchObject({ code: 'CONFLICT', retryable: true });
    expect(store.get(KEY)?.lease_token).toBe(newToken);
    expect(db.listShares()).toEqual([]);
    newCall.resolve({ folderId: 'child' });
    await newAttempt;
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
    expect(drive.createFolder.mock.calls[0]).toEqual(drive.createFolder.mock.calls[1]);
    expect(db.listShares()).toHaveLength(1);
    expectReleased();
  });

  it.each(['DRIVE_AUTH_UNAVAILABLE', 'DRIVE_QUOTA_EXCEEDED', 'INVALID_FOLDER', 'FOLDER_MISMATCH'] as const)(
    'preserves safe Drive errors and never publishes on %s', async code => {
      const error = new GoogleDriveError(code);
      drive.createFolder.mockRejectedValueOnce(error);
      await expect(service().create(INPUT, KEY)).rejects.toBe(error);
      expect(store.get(KEY)).toMatchObject({ state: 'pending', folder_id: 'child' });
      expect(db.listShares()).toEqual([]);
      expectReleased();
    },
  );

  it('rechecks manual access after failure and never falls back to the configured root', async () => {
    drive.checkFolderAccess.mockRejectedValueOnce(new GoogleDriveError('DRIVE_UNAVAILABLE', true));
    const input = { title: 'Manual', folderId: 'manual' };
    await expect(service().create(input, KEY)).rejects.toThrow('DRIVE_UNAVAILABLE');
    expectReleased();
    await service('other_root').create(input, KEY);
    expect(drive.checkFolderAccess.mock.calls).toEqual([['manual'], ['manual']]);
    expect(drive.createFolder).not.toHaveBeenCalled();
  });

  it('rejects an adapter response for a different folder', async () => {
    drive.createFolder.mockResolvedValueOnce({ folderId: 'unrelated' });
    await expect(service().create(INPUT, KEY)).rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(db.listShares()).toEqual([]);
    expectReleased();
  });
});

describe('exact-ID recovery through the real Drive adapter', () => {
  it('verifies an existing folder after a lost POST response without another POST or ID allocation', async () => {
    let existing = false;
    let posts = 0;
    let allocations = 0;
    let childGets = 0;
    let expectation: DriveFolderExpectation;
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/token') return Response.json({ access_token: 'test-token', expires_in: 3600 });
      if (parsed.pathname.endsWith('/about')) return Response.json({ user: { permissionId: 'owner' }, storageQuota: {} });
      if (parsed.pathname.endsWith('/generateIds')) { allocations++; return Response.json({ ids: ['fixed_child'] }); }
      const access = { mimeType: 'application/vnd.google-apps.folder', trashed: false,
        owners: [{ permissionId: 'owner' }], capabilities: { canAddChildren: true } };
      if (parsed.pathname.endsWith('/files/root')) return Response.json({ ...access, id: 'root' });
      if (parsed.pathname.endsWith('/files/fixed_child')) {
        childGets++;
        if (!existing) return Response.json({}, { status: 404 });
        return Response.json({ ...access, id: 'fixed_child', name: expectation.name, parents: ['root'],
          appProperties: { uploaderShareRequestId: expectation.requestId, uploaderInstanceId: expectation.instanceId } });
      }
      if (parsed.pathname.endsWith('/files') && init?.method === 'POST') {
        posts++;
        const body = JSON.parse(init.body as string);
        expect(store.get(KEY)?.folder_id).toBe(body.id);
        existing = true;
        throw new Error('response lost after Google created the folder');
      }
      throw new Error('Unexpected test endpoint');
    });
    const adapter = new GoogleDriveAdapter({ type: 'oauth', clientId: 'test-client', clientSecret: 'test-secret', refreshToken: 'test-refresh' }, { fetch: fetcher });
    const createFolder = adapter.createFolder.bind(adapter);
    vi.spyOn(adapter, 'createFolder').mockImplementation(expected => { expectation = expected; return createFolder(expected); });
    const creator = new ShareCreationService({ store, drive: adapter, rootFolderId: 'root', instanceId: 'installation' });
    await expect(creator.create(INPUT, KEY)).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', retryable: true });
    expect(db.listShares()).toEqual([]);
    expectReleased();
    const share = await creator.create(INPUT, KEY);
    expect(share.folder_id).toBe('fixed_child');
    expect(posts).toBe(1);
    expect(allocations).toBe(1);
    expect(childGets).toBe(2);
    expect(db.listShares()).toHaveLength(1);
    expectReleased();
  });
});

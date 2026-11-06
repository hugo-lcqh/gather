import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UploaderDatabase } from '../server/db.js';
import { GoogleAccountsStore } from '../server/google-accounts-store.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { GoogleAccountProvisioningService } from '../server/google-account-provisioning.js';
import type { GoogleProvisioningDrive } from '../server/google-account-provisioning.js';
import type { DriveAppRootExpectation } from '../server/google.js';

const databases: UploaderDatabase[] = [];
const directories: string[] = [];
const client = { clientId: 'web-client', clientSecret: 'private-secret' };
const cipher = () => new SecretCipher(new Map([[1, Buffer.alloc(32, 2)]]), 1);
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function setup(path?: string) {
  const db = new UploaderDatabase(path); databases.push(db);
  const store = new GoogleAccountsStore(db, cipher());
  store.saveClient(client);
  return { db, store };
}
function fakeDrive(permission = 'permission') {
  return {
    getAboutUser: vi.fn(async () => ({ user: { permissionId: permission, emailAddress: 'person@example.test', displayName: 'Person' },
      storageQuota: { limit: null, usage: '0' } })),
    generateFileId: vi.fn(async () => `root_${permission}`),
    createAppRootFolder: vi.fn(async (expected: DriveAppRootExpectation) => ({ folderId: expected.folderId })),
  };
}
function service(store: GoogleAccountsStore, drive: GoogleProvisioningDrive) {
  return new GoogleAccountProvisioningService(store, { instanceId: 'instance', createDrive: () => drive });
}
function seed(store: GoogleAccountsStore, permission: string) {
  return store.upsertAccount({ email: 'person@example.test', displayName: 'Person', permissionId: permission,
    oauthClientId: client.clientId, refreshToken: 'old-token', rootFolderId: `root_${permission}` });
}

describe('GoogleAccountProvisioningService', () => {
  it('persists ID/markers before POST, commits activation/default after network, and never revokes', async () => {
    const { store, db } = setup();
    const drive = fakeDrive();
    drive.createAppRootFolder.mockImplementationOnce(async (expected) => {
      expect(db.connection.inTransaction).toBe(false);
      const [row] = store.listAccounts();
      expect(row).toMatchObject({ status: 'provisioning', rootFolderId: expected.folderId });
      expect(store.getAccount(row!.id)!.root_folder_request_id).toBe(expected.requestId);
      expect(expected.instanceId).toBe('instance');
      return { folderId: expected.folderId };
    });
    const createDrive = vi.fn(() => drive);
    const provision = new GoogleAccountProvisioningService(store, { instanceId: 'instance', createDrive });
    const account = await provision.connect(client, 'new-token');
    expect(account).toMatchObject({ status: 'active', is_default: true, root_folder_id: 'root_permission' });
    expect(createDrive).toHaveBeenCalledWith({ type: 'oauth', ...client, refreshToken: 'new-token' });
    expect(store.getAccountCredentials(account.id).refreshToken).toBe('new-token');
    expect(drive.createAppRootFolder).toHaveBeenCalledTimes(1);
  });

  it.each(['active', 'needs_reauth', 'disabled'] as const)('reconnects %s with the same root and grant identity, without root calls/revoke', async (status) => {
    const { store } = setup();
    let old = seed(store, 'permission');
    old = store.activateAccount(old.id, old.updated_at);
    if (status === 'disabled') old = store.updateAccount(old.id, { disabled: true });
    if (status === 'needs_reauth') store.markNeedsReauth(old.id, old.updated_at);
    const drive = fakeDrive();
    const account = await service(store, drive).connect(client, 'replacement-token');
    expect(account).toMatchObject({ id: old.id, root_folder_id: old.root_folder_id,
      root_folder_request_id: old.root_folder_request_id, status: 'active', disabled: status === 'disabled' });
    expect(store.accountCount()).toBe(1);
    expect(store.getAccountCredentials(account.id).refreshToken).toBe('replacement-token');
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expect(drive.createAppRootFolder).not.toHaveBeenCalled();
  });

  it('recovers after a root POST crash from a fresh DB connection using the saved exact ID', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'google-root-')); directories.push(directory);
    const path = join(directory, 'state.sqlite');
    const first = setup(path);
    const drive = fakeDrive();
    const roots = new Map<string, DriveAppRootExpectation>();
    let fail = true;
    drive.createAppRootFolder.mockImplementation(async (expected) => {
      const existing = roots.get(expected.folderId);
      if (existing) expect(expected).toEqual(existing);
      else roots.set(expected.folderId, expected);
      if (fail) throw new Error('private-upstream-token');
      return { folderId: expected.folderId };
    });
    await expect(service(first.store, drive).connect(client, 'first-token')).rejects.toThrow('DRIVE_UNAVAILABLE');
    const before = first.store.getAccount(first.store.listAccounts()[0]!.id)!;
    expect(before.status).toBe('provisioning');
    first.db.close(); databases.splice(databases.indexOf(first.db), 1);
    fail = false;
    const second = setup(path);
    const recovered = await service(second.store, drive).connect(client, 'retry-token');
    expect(recovered).toMatchObject({ id: before.id, root_folder_id: before.root_folder_id, status: 'active' });
    expect(roots.size).toBe(1);
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
  });

  it('keeps disabled intent across client replacement and reconnect without a second enable/disable write', async () => {
    const { store } = setup();
    const old = await service(store, fakeDrive()).connect(client, 'old-token');
    store.updateAccount(old.id, { disabled: true });
    const replacement = { clientId: 'replacement-client', clientSecret: 'replacement-secret' };
    store.saveClient(replacement);
    const patch = vi.spyOn(store, 'updateAccount').mockImplementation(() => { throw new Error('must not restore disabled after commit'); });
    const account = await service(store, fakeDrive()).connect(replacement, 'new-token');
    expect(account).toMatchObject({ status: 'active', disabled: true, oauth_client_id: replacement.clientId });
    expect(patch).not.toHaveBeenCalled();
    expect(store.listAccounts()[0]?.status).toBe('disabled');
  });

  it('recovers provisioning after client replacement only after exact-ID root verification', async () => {
    const { store } = setup();
    const drive = fakeDrive();
    drive.createAppRootFolder.mockRejectedValueOnce(new Error('root POST failed'));
    await expect(service(store, drive).connect(client, 'old-token')).rejects.toThrow('DRIVE_UNAVAILABLE');
    const saved = store.getAccount(store.listAccounts()[0]!.id)!;
    store.updateAccount(saved.id, { disabled: true });
    const replacement = { clientId: 'replacement-client', clientSecret: 'replacement-secret' };
    store.saveClient(replacement);
    expect(store.getAccount(saved.id)?.status).toBe('provisioning');
    drive.createAppRootFolder.mockImplementationOnce(async (expected) => {
      expect(expected).toEqual({ folderId: saved.root_folder_id, requestId: saved.root_folder_request_id, instanceId: 'instance' });
      expect(store.getAccount(saved.id)).toMatchObject({ status: 'provisioning', disabled: true });
      return { folderId: expected.folderId };
    });
    const recovered = await service(store, drive).connect(replacement, 'new-token');
    expect(recovered).toMatchObject({ status: 'active', disabled: true, is_default: false });
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
    expect(drive.createAppRootFolder).toHaveBeenCalledTimes(2);
  });

  it('revives a deleted account without changing its saved root or historical ID', async () => {
    const { store } = setup();
    const old = seed(store, 'permission');
    store.deleteAccount(old.id);
    const drive = fakeDrive();
    const restored = await service(store, drive).connect(client, 'fresh-token');
    expect(restored).toMatchObject({ id: old.id, root_folder_id: old.root_folder_id, root_folder_request_id: old.root_folder_request_id, status: 'active' });
    expect(drive.createAppRootFolder).toHaveBeenCalledWith({ folderId: old.root_folder_id, requestId: old.root_folder_request_id, instanceId: 'instance' });
  });

  it.each(['reconnect', 'delete', 'client'] as const)('fences a stale root completion after %s', async (change) => {
    const { store } = setup();
    const drive = fakeDrive();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    drive.createAppRootFolder.mockImplementationOnce(async (expected) => {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
      return { folderId: expected.folderId };
    });
    const pending = service(store, drive).connect(client, 'old-token');
    await started;
    const old = store.getAccount(store.listAccounts()[0]!.id)!;
    if (change === 'reconnect') await service(store, fakeDrive()).connect(client, 'new-token');
    if (change === 'delete') store.deleteAccount(old.id);
    if (change === 'client') store.saveClient({ clientId: 'other-client', clientSecret: 'other-secret' });
    const winner = store.getAccount(old.id)!;
    release();
    await expect(pending).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.getAccount(old.id)).toEqual(winner);
  });

  it('checks the account limit at commit when concurrent callbacks fill the last slot', async () => {
    const { store } = setup();
    for (let i = 0; i < 9; i++) seed(store, `seed${i}`);
    const drives = [fakeDrive('a'), fakeDrive('b')];
    const results = await Promise.allSettled(drives.map((drive) => service(store, drive).connect(client, 'token')));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'ACCOUNT_LIMIT_REACHED', message: 'ACCOUNT_LIMIT_REACHED' });
    expect(store.accountCount()).toBe(10);
    expect(drives.reduce((sum, drive) => sum + drive.createAppRootFolder.mock.calls.length, 0)).toBe(1);
    // Existing identities are still upsertable at capacity.
    expect((await service(store, fakeDrive('a')).connect(client, 'updated-token')).status).toBe('active');
  });

  it('converges concurrent reconnects on one permission/root and fences the losing revision', async () => {
    const { store } = setup();
    const a = fakeDrive(), b = fakeDrive();
    const results = await Promise.allSettled([service(store, a).connect(client, 'a-token'), service(store, b).connect(client, 'b-token')]);
    expect(store.accountCount()).toBe(1);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(a.createAppRootFolder.mock.calls[0]![0]).toEqual(b.createAppRootFolder.mock.calls[0]![0]);
    expect(store.listAccounts()[0]!.status).toBe('active');
  });

  it('does not commit credentials when the configured client changes during a Google call', async () => {
    const { store } = setup();
    const drive = fakeDrive();
    drive.generateFileId.mockImplementationOnce(async () => {
      store.saveClient({ clientId: 'changed-client', clientSecret: 'changed-secret' });
      return 'unused_root';
    });
    await expect(service(store, drive).connect(client, 'token')).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.accountCount()).toBe(0);
    expect(drive.createAppRootFolder).not.toHaveBeenCalled();
  });
});

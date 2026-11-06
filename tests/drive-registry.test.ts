import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertAccountOperation, DbDriveRegistry, EnvDriveRegistry } from '../server/drive-registry.js';
import { UploaderDatabase } from '../server/db.js';
import { GoogleAccountsStore } from '../server/google-accounts-store.js';
import { SecretCipher } from '../server/secret-cipher.js';
import type { DriveRegistry, RegistryDriveAdapter } from '../server/drive-registry.js';
import { GoogleDriveError } from '../server/google.js';

const oauthEnv: NodeJS.ProcessEnv = {
  GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REFRESH_TOKEN: 'refresh',
};

function fakeDrive(): RegistryDriveAdapter {
  return {
    checkFolderAccess: vi.fn<RegistryDriveAdapter['checkFolderAccess']>(),
    generateFileId: vi.fn<RegistryDriveAdapter['generateFileId']>().mockResolvedValue('allocated'),
    createFolder: vi.fn<RegistryDriveAdapter['createFolder']>(),
    createAppRootFolder: vi.fn<RegistryDriveAdapter['createAppRootFolder']>(),
    getAboutUser: vi.fn<RegistryDriveAdapter['getAboutUser']>(),
    createResumableUploadSession: vi.fn<RegistryDriveAdapter['createResumableUploadSession']>(),
    verifyFile: vi.fn<RegistryDriveAdapter['verifyFile']>(),
  };
}

function fakeGoogle() {
  return vi.fn<typeof fetch>(async (url) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'access', expires_in: 3600 });
    }
    if (String(url).startsWith('https://www.googleapis.com/drive/v3/files/generateIds?')) {
      return Response.json({ ids: ['allocated'] });
    }
    throw new Error('Unexpected URL');
  });
}

const databases: UploaderDatabase[] = [];
const directories: string[] = [];
const cipher = () => new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1);
function database(path?: string) {
  const db = new UploaderDatabase(path);
  databases.push(db);
  return db;
}
function setup() {
  const db = database();
  const store = new GoogleAccountsStore(db, cipher());
  store.saveClient({ clientId: 'web-client', clientSecret: 'private-client-secret' });
  return { db, store };
}
function account(store: GoogleAccountsStore, permissionId: string = randomUUID(), refreshToken = 'private-refresh-token', activate = true) {
  const row = store.upsertAccount({ email: 'person@example.test', displayName: 'Person', permissionId,
    oauthClientId: 'web-client', refreshToken, rootFolderId: 'root' });
  return activate ? store.activateAccount(row.id, row.updated_at) : row;
}
const metadata = { folderId: 'folder', fileId: 'file', name: 'hello.txt', mimeType: 'text/plain',
  sizeBytes: 5, uploadId: 'upload', instanceId: 'instance' };
function accountGoogle() {
  return vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === 'https://oauth2.googleapis.com/token') {
      const token = (init!.body as URLSearchParams).get('refresh_token');
      return Response.json({ access_token: `access-${token}`, expires_in: 3600 });
    }
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/generateIds')) return Response.json({ ids: ['allocated'] });
    if (path.endsWith('/about')) return Response.json({ user: { permissionId: 'owner', emailAddress: 'p@example.test', displayName: 'P' }, storageQuota: {} });
    if (path.endsWith('/files/folder')) return Response.json({ id: 'folder', mimeType: 'application/vnd.google-apps.folder',
      trashed: false, capabilities: { canAddChildren: true }, owners: [{ permissionId: 'owner' }] });
    if (path.endsWith('/files/file')) return Response.json({ id: 'file', name: metadata.name, mimeType: metadata.mimeType,
      size: '5', parents: ['folder'], owners: [{ permissionId: 'owner' }], trashed: false,
      appProperties: { uploaderUploadId: 'upload', uploaderInstanceId: 'instance' } });
    throw new Error('Unexpected URL');
  });
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('DB DriveRegistry', () => {
  it('isolates concurrent account credentials and token caches', async () => {
    const { store } = setup();
    const a = account(store, 'permission-a', 'token-a'), b = account(store, 'permission-b', 'token-b');
    const fetcher = accountGoogle();
    const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    await Promise.all([registry.forAccount(a.id).generateFileId(), registry.forAccount(b.id).generateFileId()]);
    await Promise.all([registry.forAccount(a.id).generateFileId(), registry.forAccount(b.id).generateFileId()]);
    const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/token')).map(([, init]) => Object.fromEntries(init!.body as URLSearchParams));
    expect(bodies).toEqual(expect.arrayContaining([
      { grant_type: 'refresh_token', client_id: 'web-client', client_secret: 'private-client-secret', refresh_token: 'token-a' },
      { grant_type: 'refresh_token', client_id: 'web-client', client_secret: 'private-client-secret', refresh_token: 'token-b' },
    ]));
    expect(bodies).toHaveLength(2);
    const headers = fetcher.mock.calls.filter(([url]) => String(url).includes('/generateIds')).map(([, init]) => new Headers(init?.headers).get('Authorization'));
    expect(headers).toEqual(['Bearer access-token-a', 'Bearer access-token-b', 'Bearer access-token-a', 'Bearer access-token-b']);
  });

  it('bounds cached credentials and evicts mutations proactively, even when a deleted account is never resolved again', () => {
    const { store } = setup();
    const registry = new DbDriveRegistry(store, fakeDrive());
    for (let n = 0; n < 25; n++) {
      const row = account(store);
      registry.forAccount(row.id);
      expect(registry.cacheSize).toBeLessThanOrEqual(11);
      store.deleteAccount(row.id);
      expect(registry.cacheSize).toBe(1);
    }
    const row = account(store, 'permission');
    registry.forAccount(row.id);
    expect(registry.cacheSize).toBe(2);
    store.upsertAccount({ email: row.email, displayName: row.display_name, permissionId: row.permission_id,
      oauthClientId: row.oauth_client_id, refreshToken: 'new-token', rootFolderId: 'ignored' });
    expect(registry.cacheSize).toBe(1);
    registry.forAccount(row.id);
    store.saveClient({ clientId: 'web-client', clientSecret: 'replacement' });
    expect(registry.cacheSize).toBe(1);
  });

  it('prunes remote revision changes, deleted and missing rows without resolving their IDs again', () => {
    const { db, store } = setup();
    const registry = new DbDriveRegistry(store, fakeDrive());
    const changed = account(store), deleted = account(store), missing = account(store);
    for (const row of [changed, deleted, missing]) registry.forAccount(row.id);
    expect(registry.cacheSize).toBe(4);
    db.connection.prepare("UPDATE google_accounts SET updated_at='2099-01-01T00:00:00.000Z' WHERE id=?").run(changed.id);
    db.connection.prepare("UPDATE google_accounts SET status='deleted',is_default=0 WHERE id=?").run(deleted.id);
    db.connection.prepare('DELETE FROM google_accounts WHERE id=?').run(missing.id);
    registry.forAccount('env');
    expect(registry.cacheSize).toBe(1);
  });

  it('does not enable new uploads after disabled → client replacement → reconnect', async () => {
    const { store } = setup();
    const row = account(store, 'permission');
    const registry = new DbDriveRegistry(store, undefined, { fetch: accountGoogle() });
    const retained = registry.forAccount(row.id);
    store.updateAccount(row.id, { disabled: true });
    store.saveClient({ clientId: 'replacement', clientSecret: 'secret' });
    store.upsertAccount({ email: row.email, displayName: row.display_name, permissionId: row.permission_id,
      oauthClientId: 'replacement', refreshToken: 'new-token', rootFolderId: 'ignored' });
    expect(() => registry.forAccount(row.id, 'create')).toThrow('DRIVE_AUTH_UNAVAILABLE');
    await expect(retained.createResumableUploadSession(metadata)).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    await expect(retained.verifyFile(metadata)).resolves.toMatchObject({ id: 'file' });
  });

  it('reads durable revisions through separate SQLite connections and replaces both caches', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'drive-registry-')); directories.push(directory);
    const path = join(directory, 'registry.sqlite');
    const first = new GoogleAccountsStore(database(path), cipher());
    first.saveClient({ clientId: 'web-client', clientSecret: 'secret' });
    const row = account(first, 'permission', 'old-token');
    const second = new GoogleAccountsStore(database(path), cipher());
    const fetcher = accountGoogle();
    const a = new DbDriveRegistry(first, undefined, { fetch: fetcher });
    const b = new DbDriveRegistry(second, undefined, { fetch: fetcher });
    const oldA = a.forAccount(row.id), oldB = b.forAccount(row.id);
    expect(a.forAccount(row.id)).toBe(oldA);
    expect(b.forAccount(row.id)).toBe(oldB);
    await oldA.generateFileId(); await oldB.generateFileId();
    first.upsertAccount({ email: row.email, displayName: row.display_name, permissionId: 'permission',
      oauthClientId: 'web-client', refreshToken: 'new-token', rootFolderId: 'ignored' });
    expect(a.forAccount(row.id)).not.toBe(oldA);
    expect(b.forAccount(row.id)).not.toBe(oldB);
    await oldA.generateFileId(); await oldB.generateFileId();
    const tokens = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/token')).map(([, init]) => (init!.body as URLSearchParams).get('refresh_token'));
    expect(tokens).toEqual(['old-token', 'old-token', 'new-token', 'new-token']);
  });

  it('allows disabled verification/reconcile but blocks all new writes even on retained adapters', async () => {
    const { store } = setup(); const row = account(store);
    const fetcher = accountGoogle(); const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    const retained = registry.forAccount(row.id);
    store.updateAccount(row.id, { disabled: true });
    expect(() => registry.forAccount(row.id, 'create')).toThrow('DRIVE_AUTH_UNAVAILABLE');
    await expect(retained.createResumableUploadSession(metadata)).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    await expect(retained.generateFileId()).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    await expect(retained.createFolder({ folderId: 'child', parentFolderId: 'root', name: 'Name', requestId: 'request', instanceId: 'instance' })).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    await expect(retained.createAppRootFolder({ folderId: 'root', requestId: 'request', instanceId: 'instance' })).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(registry.forAccount(row.id, 'verify').verifyFile(metadata)).resolves.toMatchObject({ id: 'file' });
    await expect(retained.getAboutUser()).resolves.toMatchObject({ user: { permissionId: 'owner' } });
    expect(store.getAccount(row.id)).toMatchObject({ status: 'active', disabled: true });
  });

  it.each(['needs_reauth', 'provisioning', 'deleted'] as const)('rejects %s and never falls back to env', (status) => {
    const { store } = setup(); const row = account(store, randomUUID(), 'token', status !== 'provisioning');
    if (status === 'needs_reauth') store.markNeedsReauth(row.id, row.updated_at);
    if (status === 'deleted') store.deleteAccount(row.id);
    const env = fakeDrive(); const registry = new DbDriveRegistry(store, env);
    for (const operation of ['create', 'verify', 'check'] as const) {
      expect(() => registry.forAccount(row.id, operation)).toThrow('DRIVE_AUTH_UNAVAILABLE');
      expect(() => assertAccountOperation(status, operation)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    }
    expect(registry.forAccount(null)).toBe(env);
    expect(env.generateFileId).not.toHaveBeenCalled();
  });

  it('rejects unknown/malformed IDs, absent env and deleted retained adapters', async () => {
    const { store } = setup(); const row = account(store); const fetcher = accountGoogle();
    const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    for (const id of [null, 'env', randomUUID(), '', 'ENV', undefined as unknown as string]) {
      expect(() => registry.forAccount(id)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    }
    const retained = registry.forAccount(row.id);
    store.deleteAccount(row.id);
    await expect(retained.verifyFile(metadata)).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['mismatch', 'token', 'client'] as const)('persists safe needs_reauth on %s failure', (failure) => {
    const { db, store } = setup(); const row = account(store);
    if (failure === 'mismatch') db.connection.prepare('UPDATE google_accounts SET oauth_client_id=? WHERE id=?').run('other-client', row.id);
    if (failure === 'token') db.connection.prepare('UPDATE google_accounts SET token_tag=? WHERE id=?').run('corrupt-private-token', row.id);
    if (failure === 'client') db.connection.prepare('UPDATE google_oauth_client SET secret_tag=?').run('corrupt-private-secret');
    const fetcher = accountGoogle(); const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    expect(() => registry.forAccount(row.id)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.getAccount(row.id)).toMatchObject({ status: 'needs_reauth', is_default: false });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['invalid_grant', 'invalid_client', 'unauthorized_client'])('persists %s auth failures without upstream secrets', async (reason) => {
    const { store } = setup(); const row = account(store);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: reason, error_description: 'private-upstream-secret' }, { status: 400 }));
    const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    const drive = registry.forAccount(row.id);
    await expect(drive.generateFileId()).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE', message: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(store.getAccount(row.id)?.status).toBe('needs_reauth');
    expect(() => registry.forAccount(row.id)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('fences a late auth failure against a reconnected grant', async () => {
    const { store } = setup(); const row = account(store, 'permission', 'old-token');
    let respond!: (value: Response) => void;
    const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => { respond = resolve; }));
    const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    const pending = registry.forAccount(row.id).generateFileId();
    store.upsertAccount({ email: row.email, displayName: row.display_name, permissionId: 'permission',
      oauthClientId: 'web-client', refreshToken: 'new-token', rootFolderId: 'ignored' });
    respond(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(pending).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.getAccount(row.id)?.status).toBe('active');
  });

  it('fences a late auth failure against a replaced client secret', async () => {
    const { store } = setup(); const row = account(store);
    let respond!: (value: Response) => void;
    const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => { respond = resolve; }));
    const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    const pending = registry.forAccount(row.id).generateFileId();
    store.saveClient({ clientId: 'web-client', clientSecret: 'replacement-secret' });
    respond(Response.json({ error: 'invalid_client' }, { status: 400 }));
    await expect(pending).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.getAccount(row.id)?.status).toBe('active');
  });

  it('replaces cached adapters when the same client ID gets a new secret', async () => {
    const { store } = setup(); const row = account(store); const fetcher = accountGoogle();
    const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    const old = registry.forAccount(row.id); await old.generateFileId();
    store.saveClient({ clientId: 'web-client', clientSecret: 'replacement-secret' });
    expect(registry.forAccount(row.id)).not.toBe(old);
    await old.generateFileId();
    const tokenCalls = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/token'));
    expect((tokenCalls[1][1]!.body as URLSearchParams).get('client_secret')).toBe('replacement-secret');
  });
});

describe('env DriveRegistry', () => {
  it('maps historical NULL and the virtual env ID to the same injected adapter', async () => {
    const drive = fakeDrive();
    const registry: DriveRegistry = new EnvDriveRegistry(drive);
    expect(registry.forAccount(null)).toBe(drive);
    expect(registry.forAccount('env')).toBe(drive);
    expect(await registry.forAccount(null).generateFileId()).toBe('allocated');
    expect(drive.generateFileId).toHaveBeenCalledOnce();
  });

  it.each([
    'f148680b-0e8b-4f31-82f7-a7f8811e4378', '', 'ENV', ' env', 'env ', 'unknown-secret',
  ])('rejects account %j without falling back to env or exposing the ID', (accountId) => {
    const drive = fakeDrive();
    const registry = new EnvDriveRegistry(drive);
    expect(() => registry.forAccount(accountId)).toThrow(GoogleDriveError);
    expect(() => registry.forAccount(accountId)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    try { registry.forAccount(accountId); } catch (error) {
      expect(error).toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE', message: 'DRIVE_AUTH_UNAVAILABLE', retryable: false });
    }
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expect(registry.forAccount(null)).toBe(drive);
  });

  it('does not treat an omitted runtime ID as NULL/env', () => {
    const registry = new EnvDriveRegistry(fakeDrive());
    expect(() => registry.forAccount(undefined as unknown as string)).toThrow('DRIVE_AUTH_UNAVAILABLE');
  });

  it('preserves OAuth credentials, shares the adapter/token cache and makes no eager network call', async () => {
    const fetcher = fakeGoogle();
    const registry = EnvDriveRegistry.fromEnv(oauthEnv, { fetch: fetcher, appOrigin: 'https://app.example.com' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(registry.forAccount('env')).toBe(registry.forAccount(null));
    expect(await registry.forAccount(null).generateFileId()).toBe('allocated');
    expect(await registry.forAccount('env').generateFileId()).toBe('allocated');
    const tokenCalls = fetcher.mock.calls.filter(([url]) => String(url) === 'https://oauth2.googleapis.com/token');
    expect(tokenCalls).toHaveLength(1);
    expect(Object.fromEntries(tokenCalls[0][1]?.body as URLSearchParams)).toEqual({
      grant_type: 'refresh_token', client_id: 'client', client_secret: 'secret', refresh_token: 'refresh',
    });
  });

  it('preserves service-account credentials and escaped private-key newlines', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const fetcher = fakeGoogle();
    const registry = EnvDriveRegistry.fromEnv({
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'service@example.com',
      GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: pem.replace(/\n/g, '\\n'),
    }, { fetch: fetcher, now: () => 1_700_000_000_000 });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await registry.forAccount('env').generateFileId()).toBe('allocated');
    const body = fetcher.mock.calls[0][1]?.body as URLSearchParams;
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const claims = JSON.parse(Buffer.from(body.get('assertion')!.split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({
      iss: 'service@example.com', scope: 'https://www.googleapis.com/auth/drive.file', iat: 1_700_000_000,
    });
  });

  it.each<NodeJS.ProcessEnv>([
    {},
    { GOOGLE_CLIENT_ID: 'client' },
    { ...oauthEnv, GOOGLE_CLIENT_SECRET: ' ' },
    { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'service@example.com' },
    { ...oauthEnv, GOOGLE_SERVICE_ACCOUNT_EMAIL: 'service@example.com' },
    { GOOGLE_CLIENT_ID: 'client', GOOGLE_SERVICE_ACCOUNT_EMAIL: 'service@example.com', GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: 'key' },
  ])('keeps missing, partial and mixed env credentials fail-closed (%#)', (env) => {
    const fetcher = fakeGoogle();
    expect(() => EnvDriveRegistry.fromEnv(env, { fetch: fetcher })).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('preserves app-origin validation when constructing the env adapter', () => {
    const fetcher = fakeGoogle();
    expect(() => EnvDriveRegistry.fromEnv(oauthEnv, { fetch: fetcher, appOrigin: 'https://app.example.com/path' }))
      .toThrow('INVALID_UPLOAD_URL');
    expect(fetcher).not.toHaveBeenCalled();
  });
});

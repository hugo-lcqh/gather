import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UploaderDatabase } from '../server/db.js';
import { GoogleAccountsStore, GOOGLE_OAUTH_STATE_TTL_MS } from '../server/google-accounts-store.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { SHARE_CREATION_LEASE_MS, ShareCreationStore } from '../server/share-creation-store.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const verifier = 'v'.repeat(43);
const cipher = () => new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1);
const input = (permission: string = randomUUID()) => ({ email: 'person@example.test', displayName: 'Person', permissionId: permission,
  oauthClientId: 'web-client', refreshToken: 'private-refresh-token', rootFolderId: 'allocated_root' });
const databases: UploaderDatabase[] = [];
const directories: string[] = [];
function setup(options: ConstructorParameters<typeof GoogleAccountsStore>[2] = {}) {
  const db = new UploaderDatabase(); databases.push(db);
  return { db, store: new GoogleAccountsStore(db, cipher(), options) };
}
function active(store: GoogleAccountsStore, permission?: string) {
  const account = store.upsertAccount(input(permission));
  return store.activateAccount(account.id, account.updated_at);
}
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('GoogleAccountsStore', () => {
  it('encrypts secrets with distinct domains and explicitly projects public responses', () => {
    const { db, store } = setup();
    const account = active(store);
    store.saveClient({ clientId: 'web-client', clientSecret: 'private-client-secret' });
    store.createState({ stateHash: digest('state'), nonceHash: digest('nonce'), verifier });
    const raw = db.connection.prepare('SELECT * FROM google_accounts').get() as Record<string, unknown>;
    expect(JSON.stringify(raw)).not.toContain('private-refresh-token');
    expect(store.getAccountCredentials(account.id)).toEqual({ refreshToken: 'private-refresh-token', oauthClientId: 'web-client' });
    expect(store.getClient()?.clientSecret).toBe('private-client-secret');
    expect(Object.keys(store.listAccounts()[0]!).sort()).toEqual(['id', 'email', 'displayName', 'status', 'isDefault', 'rootFolderId', 'shareCount', 'quota'].sort());
    expect(Object.keys(store.getClientResponse('https://app.test/callback')).sort()).toEqual(['configured', 'source', 'clientIdHint', 'redirectUri'].sort());
    const response = JSON.stringify([store.listAccounts(), store.getClientResponse('https://app.test/callback')]);
    for (const secret of ['private-refresh-token', 'private-client-secret', 'token_ciphertext', 'permission_id', 'oauth_client_id', 'verifier']) expect(response).not.toContain(secret);
    expect(() => cipher().decrypt({ ciphertext: raw.token_ciphertext as string, iv: raw.token_iv as string,
      tag: raw.token_tag as string, keyVersion: 1 }, ['google-oauth-client'])).toThrow('Secret unavailable');
  });

  it('keeps revisions monotonic across frozen/backwards clocks and reconnects without changing root identity', () => {
    let now = new Date('2026-01-01T00:00:00.000Z');
    const { store } = setup({ clock: () => now });
    const first = active(store, 'permission');
    const disabled = store.updateAccount(first.id, { disabled: true });
    now = new Date('2025-01-01T00:00:00.000Z');
    const reconnect = store.upsertAccount({ ...input('permission'), rootFolderId: 'ignored_root', refreshToken: 'replacement-token' });
    expect(reconnect.id).toBe(first.id);
    expect(reconnect.root_folder_id).toBe(first.root_folder_id);
    expect(reconnect.root_folder_request_id).toBe(first.root_folder_request_id);
    expect(reconnect).toMatchObject({ status: 'active', disabled: true });
    expect(store.listAccounts()[0]?.status).toBe('disabled');
    expect(disabled.updated_at > first.updated_at).toBe(true);
    expect(reconnect.updated_at > disabled.updated_at).toBe(true);
    expect(store.getAccountCredentials(first.id).refreshToken).toBe('replacement-token');
    expect(store.markNeedsReauth(first.id, first.updated_at)).toBe(false);
  });

  it('keeps admin intent independent of client/auth state and reconnects atomically across a crash', () => {
    const { db, store } = setup();
    const old = active(store, 'permission');
    store.updateAccount(old.id, { disabled: true });
    store.saveClient({ clientId: 'new-client', clientSecret: 'new-secret' });
    const before = store.getAccount(old.id)!;
    expect(before).toMatchObject({ status: 'needs_reauth', disabled: true });
    // Crash after SQL mutation, before the store transaction can commit: no partial token/client/status.
    const get = store.getAccount.bind(store);
    const spy = vi.spyOn(store, 'getAccount');
    let reads = 0;
    spy.mockImplementation((id) => {
      if (++reads === 2) throw new Error('simulated crash');
      return get(id);
    });
    const reconnect = { ...input('permission'), oauthClientId: 'new-client', refreshToken: 'new-token' };
    expect(() => store.upsertAccount(reconnect)).toThrow('simulated crash');
    spy.mockRestore();
    expect(store.getAccount(old.id)).toEqual(before);
    expect(store.getAccountCredentials(old.id)).toEqual({ oauthClientId: 'web-client', refreshToken: 'private-refresh-token' });
    expect(store.upsertAccount(reconnect)).toMatchObject({ status: 'active', disabled: true, oauth_client_id: 'new-client' });
    expect(store.getAccountCredentials(old.id).refreshToken).toBe('new-token');
    const row = store.getAccount(old.id)!;
    expect(store.markNeedsReauth(row.id, row.updated_at)).toBe(true);
    expect(store.getAccount(row.id)).toMatchObject({ status: 'needs_reauth', disabled: true });
    expect(db.connection.prepare('SELECT disabled FROM google_accounts').get()).toEqual({ disabled: 1 });
  });

  it('never promotes an unverified root on client change or auth failure', () => {
    const { store } = setup();
    const row = store.upsertAccount(input());
    expect(store.markNeedsReauth(row.id, row.updated_at)).toBe(false);
    store.saveClient({ clientId: 'new-client', clientSecret: 'secret' });
    const changed = store.getAccount(row.id)!;
    expect(changed.status).toBe('provisioning');
    expect(changed.updated_at > row.updated_at).toBe(true);
    expect(store.upsertAccount({ ...input(row.permission_id), oauthClientId: 'new-client' }).status).toBe('provisioning');
  });

  it('atomically replaces the default, clears unusable defaults and respects env fallback', () => {
    const { db, store } = setup();
    const a = active(store), b = active(store);
    expect(store.getDefaultAccountId()).toBe(a.id);
    const before = store.getAccount(a.id)!.updated_at;
    store.setDefault(b.id);
    expect(store.getDefaultAccountId()).toBe(b.id);
    expect(store.getAccount(a.id)!.updated_at > before).toBe(true);
    expect((db.connection.prepare('SELECT count(*) AS n FROM google_accounts WHERE is_default=1').get() as { n: number }).n).toBe(1);
    store.updateAccount(a.id, { disabled: true });
    expect(() => store.setDefault(a.id)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.getDefaultAccountId()).toBe(b.id);
    store.updateAccount(b.id, { disabled: true });
    expect(store.getDefaultAccountId()).toBeNull();
    const env = new GoogleAccountsStore(db, cipher(), { envAccountConfigured: true });
    expect(env.getDefaultAccountId()).toBe('env');
    env.updateAccount(a.id, { disabled: false, isDefault: true });
    env.setDefault('env');
    expect(env.getDefaultAccountId()).toBe('env');
    const c = active(env);
    expect(c.is_default).toBe(false);
  });

  it('rolls back a patch if the requested default is not usable', () => {
    const { store } = setup();
    const account = active(store);
    expect(() => store.updateAccount(account.id, { disabled: true, isDefault: true })).toThrow();
    expect(store.getAccount(account.id)).toEqual(account);
  });

  it('persists an allocated root before provisioning and fences stale completion', () => {
    const { store } = setup();
    const account = store.upsertAccount(input('permission'));
    expect(account.status).toBe('provisioning');
    expect(account.root_folder_id).toBe('allocated_root');
    const retry = store.upsertAccount({ ...input('permission'), rootFolderId: 'new_unused_id' });
    expect(retry.root_folder_request_id).toBe(account.root_folder_request_id);
    expect(retry.root_folder_id).toBe(account.root_folder_id);
    expect(() => store.activateAccount(account.id, account.updated_at)).toThrow('CONFLICT');
    expect(store.activateAccount(account.id, retry.updated_at).status).toBe('active');
  });

  it('uses only a complete env Web client pair and marks mismatched accounts for reauth', () => {
    const { db, store } = setup();
    const a = active(store);
    store.saveClient({ clientId: 'web-client', clientSecret: 'original' });
    const same = store.getAccount(a.id)!;
    store.saveClient({ clientId: 'web-client', clientSecret: 'rotated' });
    expect(store.getAccount(a.id)).toEqual(same);
    const incomplete = new GoogleAccountsStore(db, cipher(), { envWebClient: { clientId: 'partial-env' } });
    expect(incomplete.getClient()?.source).toBe('db');
    expect(incomplete.getClientId()).toBe('web-client');
    const env = new GoogleAccountsStore(db, cipher(), { envWebClient: { clientId: 'env-web', clientSecret: 'env-secret' } });
    expect(env.getClient()).toMatchObject({ source: 'env', clientId: 'env-web', clientSecret: 'env-secret' });
    expect(env.getClientId()).toBe('env-web');
    expect(() => env.saveClient({ clientId: 'blocked', clientSecret: 'blocked' })).toThrow('OAUTH_CLIENT_FROM_ENV');
    store.saveClient({ clientId: 'different-client', clientSecret: 'different-secret' });
    expect(store.getAccount(a.id)).toMatchObject({ status: 'needs_reauth', is_default: false });
    expect(store.getAccount(a.id)!.updated_at > same.updated_at).toBe(true);
    expect(incomplete.getClientId()).toBe('different-client');
    expect(env.getClientId()).toBe('env-web');
    db.connection.prepare('DELETE FROM google_oauth_client').run();
    expect(incomplete.getClientId()).toBeUndefined();
    expect(env.getClientId()).toBe('env-web');
  });

  it('fails closed on lost keys without leaking credentials and can still purge an account', () => {
    const { db, store } = setup();
    const account = active(store);
    store.saveClient({ clientId: 'web-client', clientSecret: 'private-client-secret' });
    const wrong = new GoogleAccountsStore(db, new SecretCipher(new Map([[2, Buffer.alloc(32, 8)]]), 2));
    expect(() => wrong.getAccountCredentials(account.id)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.getAccount(account.id)).toMatchObject({ status: 'needs_reauth', is_default: false });
    expect(() => wrong.getClient()).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(wrong.deleteAccount(account.id)).toEqual({ refreshToken: null });
    expect(() => store.getAccountCredentials(account.id)).toThrow('NOT_FOUND');
  });

  it.each(['unclaimed', 'released', 'expired', 'live'])('only blocks deletion for a live creation lease (state=%s)', state => {
    let now = Date.parse('2026-11-06T00:00:00Z');
    const clock = () => new Date(now);
    const { db, store } = setup({ clock });
    const account = active(store);
    const creations = new ShareCreationStore(db, clock);
    const key = randomUUID();
    creations.reserve({ idempotency_key: key, folder_mode: 'auto', title: 'Pending', account_id: account.id });
    if (state !== 'unclaimed') {
      const claimed = creations.claim(key)!;
      if (state === 'released') creations.release(key, claimed.lease_token!);
      if (state === 'expired') now += SHARE_CREATION_LEASE_MS;
      if (state === 'live') now += SHARE_CREATION_LEASE_MS - 1;
    }
    const snapshot = creations.get(key);
    if (state === 'live') {
      expect(() => store.deleteAccount(account.id)).toThrow('ACCOUNT_IN_USE');
      expect(store.getAccount(account.id)).toEqual(account);
    } else {
      expect(store.deleteAccount(account.id)).toEqual({ refreshToken: 'private-refresh-token' });
      expect(store.getAccount(account.id)?.status).toBe('deleted');
      expect(db.connection.prepare('SELECT token_ciphertext,token_iv,token_tag,key_version FROM google_accounts WHERE id=?').get(account.id))
        .toEqual({ token_ciphertext: null, token_iv: null, token_tag: null, key_version: null });
    }
    expect(creations.get(key)).toEqual(snapshot);
    expect(db.listShares()).toEqual([]);
  });

  it('blocks deletion for all shares (including disabled) and nonterminal uploads, retaining terminal history', () => {
    const { db, store } = setup();
    const account = active(store);
    const share = db.createShare({ title: 'History', folder_id: 'folder', active: false });
    db.connection.prepare('UPDATE shares SET account_id=? WHERE id=?').run(account.id, share.id);
    expect(() => store.deleteAccount(account.id)).toThrow('ACCOUNT_IN_USE');
    expect(store.getAccountCredentials(account.id).refreshToken).toBe('private-refresh-token');
    db.connection.prepare('UPDATE shares SET account_id=NULL,active=1 WHERE id=?').run(share.id);
    const upload = db.createUpload({ share_id: share.id, sender_id: randomUUID(), idempotency_key: randomUUID(), uploader_name: 'Person',
      file_name: 'file.png', file_size: 10, mime_type: 'image/png' });
    db.connection.prepare('UPDATE uploads SET account_id=? WHERE id=?').run(account.id, upload.id);
    expect(() => store.deleteAccount(account.id)).toThrow('ACCOUNT_IN_USE');
    for (const status of ['allocating', 'initiating', 'ready', 'verifying', 'retryable_error', 'cancel_requested']) {
      db.connection.prepare('UPDATE uploads SET status=? WHERE id=?').run(status, upload.id);
      expect(() => store.deleteAccount(account.id)).toThrow('ACCOUNT_IN_USE');
    }
    db.connection.prepare("UPDATE uploads SET status='completed',reserved_bytes=0,completed_at=updated_at,google_offset=file_size,drive_file_id='completed_file' WHERE id=?").run(upload.id);
    const result = store.deleteAccount(account.id);
    expect(result).toEqual({ refreshToken: 'private-refresh-token' });
    const deleted = store.getAccount(account.id)!;
    expect(deleted).toMatchObject({ status: 'deleted', is_default: false });
    expect(deleted.updated_at > account.updated_at).toBe(true);
    expect(db.getUpload(upload.id)?.account_id).toBe(account.id);
    expect(db.connection.prepare('SELECT token_ciphertext,token_iv,token_tag,key_version FROM google_accounts WHERE id=?').get(account.id))
      .toEqual({ token_ciphertext: null, token_iv: null, token_tag: null, key_version: null });
    expect(store.listAccounts()).toEqual([]);
    expect(store.accountCount()).toBe(0);
    const revived = store.upsertAccount({ ...input(account.permission_id), refreshToken: 'new-token', rootFolderId: 'unused' });
    expect(revived).toMatchObject({ id: account.id, root_folder_id: account.root_folder_id, root_folder_request_id: account.root_folder_request_id, status: 'provisioning' });
    expect(store.getAccountCredentials(account.id).refreshToken).toBe('new-token');
    expect(store.activateAccount(revived.id, revived.updated_at).is_default).toBe(true);
  });

  it('enforces account limits on insert and resurrection but permits existing reconnects', () => {
    const { store } = setup();
    const deleted = active(store, 'deleted');
    store.deleteAccount(deleted.id);
    for (let n = 0; n < 10; n++) active(store, `permission-${n}`);
    expect(() => store.upsertAccount(input())).toThrow('ACCOUNT_LIMIT_REACHED');
    expect(() => store.upsertAccount(input('deleted'))).toThrow('ACCOUNT_LIMIT_REACHED');
    expect(store.upsertAccount(input('permission-0')).status).toBe('active');
    expect(() => store.createState({ stateHash: digest('x'), nonceHash: digest('n'), verifier })).toThrow('ACCOUNT_LIMIT_REACHED');
  });

  it('consumes once and burns expired, missing/wrong nonce and undecryptable states', () => {
    let now = new Date('2026-01-01T00:00:00.000Z');
    const { db, store } = setup({ clock: () => now });
    const add = (id: string) => store.createState({ stateHash: digest(id), nonceHash: digest('nonce'), verifier });
    add('valid');
    expect(store.consumeState(digest('valid'), digest('nonce'))).toEqual({ verifier });
    expect(() => store.consumeState(digest('valid'), digest('nonce'))).toThrow('OAUTH_STATE_INVALID');
    for (const nonce of [undefined, digest('wrong'), 'malformed']) {
      add('bad');
      expect(() => store.consumeState(digest('bad'), nonce)).toThrow('OAUTH_STATE_INVALID');
      expect(() => store.consumeState(digest('bad'), digest('nonce'))).toThrow('OAUTH_STATE_INVALID');
    }
    add('expired');
    now = new Date(now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS);
    expect(() => store.consumeState(digest('expired'), digest('nonce'))).toThrow('OAUTH_STATE_INVALID');
    add('broken');
    db.connection.prepare("UPDATE google_oauth_states SET verifier_tag='broken'").run();
    expect(() => store.consumeState(digest('broken'), digest('nonce'))).toThrow('OAUTH_STATE_INVALID');
    expect((db.connection.prepare('SELECT count(*) AS n FROM google_oauth_states').get() as { n: number }).n).toBe(0);
  });

  it('prunes expired states before admission and enforces the five-state limit', () => {
    let now = new Date('2026-01-01T00:00:00.000Z');
    const { store } = setup({ clock: () => now });
    for (let n = 0; n < 5; n++) store.createState({ stateHash: digest(`${n}`), nonceHash: digest('nonce'), verifier });
    expect(() => store.createState({ stateHash: digest('overflow'), nonceHash: digest('nonce'), verifier })).toThrow('CAPACITY_EXCEEDED');
    now = new Date(now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS);
    store.createState({ stateHash: digest('next'), nonceHash: digest('nonce'), verifier });
    expect(store.pruneStates()).toBe(0);
    now = new Date(now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS);
    expect(store.pruneStates()).toBe(1);
  });

  it('rejects untrusted identifiers, unknown fields and invalid secret input', () => {
    const { store } = setup();
    expect(() => store.upsertAccount({ ...input(), refreshToken: '' })).toThrow();
    expect(() => store.upsertAccount({ ...input(), rootFolderId: '../bad' })).toThrow();
    expect(() => store.upsertAccount({ ...input(), token_ciphertext: 'injected' } as never)).toThrow();
    expect(() => store.getAccount('env')).toThrow();
    expect(() => store.createState({ stateHash: 'bad', nonceHash: digest('nonce'), verifier })).toThrow();
    expect(() => store.createState({ stateHash: digest('state'), nonceHash: digest('nonce'), verifier: 'short' })).toThrow();
    expect(() => store.saveClient({ clientId: 'client', clientSecret: '' })).toThrow();
  });
});

/** Separate Node processes exercise the same store code and SQLite locks, not a process-local mutex. */
function runProcess(path: string, action: 'states' | 'accounts' | 'consume' | 'defaults', accountIds: string[] = []): Promise<string> {
  const script = `
    import { createHash, randomUUID } from 'node:crypto';
    import { UploaderDatabase } from './server/db.ts';
    import { SecretCipher } from './server/secret-cipher.ts';
    import { GoogleAccountsStore } from './server/google-accounts-store.ts';
    const db = new UploaderDatabase(${JSON.stringify(path)});
    const store = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1));
    const hash = (v) => createHash('sha256').update(v).digest('hex');
    try {
      if (${JSON.stringify(action)} === 'consume') {
        try { store.consumeState(hash('shared'), hash('nonce')); process.stdout.write('consumed'); }
        catch (e) { if (e.code !== 'OAUTH_STATE_INVALID') throw e; }
      } else if (${JSON.stringify(action)} === 'defaults') {
        for (const id of ${JSON.stringify(accountIds)}) store.setDefault(id);
      } else {
        for (let n = 0; n < 12; n++) {
          try {
            if (${JSON.stringify(action)} === 'states') store.createState({ stateHash: hash(randomUUID()), nonceHash: hash('nonce'), verifier: 'v'.repeat(43) });
            else store.upsertAccount({ email: 'a@example.test', displayName: 'A', permissionId: randomUUID(), oauthClientId: 'client', refreshToken: 'token', rootFolderId: 'root' });
          } catch (e) { if (!['CAPACITY_EXCEEDED', 'ACCOUNT_LIMIT_REACHED'].includes(e.code)) throw e; }
        }
      }
    } finally { db.close(); }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: process.cwd() });
    let stdout = '', stderr = '';
    child.stdout.on('data', (data) => { stdout += String(data); });
    child.stderr.on('data', (data) => { stderr += String(data); });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
  });
}
function sharedSetup() {
  const dir = mkdtempSync(join(tmpdir(), 'google-account-store-')); directories.push(dir);
  const path = join(dir, 'test.sqlite');
  const db = new UploaderDatabase(path); databases.push(db);
  return { path, db, store: new GoogleAccountsStore(db, cipher()) };
}
describe('GoogleAccountsStore multi-process serialization', () => {
  it('never admits more than five pending states or ten accounts', async () => {
    const { db, path, store } = sharedSetup();
    await Promise.all([runProcess(path, 'states'), runProcess(path, 'states'), runProcess(path, 'states')]);
    expect((db.connection.prepare('SELECT count(*) AS n FROM google_oauth_states').get() as { n: number }).n).toBe(5);
    await Promise.all([runProcess(path, 'accounts'), runProcess(path, 'accounts'), runProcess(path, 'accounts')]);
    expect(store.accountCount()).toBe(10);
  }, 20_000);
  it('allows exactly one concurrent consume and preserves one atomic default', async () => {
    const { db, path, store } = sharedSetup();
    store.createState({ stateHash: digest('shared'), nonceHash: digest('nonce'), verifier });
    const results = await Promise.all([runProcess(path, 'consume'), runProcess(path, 'consume')]);
    expect(results.filter((result) => result === 'consumed')).toHaveLength(1);
    const a = active(store), b = active(store);
    await Promise.all([runProcess(path, 'defaults', [a.id, b.id, a.id]), runProcess(path, 'defaults', [b.id, a.id, b.id])]);
    expect((db.connection.prepare('SELECT count(*) AS n FROM google_accounts WHERE is_default=1').get() as { n: number }).n).toBe(1);
    expect([a.id, b.id]).toContain(store.getDefaultAccountId());
  }, 20_000);
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { GoogleAccountsStore } from '../server/google-accounts-store.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UploaderDatabase } from '../server/db.js';
import { SHARE_CREATION_LEASE_MS, ShareCreationStore, shareCreationRequestHash } from '../server/share-creation-store.js';
import type { ReserveShareCreationInput } from '../server/share-creation-store.js';

const KEY = '12345678-1234-4234-8234-123456789abc';
const OTHER_KEY = '22345678-1234-4234-8234-123456789abc';
const PIN_HASH = `scrypt$16384$8$1$${'a'.repeat(32)}$${'b'.repeat(128)}`;
let db: UploaderDatabase;
let store: ShareCreationStore;
let directory: string;
let now: number;
const clock = () => new Date(now);
function input(overrides: Partial<ReserveShareCreationInput> = {}): ReserveShareCreationInput {
  return { idempotency_key: KEY, folder_mode: 'auto', title: 'Ngày hội 2026', parent_folder_id: 'root', ...overrides };
}
function reserveAndClaim(overrides: Partial<ReserveShareCreationInput> = {}) {
  const record = store.reserve(input(overrides));
  return store.claim(record.idempotency_key)!;
}
function ready() {
  const claimed = reserveAndClaim();
  store.saveFolderId(KEY, claimed.lease_token!, 'child');
  return claimed;
}
beforeEach(() => {
  now = Date.parse('2026-11-04T10:00:00.000Z');
  directory = mkdtempSync(join(tmpdir(), 'share-store-'));
  db = new UploaderDatabase(join(directory, 'test.sqlite'), clock);
  store = new ShareCreationStore(db, clock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('durable share request reservations', () => {
  it('reserves unique identifiers, canonical snapshot and hash without publishing a share', () => {
    const record = store.reserve(input({ title: ' Ngày hội 2026 ' }));
    expect(record).toMatchObject({
      title: 'Ngày hội 2026', folder_name: 'Ngày hội 2026', parent_folder_id: 'root',
      folder_id: null, passcode_hash: null, expires_at: null, state: 'pending', lease_token: null,
      created_at: clock().toISOString(), updated_at: clock().toISOString(),
    });
    expect(record.request_hash).toBe(shareCreationRequestHash({ title: 'Ngày hội 2026', folderMode: 'auto' }));
    expect(db.listShares()).toEqual([]);
    expect(store.reserve(input({ idempotency_key: KEY.toUpperCase() }))).toEqual(record);
    const other = store.reserve(input({ idempotency_key: OTHER_KEY }));
    expect(other.request_id).not.toBe(record.request_id);
    expect(other.share_id).not.toBe(record.share_id);
    expect(other.share_slug).not.toBe(record.share_slug);
  });
  it('does not overwrite saved creation identifiers, root, folder or salted PIN on resume', () => {
    const claimed = reserveAndClaim({ passcode_hash: PIN_HASH });
    const saved = store.saveFolderId(KEY, claimed.lease_token!, 'child')!;
    const replay = store.reserve(input({
      parent_folder_id: 'new_root', request_id: OTHER_KEY, share_id: OTHER_KEY, share_slug: 'new_slug',
      passcode_hash: PIN_HASH.replace(/b/gu, 'c'),
    }));
    expect(replay).toEqual(saved);
    expect(store.saveFolderId(KEY, claimed.lease_token!, 'replacement')).toBeUndefined();
    expect(store.get(KEY)).toEqual(saved);
  });
  it.each([
    { title: 'Other title' }, { max_file_bytes: 100 }, { expires_at: '2027-01-01T00:00:00.000Z' },
    { passcode_hash: PIN_HASH }, { folder_mode: 'manual' as const, folder_id: 'manual', parent_folder_id: null },
  ])('rejects a different normalized payload without changing the reservation: %j', (patch) => {
    const original = store.reserve(input());
    expect(() => store.reserve(input(patch))).toThrow('CONFLICT');
    expect(store.get(KEY)).toEqual(original);
  });
  it('snapshots manual destinations and rejects a different manual folder', () => {
    const manual = input({ folder_mode: 'manual', folder_id: 'manual', parent_folder_id: null });
    const original = store.reserve(manual);
    expect(original).toMatchObject({ folder_id: 'manual', parent_folder_id: null, folder_name: null });
    expect(original.request_hash).toBe(shareCreationRequestHash({ title: manual.title, folderId: 'manual' }));
    expect(() => store.reserve({ ...manual, folder_id: 'other' })).toThrow('CONFLICT');
    const claimed = store.claim(KEY)!;
    expect(store.saveFolderId(KEY, claimed.lease_token!, 'other')).toBeUndefined();
    expect(store.complete(KEY, claimed.lease_token!)?.folder_id).toBe('manual');
  });
  it('hashes normalized defaults and passcode presence, not plaintext or salted PIN bytes', () => {
    const base = { title: 'Ngày hội 2026', folderMode: 'auto' as const };
    expect(shareCreationRequestHash(base)).toBe(shareCreationRequestHash({ ...base, expiresAt: null, maxFileBytes: 10737418240 }));
    expect(shareCreationRequestHash({ ...base, passcode: '1234' })).toBe(shareCreationRequestHash({ ...base, passcode: '5678' }));
    expect(shareCreationRequestHash(base)).not.toBe(shareCreationRequestHash({ ...base, passcode: '1234' }));
  });
  it('binds the canonical account in new hashes, not mutable roots or explicit/omitted syntax', () => {
    const base = { title: 'Title', folderMode: 'auto' as const };
    expect(shareCreationRequestHash(base)).toBe(shareCreationRequestHash({ ...base, accountId: 'env' }));
    expect(shareCreationRequestHash({ ...base, accountId: KEY })).toBe(shareCreationRequestHash(base, KEY));
    expect(shareCreationRequestHash(base, KEY)).not.toBe(shareCreationRequestHash(base));
    expect(shareCreationRequestHash(base, KEY)).not.toBe(shareCreationRequestHash(base, OTHER_KEY));
  });
  it('atomically snapshots default/root, rejects explicit account changes, and publishes account provenance', () => {
    const accounts = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1));
    accounts.saveClient({ clientId: 'client', clientSecret: 'test-secret' });
    const pending = accounts.upsertAccount({ email: 'test@example.test', displayName: 'Test', permissionId: 'owner',
      oauthClientId: 'client', refreshToken: 'test-refresh', rootFolderId: 'account_root' });
    const account = accounts.activateAccount(pending.id, pending.updated_at);
    const original = store.reserve(input({ parent_folder_id: null }), false);
    expect(original).toMatchObject({ account_id: account.id, parent_folder_id: 'account_root' });
    db.connection.prepare('UPDATE google_accounts SET root_folder_id = ?, is_default = 0 WHERE id = ?').run('changed_root', account.id);
    expect(store.reserve(input(), false)).toEqual(original);
    expect(() => store.reserve(input({ account_id: null }))).toThrow('CONFLICT');
    const claim = store.claim(KEY)!;
    store.saveFolderId(KEY, claim.lease_token!, 'child');
    expect(store.complete(KEY, claim.lease_token!)?.account_id).toBe(account.id);
    expect(db.getShare(original.share_id)?.account_id).toBe(account.id);
    expect(store.get(KEY)?.request_hash).toBe(original.request_hash);
  });
  it('retains v3 hashes on reserve and refuses legacy hashes attached to DB accounts', () => {
    const original = store.reserve(input());
    const legacy = createHash('sha256').update(JSON.stringify([1, 'auto', original.title, null, 10737418240, null, false])).digest('hex');
    db.connection.prepare('UPDATE share_creation_requests SET request_hash = ? WHERE idempotency_key = ?').run(legacy, KEY);
    expect(store.reserve(input({ parent_folder_id: 'different_root' }), false).request_hash).toBe(legacy);
    expect(() => store.reserve(input({ account_id: OTHER_KEY }))).toThrow('CONFLICT');
    const accounts = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1));
    const account = accounts.upsertAccount({ email: 'test@example.test', displayName: 'Test', permissionId: 'owner',
      oauthClientId: 'client', refreshToken: 'test-refresh', rootFolderId: 'account_root' });
    db.connection.prepare('UPDATE share_creation_requests SET account_id = ? WHERE idempotency_key = ?').run(account.id, KEY);
    expect(() => store.reserve(input())).toThrow('CONFLICT');
  });
  it.each([
    { account_id: 'not-an-account' }, { title: 'bad/name' }, { title: 'bad\u0000name' }, { parent_folder_id: '../root' },
    { folder_id: 'not_preallocated' }, { folder_name: 'other' }, { max_file_bytes: 0 },
    { expires_at: '2026-11-04' }, { passcode_hash: 'raw-pin' }, { share_slug: 'bad/slug' },
    { request_id: 'not-uuid' }, { share_id: 'not-uuid' }, { idempotency_key: 'not-uuid' },
  ])('rejects invalid boundary values before writing: %j', (patch) => {
    expect(() => store.reserve(input(patch))).toThrow();
    expect(db.connection.prepare('SELECT count(*) AS count FROM share_creation_requests').get()).toEqual({ count: 0 });
  });
  it('rejects unknown snapshot fields rather than persisting raw request data', () => {
    expect(() => store.reserve({ ...input(), passcode: '1234' } as ReserveShareCreationInput)).toThrow('Unknown reservation field');
    expect(store.get(KEY)).toBeUndefined();
  });
  it('enforces unique request/share identifiers and slugs across keys', () => {
    const original = store.reserve(input());
    for (const patch of [{ request_id: original.request_id }, { share_id: original.share_id }, { share_slug: original.share_slug }]) {
      expect(() => store.reserve(input({ idempotency_key: OTHER_KEY, ...patch }))).toThrow();
      expect(store.get(OTHER_KEY)).toBeUndefined();
    }
  });
  it('recovers saved IDs and snapshots after reopening the database', () => {
    const claimed = ready();
    const saved = store.get(KEY);
    db.close();
    db = new UploaderDatabase(join(directory, 'test.sqlite'), clock);
    store = new ShareCreationStore(db, clock);
    expect(store.get(KEY)).toEqual(saved);
    expect(store.claim(KEY)).toBeUndefined();
    now += SHARE_CREATION_LEASE_MS;
    const next = store.claim(KEY)!;
    expect(next.folder_id).toBe('child');
    expect(next.parent_folder_id).toBe('root');
    expect(next.lease_token).not.toBe(claimed.lease_token);
  });
});

describe('lease fencing and atomic completion', () => {
  it.each(['disabled', 'needs_reauth', 'provisioning', 'deleted', 'client-changed', 'client-missing'])
  ('rechecks %s account admission at completion and keeps the exact pending snapshot', reason => {
    const accounts = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1));
    accounts.saveClient({ clientId: 'client', clientSecret: 'test-secret' });
    store = new ShareCreationStore(db, clock, () => {
      expect(db.connection.inTransaction).toBe(true);
      return accounts.getClientId();
    });
    const pending = accounts.upsertAccount({ email: 'test@example.test', displayName: 'Test', permissionId: 'owner',
      oauthClientId: 'client', refreshToken: 'test-refresh', rootFolderId: 'account_root' });
    const account = accounts.activateAccount(pending.id, pending.updated_at);
    const claimed = reserveAndClaim({ account_id: account.id });
    store.saveFolderId(KEY, claimed.lease_token!, 'saved_child');
    const snapshot = store.get(KEY);
    if (reason === 'disabled') accounts.updateAccount(account.id, { disabled: true });
    else if (reason === 'client-changed') db.connection.prepare("UPDATE google_oauth_client SET client_id='other-client'").run();
    else if (reason === 'client-missing') db.connection.prepare('DELETE FROM google_oauth_client').run();
    else db.connection.prepare('UPDATE google_accounts SET status=?,is_default=0 WHERE id=?').run(reason, account.id);
    expect(() => store.complete(KEY, claimed.lease_token!)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(db.listShares()).toEqual([]);
    expect(store.get(KEY)).toEqual(snapshot);
  });

  it.each([undefined, 'unrelated-process-client'])('uses the injected env Web client ahead of DB/process client %s inside completion transaction', processClient => {
    vi.stubEnv('GOOGLE_WEB_CLIENT_ID', processClient);
    vi.stubEnv('GOOGLE_WEB_CLIENT_SECRET', processClient === undefined ? undefined : 'test-process-secret');
    const cipher = new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1);
    new GoogleAccountsStore(db, cipher).saveClient({ clientId: 'db-client', clientSecret: 'test-db-secret' });
    const accounts = new GoogleAccountsStore(db, cipher, { envWebClient: { clientId: 'env-client', clientSecret: 'test-env-secret' } });
    const resolver = vi.fn(() => {
      expect(db.connection.inTransaction).toBe(true);
      return accounts.getClientId();
    });
    store = new ShareCreationStore(db, clock, resolver);
    const pending = accounts.upsertAccount({ email: 'test@example.test', displayName: 'Test', permissionId: 'owner',
      oauthClientId: 'env-client', refreshToken: 'test-refresh', rootFolderId: 'account_root' });
    const account = accounts.activateAccount(pending.id, pending.updated_at);
    const claimed = reserveAndClaim({ account_id: account.id });
    store.saveFolderId(KEY, claimed.lease_token!, 'saved_child');
    expect(store.complete(KEY, claimed.lease_token!)?.account_id).toBe(account.id);
    expect(resolver).toHaveBeenCalledOnce();
  });

  it.each(['released', 'expired'])('cannot publish a %s pending request after account deletion, even with a fresh lease', state => {
    const accounts = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 7)]]), 1), { clock });
    accounts.saveClient({ clientId: 'client', clientSecret: 'test-secret' });
    const pending = accounts.upsertAccount({ email: 'test@example.test', displayName: 'Test', permissionId: 'owner',
      oauthClientId: 'client', refreshToken: 'test-refresh', rootFolderId: 'account_root' });
    const account = accounts.activateAccount(pending.id, pending.updated_at);
    const claimed = reserveAndClaim({ account_id: account.id });
    store.saveFolderId(KEY, claimed.lease_token!, 'saved_child');
    if (state === 'released') store.release(KEY, claimed.lease_token!);
    else now += SHARE_CREATION_LEASE_MS;
    const snapshot = store.get(KEY)!;
    accounts.deleteAccount(account.id);
    expect(accounts.getAccount(account.id)?.status).toBe('deleted');
    expect(store.get(KEY)).toEqual(snapshot);
    expect(store.complete(KEY, claimed.lease_token!)).toBeUndefined();
    const retry = store.claim(KEY)!;
    const retriedSnapshot = store.get(KEY);
    expect(() => store.complete(KEY, retry.lease_token!)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(store.get(KEY)).toEqual(retriedSnapshot);
    expect(store.get(KEY)).toMatchObject({ account_id: snapshot.account_id, parent_folder_id: snapshot.parent_folder_id,
      folder_id: snapshot.folder_id, request_id: snapshot.request_id, share_id: snapshot.share_id, request_hash: snapshot.request_hash });
    expect(db.listShares()).toEqual([]);
  });

  it('allows only one owner across connections and fences all stale mutations', () => {
    const first = reserveAndClaim();
    const secondDb = new UploaderDatabase(join(directory, 'test.sqlite'), clock);
    try {
      const second = new ShareCreationStore(secondDb, clock);
      expect(second.claim(KEY)).toBeUndefined();
      now += SHARE_CREATION_LEASE_MS;
      const next = second.claim(KEY)!;
      expect(next.lease_token).not.toBe(first.lease_token);
      expect(store.saveFolderId(KEY, first.lease_token!, 'stale')).toBeUndefined();
      expect(store.release(KEY, first.lease_token!)).toBe(false);
      expect(store.complete(KEY, first.lease_token!)).toBeUndefined();
      expect(second.saveFolderId(KEY, next.lease_token!, 'child')?.folder_id).toBe('child');
      expect(second.complete(KEY, next.lease_token!)?.folder_id).toBe('child');
      expect(store.complete(KEY, first.lease_token!)).toBeUndefined();
      expect(db.listShares()).toHaveLength(1);
    } finally { secondDb.close(); }
  });
  it('cannot persist a generated ID after its lease expires', () => {
    const claimed = reserveAndClaim();
    now += SHARE_CREATION_LEASE_MS;
    expect(store.saveFolderId(KEY, claimed.lease_token!, 'child')).toBeUndefined();
    expect(store.get(KEY)?.folder_id).toBeNull();
  });
  it('rejects expired tokens even before a replacement worker claims', () => {
    const claimed = ready();
    now += SHARE_CREATION_LEASE_MS;
    expect(store.saveFolderId(KEY, claimed.lease_token!, 'other')).toBeUndefined();
    expect(store.complete(KEY, claimed.lease_token!)).toBeUndefined();
    expect(db.listShares()).toEqual([]);
  });
  it('releases only the matching token and gives a retry a fresh token with the saved folder', () => {
    const claimed = ready();
    expect(store.release(KEY, OTHER_KEY)).toBe(false);
    expect(store.release(KEY, claimed.lease_token!)).toBe(true);
    expect(store.release(KEY, claimed.lease_token!)).toBe(false);
    const retry = store.claim(KEY)!;
    expect(retry.lease_token).not.toBe(claimed.lease_token);
    expect(retry.folder_id).toBe('child');
    expect(store.release(KEY, claimed.lease_token!)).toBe(false);
    expect(store.complete(KEY, retry.lease_token!)?.id).toBe(claimed.share_id);
  });
  it('requires a live lease and a persisted folder before completion', () => {
    store.reserve(input());
    expect(store.complete(KEY, OTHER_KEY)).toBeUndefined();
    const claimed = store.claim(KEY)!;
    expect(store.complete(KEY, claimed.lease_token!)).toBeUndefined();
    expect(store.saveFolderId(KEY, OTHER_KEY, 'child')).toBeUndefined();
    expect(db.listShares()).toEqual([]);
    expect(store.get(KEY)?.state).toBe('pending');
  });
  it('publishes the snapshot once and returns current metadata on completed replay', () => {
    const claimed = ready();
    const share = store.complete(KEY, claimed.lease_token!)!;
    expect(share).toMatchObject({ id: claimed.share_id, slug: claimed.share_slug, folder_id: 'child', title: claimed.title, active: true });
    expect(store.get(KEY)).toMatchObject({ state: 'completed', lease_token: null, lease_expires_at: null });
    expect(store.claim(KEY)).toBeUndefined();
    expect(store.release(KEY, claimed.lease_token!)).toBe(false);
    expect(store.complete(KEY, claimed.lease_token!)).toBeUndefined();
    db.updateShare(share.id, { title: 'Renamed', active: false, passcode_hash: PIN_HASH });
    expect(store.reserve(input()).title).toBe('Ngày hội 2026');
    expect(store.getCompletedShare(KEY)).toEqual(db.getShare(share.id));
    expect(db.listShares()).toHaveLength(1);
  });
  it('rolls back the share insert if the completion update fails, then can recover', () => {
    const claimed = ready();
    const before = store.get(KEY);
    db.connection.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE OF state ON share_creation_requests
      WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'simulated commit failure'); END`);
    expect(() => store.complete(KEY, claimed.lease_token!)).toThrow('simulated commit failure');
    expect(db.getShare(claimed.share_id)).toBeUndefined();
    expect(store.get(KEY)).toEqual(before);
    db.connection.exec('DROP TRIGGER fail_completion');
    expect(store.complete(KEY, claimed.lease_token!)?.folder_id).toBe('child');
  });
  it('keeps a pending reservation unchanged if share insertion fails', () => {
    const claimed = ready();
    db.createShare({ slug: claimed.share_slug, title: 'Collision', folder_id: 'existing' });
    const before = store.get(KEY);
    expect(() => store.complete(KEY, claimed.lease_token!)).toThrow();
    expect(store.get(KEY)).toEqual(before);
    expect(db.getShare(claimed.share_id)).toBeUndefined();
  });
  it('keeps a completed tombstone after deletion and never recreates its share', () => {
    const claimed = ready();
    const share = store.complete(KEY, claimed.lease_token!)!;
    expect(db.deleteShare(share.id)).toBe(true);
    expect(store.reserve(input()).state).toBe('completed');
    expect(() => store.getCompletedShare(KEY)).toThrow('CONFLICT');
    expect(store.claim(KEY)).toBeUndefined();
    expect(store.complete(KEY, claimed.lease_token!)).toBeUndefined();
    expect(db.listShares()).toEqual([]);
    expect(store.get(KEY)?.folder_id).toBe('child');
  });
  it('treats unknown keys as absent without writing', () => {
    expect(store.get(OTHER_KEY)).toBeUndefined();
    expect(store.claim(OTHER_KEY)).toBeUndefined();
    expect(store.saveFolderId(OTHER_KEY, KEY, 'child')).toBeUndefined();
    expect(store.release(OTHER_KEY, KEY)).toBe(false);
    expect(store.complete(OTHER_KEY, KEY)).toBeUndefined();
    expect(store.getCompletedShare(OTHER_KEY)).toBeUndefined();
  });
});

import { createHash, randomUUID } from 'node:crypto';
import {
  MAX_FILE_BYTES, ContractValidationError, createShareRequestSchema, idempotencyKeySchema, parseByteSize, uuidV4Schema,
} from '../shared/contracts.js';
import type { CreateShareRequest } from '../shared/contracts.js';
import { DatabaseConflictError } from './db.js';
import type { ShareRecord, UploaderDatabase } from './db.js';
import { GoogleDriveError } from './google.js';
import { assertAccountOperation } from './drive-registry.js';
import { currentGoogleOAuthClientId } from './google-accounts-store.js';
import type { GoogleAccountRecord } from './google-accounts-store.js';

export interface ShareCreationRequestRecord {
  idempotency_key: string; request_id: string; request_hash: string; account_id: string | null;
  folder_mode: 'auto' | 'manual'; parent_folder_id: string | null;
  folder_id: string | null; folder_name: string | null; title: string;
  passcode_hash: string | null; max_file_bytes: number; expires_at: string | null;
  share_id: string; share_slug: string; state: 'pending' | 'completed';
  lease_token: string | null; lease_expires_at: string | null;
  created_at: string; updated_at: string;
}
export interface ReserveShareCreationInput {
  idempotency_key: string; folder_mode: 'auto' | 'manual'; title: string;
  parent_folder_id?: string | null; folder_id?: string | null; folder_name?: string | null;
  passcode_hash?: string | null; max_file_bytes?: number; expires_at?: string | null;
  request_id?: string; share_id?: string; share_slug?: string;
  /** Omitted selects the active default; null is explicitly env. */
  account_id?: string | null;
}
export const SHARE_CREATION_LEASE_MS = 60_000;

function hashSnapshot(mode: 'auto' | 'manual', title: string, folder: string | null, max: number, expires: string | null, hasPasscode: boolean, account: string | null, legacy = false): string {
  const payload = [mode, title, folder, max, expires, hasPasscode];
  return createHash('sha256').update(JSON.stringify(legacy ? [1, ...payload] : [2, account, ...payload])).digest('hex');
}
/** PIN equality must additionally use verifyPin against the saved salted hash, outside transactions. */
export function shareCreationRequestHash(input: CreateShareRequest, accountId?: string | null): string {
  const parsed = createShareRequestSchema.parse(input);
  const account = canonicalAccount(accountId === undefined ? parsed.accountId ?? null : accountId);
  return hashSnapshot(parsed.folderMode === 'auto' ? 'auto' : 'manual', parsed.title,
    parsed.folderMode === 'auto' ? null : parsed.folderId,
    parsed.maxFileBytes ?? MAX_FILE_BYTES, parsed.expiresAt ?? null, parsed.passcode !== undefined, account);
}
/** Only historical env rows may replay the v3/v1 hash. Never rewrite their hash or PIN. */
export function matchesShareCreationRequest(record: ShareCreationRequestRecord, input: CreateShareRequest): boolean {
  const parsed = createShareRequestSchema.parse(input);
  if (parsed.accountId !== undefined && canonicalAccount(parsed.accountId) !== record.account_id) return false;
  return record.request_hash === shareCreationRequestHash(parsed, record.account_id)
    || (record.account_id === null && record.request_hash === hashSnapshot(
      parsed.folderMode === 'auto' ? 'auto' : 'manual', parsed.title, parsed.folderMode === 'auto' ? null : parsed.folderId,
      parsed.maxFileBytes ?? MAX_FILE_BYTES, parsed.expiresAt ?? null, parsed.passcode !== undefined, null, true));
}
function canonicalAccount(value: string | null): string | null {
  return value === null || value === 'env' ? null : uuidV4Schema.parse(value);
}
function folderId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/u.test(value)) throw new TypeError('Invalid folder ID');
  return value;
}
function timestamp(value: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new TypeError('Invalid UTC timestamp');
  return value;
}

/** Durable snapshots only: no generic patch/delete API and no network/async work in transactions. */
export class ShareCreationStore {
  constructor(private readonly db: UploaderDatabase, private readonly clock: () => Date = () => new Date(),
    private readonly resolveClientId: () => string | undefined = () => currentGoogleOAuthClientId(db)) {}

  get(key: string): ShareCreationRequestRecord | undefined {
    return this.db.connection.prepare('SELECT * FROM share_creation_requests WHERE idempotency_key = ?')
      .get(idempotencyKeySchema.parse(key)) as ShareCreationRequestRecord | undefined;
  }

  /** Existing reservations retain their root, IDs, salted PIN hash and all creation metadata. */
  reserve(input: ReserveShareCreationInput, envConfigured = true): ShareCreationRequestRecord {
    const allowed = ['idempotency_key', 'folder_mode', 'title', 'parent_folder_id', 'folder_id', 'folder_name',
      'passcode_hash', 'max_file_bytes', 'expires_at', 'request_id', 'share_id', 'share_slug', 'account_id'];
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== 'string' || !allowed.includes(key)) throw new TypeError('Unknown reservation field');
    }
    const key = idempotencyKeySchema.parse(input.idempotency_key);
    const auto = input.folder_mode === 'auto';
    if (!auto && input.folder_mode !== 'manual') throw new TypeError('Invalid folder mode');
    const parsed = createShareRequestSchema.parse(auto
      ? { folderMode: 'auto', title: input.title }
      : { folderMode: 'manual', title: input.title, folderId: input.folder_id });
    const envRoot = input.parent_folder_id == null ? null : folderId(input.parent_folder_id);
    const folder = auto ? null : folderId(input.folder_id);
    const explicitAccount = input.account_id === undefined ? undefined : canonicalAccount(input.account_id);
    const name = auto ? parsed.title : null;
    if ((auto && input.folder_id != null) || (!auto && input.parent_folder_id != null)
      || (input.folder_name != null && input.folder_name !== name)) throw new TypeError('Invalid destination snapshot');
    const max = parseByteSize(input.max_file_bytes ?? MAX_FILE_BYTES, 'max_file_bytes');
    const expires = input.expires_at == null ? null : timestamp(input.expires_at);
    const pin = input.passcode_hash ?? null;
    if (pin !== null && (typeof pin !== 'string' || !/^scrypt\$16384\$8\$1\$[a-f0-9]{32}\$[a-f0-9]{128}$/u.test(pin))) {
      throw new TypeError('Invalid passcode hash');
    }
    const requestId = uuidV4Schema.parse(input.request_id ?? randomUUID());
    const shareId = uuidV4Schema.parse(input.share_id ?? randomUUID());
    const slug = input.share_slug ?? randomUUID();
    if (typeof slug !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(slug)) throw new TypeError('Invalid share slug');
    const hashFor = (account: string | null, legacy = false) => hashSnapshot(input.folder_mode, parsed.title, folder, max, expires, pin !== null, account, legacy);
    return this.db.transaction(() => {
      const existing = this.get(key);
      if (existing) {
        if ((explicitAccount !== undefined && explicitAccount !== existing.account_id)
          || (existing.request_hash !== hashFor(existing.account_id)
            && !(existing.account_id === null && existing.request_hash === hashFor(null, true)))) throw new DatabaseConflictError('CONFLICT');
        // Do not compare salted hashes. The service verifies the supplied PIN before claiming/replaying.
        return existing;
      }
      // Resolve default and root under the same write lock as the reservation. Neither
      // current defaults nor a reconnect may replace this destination on a retry.
      const defaultRow = explicitAccount === undefined
        ? this.db.connection.prepare("SELECT id FROM google_accounts WHERE is_default = 1 AND status = 'active' AND disabled = 0").get() as { id: string } | undefined
        : undefined;
      const account = explicitAccount === undefined ? defaultRow?.id ?? null : explicitAccount;
      let parent = auto ? envRoot : null;
      if (account !== null) {
        const row = this.db.connection.prepare('SELECT status,disabled,root_folder_id FROM google_accounts WHERE id = ?').get(account) as
          (Pick<GoogleAccountRecord, 'status' | 'root_folder_id'> & { disabled: number }) | undefined;
        if (!row) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
        assertAccountOperation(row.status, 'create', row.disabled !== 0);
        if (!auto) throw new ContractValidationError('folderMode');
        parent = folderId(row.root_folder_id);
      } else if (!envConfigured || (auto && parent === null)) {
        throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
      }
      const hash = hashFor(account);
      const now = this.clock().toISOString();
      this.db.connection.prepare(`INSERT INTO share_creation_requests
        (idempotency_key,request_id,request_hash,folder_mode,parent_folder_id,folder_id,folder_name,title,
         passcode_hash,max_file_bytes,expires_at,share_id,share_slug,state,created_at,updated_at,account_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`)
        .run(key, requestId, hash, input.folder_mode, parent, folder, name, parsed.title, pin, max, expires, shareId, slug, now, now, account);
      return this.get(key)!;
    });
  }

  /** Each successful claim receives a fresh fencing token, even after expiry in the same process. */
  claim(key: string): ShareCreationRequestRecord | undefined {
    key = idempotencyKeySchema.parse(key);
    return this.db.transaction(() => {
      const now = this.clock();
      const iso = now.toISOString();
      const result = this.db.connection.prepare(`UPDATE share_creation_requests
        SET lease_token = ?, lease_expires_at = ?, updated_at = ?
        WHERE idempotency_key = ? AND state = 'pending' AND (lease_token IS NULL OR lease_expires_at <= ?)`)
        .run(randomUUID(), new Date(now.getTime() + SHARE_CREATION_LEASE_MS).toISOString(), iso, key, iso);
      return result.changes === 1 ? this.get(key) : undefined;
    });
  }

  /** An allocated auto ID must be saved successfully before any Drive POST. Never replaces a saved ID. */
  saveFolderId(key: string, token: string, id: string): ShareCreationRequestRecord | undefined {
    key = idempotencyKeySchema.parse(key);
    uuidV4Schema.parse(token);
    folderId(id);
    return this.db.transaction(() => {
      const now = this.clock().toISOString();
      const result = this.db.connection.prepare(`UPDATE share_creation_requests SET folder_id = ?, updated_at = ?
        WHERE idempotency_key = ? AND state = 'pending' AND folder_mode = 'auto' AND folder_id IS NULL
        AND lease_token = ? AND lease_expires_at > ?`).run(id, now, key, token, now);
      return result.changes === 1 ? this.get(key) : undefined;
    });
  }

  release(key: string, token: string): boolean {
    key = idempotencyKeySchema.parse(key);
    uuidV4Schema.parse(token);
    return this.db.connection.prepare(`UPDATE share_creation_requests
      SET lease_token = NULL, lease_expires_at = NULL, updated_at = ?
      WHERE idempotency_key = ? AND state = 'pending' AND lease_token = ?`)
      .run(this.clock().toISOString(), key, token).changes === 1;
  }

  /** Caller must have verified Drive and PIN. Inserts exclusively from the durable snapshot. */
  complete(key: string, token: string): ShareRecord | undefined {
    key = idempotencyKeySchema.parse(key);
    uuidV4Schema.parse(token);
    return this.db.transaction(() => {
      const now = this.clock().toISOString();
      const record = this.get(key);
      if (!record || record.state !== 'pending' || record.lease_token !== token
        || record.lease_expires_at === null || record.lease_expires_at <= now || record.folder_id === null) return undefined;
      if (record.account_id !== null) {
        // Google ran outside the lock. Recheck the saved account, never the current default.
        const account = this.db.connection.prepare('SELECT status,disabled,oauth_client_id FROM google_accounts WHERE id = ?')
          .get(record.account_id) as (Pick<GoogleAccountRecord, 'status' | 'oauth_client_id'> & { disabled: number }) | undefined;
        if (!account || account.oauth_client_id !== this.resolveClientId()) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
        assertAccountOperation(account.status, 'create', account.disabled !== 0);
      }
      // ponytail: rejected completion may leave an empty Drive folder; retain the snapshot, never delete/retarget it.
      const share = this.db.createShare({
        id: record.share_id, slug: record.share_slug, title: record.title, folder_id: record.folder_id,
        passcode_hash: record.passcode_hash, max_file_bytes: record.max_file_bytes, expires_at: record.expires_at,
      });
      this.db.connection.prepare('UPDATE shares SET account_id = ? WHERE id = ?').run(record.account_id, share.id);
      const result = this.db.connection.prepare(`UPDATE share_creation_requests
        SET state = 'completed', lease_token = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE idempotency_key = ? AND state = 'pending' AND lease_token = ? AND lease_expires_at > ?`)
        .run(now, key, token, now);
      if (result.changes !== 1) throw new DatabaseConflictError('CONFLICT');
      return this.db.getShare(share.id)!;
    });
  }

  /** Completed records are permanent tombstones; replay returns current metadata, never recreates. */
  getCompletedShare(key: string): ShareRecord | undefined {
    return this.db.transaction(() => {
      const record = this.get(key);
      if (!record || record.state !== 'completed') return undefined;
      const share = this.db.getShare(record.share_id);
      if (!share) throw new DatabaseConflictError('CONFLICT');
      return share;
    });
  }
}

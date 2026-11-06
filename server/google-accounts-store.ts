import { randomUUID, timingSafeEqual } from 'node:crypto';
import { updateGoogleAccountRequestSchema, uuidV4Schema } from '../shared/contracts.js';
import type { GoogleAccountDto, GoogleAccountStatus, GoogleClientResponse, UpdateGoogleAccountRequest } from '../shared/contracts.js';
import type { UploaderDatabase } from './db.js';
import type { EncryptedSecret, SecretCipher } from './secret-cipher.js';

export const GOOGLE_ACCOUNT_LIMIT = 10;
export const GOOGLE_OAUTH_STATE_LIMIT = 5;
export const GOOGLE_OAUTH_STATE_TTL_MS = 10 * 60_000;
export class GoogleAccountsStoreError extends Error {
  constructor(readonly code: 'ACCOUNT_LIMIT_REACHED' | 'ACCOUNT_IN_USE' | 'CAPACITY_EXCEEDED' | 'NOT_FOUND'
    | 'CONFLICT' | 'DRIVE_AUTH_UNAVAILABLE' | 'OAUTH_CLIENT_FROM_ENV' | 'OAUTH_STATE_INVALID') {
    super(code);
    this.name = 'GoogleAccountsStoreError';
  }
}
export interface GoogleAccountRecord {
  id: string; email: string; display_name: string; permission_id: string; oauth_client_id: string;
  root_folder_id: string; root_folder_request_id: string; status: Exclude<GoogleAccountStatus, 'disabled'> | 'deleted';
  disabled: boolean; is_default: boolean; created_at: string; updated_at: string;
}
export interface GoogleAccountConnectionInput {
  email: string; displayName: string; permissionId: string; oauthClientId: string; refreshToken: string;
  /** Allocated outside SQLite, before the root POST. Ignored for an existing permission ID. */
  rootFolderId: string;
}
export interface GoogleOAuthClient { clientId: string; clientSecret: string }
export interface GoogleAccountsStoreOptions {
  envAccountConfigured?: boolean;
  /** Only a complete env pair takes precedence; legacy Desktop credentials are not Web credentials. */
  envWebClient?: Partial<GoogleOAuthClient>;
  clock?: () => Date;
}
const ACCOUNT_COLUMNS = 'id,email,display_name,permission_id,oauth_client_id,root_folder_id,root_folder_request_id,status,disabled,is_default,created_at,updated_at';
/** Credential-free lookup for admission checks inside the caller's write transaction. */
export function currentGoogleOAuthClientId(db: UploaderDatabase, envClientId?: string): string | undefined {
  if (envClientId !== undefined) return envClientId;
  return (db.connection.prepare('SELECT client_id FROM google_oauth_client WHERE id=1').get() as { client_id: string } | undefined)?.client_id;
}
function text(value: unknown, max = 2048): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new TypeError('Invalid Google store input');
  return value;
}
function hash(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) throw new TypeError('Invalid OAuth hash');
  return value;
}
function keys(value: object, allowed: string[]): void {
  if (!value || typeof value !== 'object' || Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key))) throw new TypeError('Invalid Google store input');
}

/** All locks are short, synchronous IMMEDIATE transactions. No Google calls belong in this store. */
export class GoogleAccountsStore {
  private readonly clock: () => Date;
  private readonly envClient: GoogleOAuthClient | undefined;
  private readonly envAccountConfigured: boolean;
  constructor(private readonly db: UploaderDatabase, private readonly cipher: SecretCipher, options: GoogleAccountsStoreOptions = {}) {
    this.clock = options.clock ?? (() => new Date());
    this.envAccountConfigured = options.envAccountConfigured === true;
    if (options.envWebClient?.clientId && options.envWebClient.clientSecret) {
      this.envClient = { clientId: text(options.envWebClient.clientId), clientSecret: text(options.envWebClient.clientSecret, 16_384) };
    }
  }
  private readonly accountInvalidators = new Set<() => void>();
  /** Local cache eviction is advisory; every registry resolve must still read SQLite. */
  onAccountsChanged(invalidate: () => void): void { this.accountInvalidators.add(invalidate); }
  private mutateAccounts<T>(mutate: () => T): T {
    const result = this.db.transaction(mutate);
    for (const invalidate of this.accountInvalidators) invalidate();
    return result;
  }
  /** updated_at is the durable cache revision, even with a frozen or backwards wall clock. */
  private revision(previous?: string): string {
    return new Date(Math.max(this.clock().getTime(), previous === undefined ? 0 : Date.parse(previous) + 1)).toISOString();
  }
  getAccount(id: string): GoogleAccountRecord | undefined {
    const row = this.db.connection.prepare(`SELECT ${ACCOUNT_COLUMNS} FROM google_accounts WHERE id = ?`).get(uuidV4Schema.parse(id)) as
      (Omit<GoogleAccountRecord, 'is_default' | 'disabled'> & { is_default: number; disabled: number }) | undefined;
    if (!row) return undefined;
    return { id: row.id, email: row.email, display_name: row.display_name, permission_id: row.permission_id,
      oauth_client_id: row.oauth_client_id, root_folder_id: row.root_folder_id, root_folder_request_id: row.root_folder_request_id,
      status: row.status, disabled: row.disabled === 1, is_default: row.is_default === 1, created_at: row.created_at, updated_at: row.updated_at };
  }
  private liveAccount(id: string): GoogleAccountRecord {
    const row = this.getAccount(id);
    if (!row || row.status === 'deleted') throw new GoogleAccountsStoreError('NOT_FOUND');
    return row;
  }
  accountCount(): number {
    return (this.db.connection.prepare("SELECT count(*) AS count FROM google_accounts WHERE status != 'deleted'").get() as { count: number }).count;
  }
  /** Public projection: never spread a DB/credential record into a response. Quota belongs to the status cache. */
  listAccounts(): GoogleAccountDto[] {
    const rows = this.db.connection.prepare(`SELECT a.id,a.email,a.display_name,a.status,a.disabled,a.is_default,a.root_folder_id,
      (SELECT count(*) FROM shares s WHERE s.account_id = a.id) AS share_count
      FROM google_accounts a WHERE a.status != 'deleted' ORDER BY a.created_at,a.id`).all() as {
        id: string; email: string; display_name: string; status: GoogleAccountDto['status']; disabled: number; is_default: number; root_folder_id: string; share_count: number;
      }[];
    return rows.map((row) => ({ id: row.id, email: row.email, displayName: row.display_name, status: row.disabled === 1 && row.status === 'active' ? 'disabled' : row.status,
      isDefault: row.is_default === 1, rootFolderId: row.root_folder_id, shareCount: row.share_count, quota: null }));
  }
  getDefaultAccountId(): string | null {
    const row = this.db.connection.prepare("SELECT id FROM google_accounts WHERE is_default = 1 AND status = 'active' AND disabled = 0").get() as { id: string } | undefined;
    return row?.id ?? (this.envAccountConfigured ? 'env' : null);
  }
  private clearDefault(): void {
    const rows = this.db.connection.prepare('SELECT id,updated_at FROM google_accounts WHERE is_default = 1').all() as { id: string; updated_at: string }[];
    for (const row of rows) this.db.connection.prepare('UPDATE google_accounts SET is_default = 0,updated_at = ? WHERE id = ?')
      .run(this.revision(row.updated_at), row.id);
  }
  setDefault(id: string): void {
    this.mutateAccounts(() => {
      const row = id === 'env' ? undefined : this.liveAccount(id);
      if (id === 'env' ? !this.envAccountConfigured : row?.status !== 'active' || row?.disabled) throw new GoogleAccountsStoreError('DRIVE_AUTH_UNAVAILABLE');
      this.clearDefault();
      if (row) this.db.connection.prepare('UPDATE google_accounts SET is_default = 1,updated_at = ? WHERE id = ?')
        .run(this.revision(this.getAccount(row.id)!.updated_at), row.id);
    });
  }
  /** Reconnection never revokes the old grant. Existing root identity survives deletion and failed provisioning. */
  upsertAccount(input: GoogleAccountConnectionInput): GoogleAccountRecord {
    keys(input, ['email', 'displayName', 'permissionId', 'oauthClientId', 'refreshToken', 'rootFolderId']);
    const email = text(input.email, 320), name = text(input.displayName, 256), permission = text(input.permissionId, 256);
    const client = text(input.oauthClientId), token = text(input.refreshToken, 16_384);
    if (typeof input.rootFolderId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/u.test(input.rootFolderId)) throw new TypeError('Invalid root folder ID');
    return this.mutateAccounts(() => {
      const found = this.db.connection.prepare('SELECT id FROM google_accounts WHERE permission_id = ?').get(permission) as { id: string } | undefined;
      const old = found ? this.getAccount(found.id)! : undefined;
      if ((!old || old.status === 'deleted') && this.accountCount() >= GOOGLE_ACCOUNT_LIMIT) throw new GoogleAccountsStoreError('ACCOUNT_LIMIT_REACHED');
      const id = old?.id ?? randomUUID(), encrypted = this.cipher.encrypt(token, ['google-account', id]);
      const now = this.revision(old?.updated_at);
      if (old) {
        const status = old.status === 'provisioning' || old.status === 'deleted' ? 'provisioning' : 'active';
        this.db.connection.prepare(`UPDATE google_accounts SET email=?,display_name=?,oauth_client_id=?,token_ciphertext=?,token_iv=?,token_tag=?,key_version=?,
          status=?,is_default=?,updated_at=? WHERE id=?`)
          .run(email, name, client, encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.keyVersion, status, status === 'active' ? Number(old.is_default) : 0, now, id);
      } else {
        this.db.connection.prepare(`INSERT INTO google_accounts
          (id,email,display_name,permission_id,oauth_client_id,root_folder_id,root_folder_request_id,token_ciphertext,token_iv,token_tag,key_version,status,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,'provisioning',?,?)`)
          .run(id, email, name, permission, client, input.rootFolderId, randomUUID(), encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.keyVersion, now, now);
      }
      return this.getAccount(id)!;
    });
  }
  /** Fence a late root POST completion against reconnect, client changes, or deletion. */
  activateAccount(id: string, expectedRevision: string): GoogleAccountRecord {
    return this.mutateAccounts(() => {
      const row = this.liveAccount(id);
      if (row.updated_at !== expectedRevision || row.status !== 'provisioning') throw new GoogleAccountsStoreError('CONFLICT');
      const makeDefault = !row.disabled && !this.envAccountConfigured && this.getDefaultAccountId() === null;
      this.db.connection.prepare("UPDATE google_accounts SET status='active',is_default=?,updated_at=? WHERE id=?")
        .run(makeDefault ? 1 : 0, this.revision(row.updated_at), row.id);
      return this.getAccount(id)!;
    });
  }
  updateAccount(id: string, patch: UpdateGoogleAccountRequest): GoogleAccountRecord {
    const parsed = updateGoogleAccountRequestSchema.parse(patch);
    return this.mutateAccounts(() => {
      const row = this.liveAccount(id);
      if (parsed.disabled !== undefined) {
        this.db.connection.prepare('UPDATE google_accounts SET disabled=?,is_default=?,updated_at=? WHERE id=?')
          .run(Number(parsed.disabled), parsed.disabled ? 0 : Number(row.is_default), this.revision(row.updated_at), id);
      }
      if (parsed.isDefault) this.setDefault(id);
      return this.getAccount(id)!;
    });
  }
  markNeedsReauth(id: string, expectedRevision: string): boolean {
    return this.mutateAccounts(() => {
      const row = this.getAccount(id);
      if (!row || row.status !== 'active' || row.updated_at !== expectedRevision) return false;
      this.db.connection.prepare("UPDATE google_accounts SET status='needs_reauth',is_default=0,updated_at=? WHERE id=?")
        .run(this.revision(row.updated_at), id);
      return true;
    });
  }
  /** Internal-only credential boundary. Disabled accounts still support verification of existing uploads. */
  getAccountCredentials(id: string): { refreshToken: string; oauthClientId: string } {
    // One snapshot prevents combining a pre-reconnect client ID with a post-reconnect token.
    const result = this.db.transaction(() => {
      const row = this.liveAccount(id);
      const secret = this.db.connection.prepare('SELECT token_ciphertext AS ciphertext,token_iv AS iv,token_tag AS tag,key_version AS keyVersion FROM google_accounts WHERE id=?').get(id) as EncryptedSecret;
      try { return { refreshToken: this.cipher.decrypt(secret, ['google-account', id]), oauthClientId: row.oauth_client_id }; }
      catch {
        this.markNeedsReauth(id, row.updated_at);
        return undefined;
      }
    });
    // Throw after commit so the reauth transition is not rolled back with the read failure.
    if (!result) throw new GoogleAccountsStoreError('DRIVE_AUTH_UNAVAILABLE');
    return result;
  }
  /** Return the token only to the server caller, which revokes best-effort AFTER this transaction commits. */
  deleteAccount(id: string): { refreshToken: string | null } {
    return this.mutateAccounts(() => {
      const row = this.liveAccount(id);
      // Released/expired requests keep their snapshot, but complete() rechecks deletion before publishing.
      const used = this.db.connection.prepare(`SELECT 1 FROM shares WHERE account_id=?
        UNION ALL SELECT 1 FROM uploads WHERE account_id=? AND status NOT IN ('completed','cancelled','expired','failed')
        UNION ALL SELECT 1 FROM share_creation_requests WHERE account_id=? AND state='pending'
          AND lease_token IS NOT NULL AND lease_expires_at > ? LIMIT 1`).get(id, id, id, this.clock().toISOString());
      if (used) throw new GoogleAccountsStoreError('ACCOUNT_IN_USE');
      let refreshToken: string | null = null;
      try { refreshToken = this.getAccountCredentials(id).refreshToken; } catch { /* A lost key must not prevent purging credentials. */ }
      this.db.connection.prepare(`UPDATE google_accounts SET status='deleted',is_default=0,token_ciphertext=NULL,token_iv=NULL,token_tag=NULL,key_version=NULL,updated_at=? WHERE id=?`)
        .run(this.revision(this.getAccount(row.id)!.updated_at), id);
      return { refreshToken };
    });
  }
  /** Credential-free resolver; call inside admission's transaction to read the latest DB client. */
  getClientId(): string | undefined {
    return currentGoogleOAuthClientId(this.db, this.envClient?.clientId);
  }
  getClient(): (GoogleOAuthClient & { source: 'env' | 'db'; updatedAt: string | null }) | undefined {
    if (this.envClient) return { clientId: this.envClient.clientId, clientSecret: this.envClient.clientSecret, source: 'env', updatedAt: null };
    const row = this.db.connection.prepare('SELECT client_id,secret_ciphertext AS ciphertext,secret_iv AS iv,secret_tag AS tag,key_version AS keyVersion,updated_at FROM google_oauth_client WHERE id=1').get() as
      (EncryptedSecret & { client_id: string; updated_at: string }) | undefined;
    if (!row) return undefined;
    try { return { clientId: row.client_id, clientSecret: this.cipher.decrypt(row, ['google-oauth-client']), source: 'db', updatedAt: row.updated_at }; }
    catch { throw new GoogleAccountsStoreError('DRIVE_AUTH_UNAVAILABLE'); }
  }
  getClientResponse(redirectUri: string): GoogleClientResponse {
    // A broken encryption key still permits setup UI to replace the stored client.
    const client = this.envClient ? { client_id: this.envClient.clientId } : this.db.connection.prepare('SELECT client_id FROM google_oauth_client WHERE id=1').get() as { client_id: string } | undefined;
    return { configured: client !== undefined, source: client ? (this.envClient ? 'env' : 'db') : null,
      clientIdHint: client ? `${client.client_id.slice(0, 6)}…` : null, redirectUri };
  }
  saveClient(input: GoogleOAuthClient): void {
    keys(input, ['clientId', 'clientSecret']);
    const id = text(input.clientId), secret = text(input.clientSecret, 16_384);
    if (this.envClient) throw new GoogleAccountsStoreError('OAUTH_CLIENT_FROM_ENV');
    const encrypted = this.cipher.encrypt(secret, ['google-oauth-client']);
    this.mutateAccounts(() => {
      const old = this.db.connection.prepare('SELECT client_id,updated_at FROM google_oauth_client WHERE id=1').get() as { client_id: string; updated_at: string } | undefined;
      this.db.connection.prepare(`INSERT INTO google_oauth_client (id,client_id,secret_ciphertext,secret_iv,secret_tag,key_version,updated_at) VALUES (1,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET client_id=excluded.client_id,secret_ciphertext=excluded.secret_ciphertext,secret_iv=excluded.secret_iv,secret_tag=excluded.secret_tag,key_version=excluded.key_version,updated_at=excluded.updated_at`)
        .run(id, encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.keyVersion, this.revision(old?.updated_at));
      const accounts = this.db.connection.prepare(`SELECT id,updated_at FROM google_accounts WHERE status != 'deleted' AND oauth_client_id != ?`).all(id) as { id: string; updated_at: string }[];
      for (const row of accounts) this.db.connection.prepare("UPDATE google_accounts SET status=CASE WHEN status='active' THEN 'needs_reauth' ELSE status END,is_default=0,updated_at=? WHERE id=?")
        .run(this.revision(row.updated_at), row.id);
    });
  }
  pruneStates(): number {
    return this.db.transaction(() => this.db.connection.prepare('DELETE FROM google_oauth_states WHERE expires_at <= ?').run(this.clock().toISOString()).changes);
  }
  createState(input: { stateHash: string; nonceHash: string; verifier: string }): void {
    keys(input, ['stateHash', 'nonceHash', 'verifier']);
    const state = hash(input.stateHash), nonce = hash(input.nonceHash), verifier = text(input.verifier, 128);
    if (!/^[A-Za-z0-9._~-]{43,128}$/u.test(verifier)) throw new TypeError('Invalid PKCE verifier');
    const encrypted = this.cipher.encrypt(verifier, ['google-oauth-state', state]);
    const error = this.db.transaction(() => {
      const now = this.clock();
      this.db.connection.prepare('DELETE FROM google_oauth_states WHERE expires_at <= ?').run(now.toISOString());
      if (this.accountCount() >= GOOGLE_ACCOUNT_LIMIT) return 'ACCOUNT_LIMIT_REACHED' as const;
      const count = (this.db.connection.prepare('SELECT count(*) AS count FROM google_oauth_states').get() as { count: number }).count;
      if (count >= GOOGLE_OAUTH_STATE_LIMIT) return 'CAPACITY_EXCEEDED' as const;
      this.db.connection.prepare(`INSERT INTO google_oauth_states (state_hash,nonce_hash,verifier_ciphertext,verifier_iv,verifier_tag,key_version,expires_at) VALUES (?,?,?,?,?,?,?)`)
        .run(state, nonce, encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.keyVersion, new Date(now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS).toISOString());
      return undefined;
    });
    if (error) throw new GoogleAccountsStoreError(error);
  }
  /** Delete even for an expired/mismatched nonce. Validation and decryption happen after the atomic burn. */
  consumeState(stateHash: string, nonceHash?: string): { verifier: string } {
    const state = hash(stateHash);
    const row = this.db.transaction(() => this.db.connection.prepare(`DELETE FROM google_oauth_states WHERE state_hash=?
      RETURNING nonce_hash,verifier_ciphertext AS ciphertext,verifier_iv AS iv,verifier_tag AS tag,key_version AS keyVersion,expires_at`).get(state)) as
      (EncryptedSecret & { nonce_hash: string; expires_at: string }) | undefined;
    try {
      if (!row || row.expires_at <= this.clock().toISOString() || !nonceHash || !timingSafeEqual(Buffer.from(row.nonce_hash, 'hex'), Buffer.from(hash(nonceHash), 'hex'))) throw new Error();
      return { verifier: this.cipher.decrypt(row, ['google-oauth-state', state]) };
    } catch { throw new GoogleAccountsStoreError('OAUTH_STATE_INVALID'); }
  }
}

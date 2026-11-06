import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ALLOWED_MIME_TYPES, ERROR_CODES, MAX_FILE_BYTES, UPLOAD_STATUSES, normalizeFileName, parseByteSize, uuidV4Schema } from '../shared/contracts.js';
import type { ErrorCode, UploadStatus } from '../shared/contracts.js';

export interface ShareRecord {
  id: string; slug: string; title: string; folder_id: string;
  /** Legacy in-memory callers may omit this; persisted NULL always means env. */
  account_id?: string | null;
  passcode_hash: string | null; max_file_bytes: number; expires_at: string | null;
  created_at: string; active: boolean;
}
export interface UploadRecord {
  id: string; share_id: string | null; member_id: string | null; sender_id: string | null;
  account_id: string | null; folder_id: string | null;
  idempotency_key: string; request_hash: string; drive_file_id: string | null;
  uploader_name: string; file_name: string; file_size: number; mime_type: string;
  status: UploadStatus; google_offset: number; reserved_bytes: number;
  session_ciphertext: string | null; session_iv: string | null; session_tag: string | null;
  key_version: number | null; lease_expires_at: string; created_at: string;
  updated_at: string; completed_at: string | null; last_error_code: ErrorCode | null;
}
export interface CreateShareInput {
  id?: string; slug?: string; title: string; folder_id: string;
  passcode_hash?: string | null; max_file_bytes?: number;
  expires_at?: string | null; active?: boolean;
}
export type UpdateShareInput = Partial<Pick<ShareRecord, 'title' | 'passcode_hash' | 'max_file_bytes' | 'expires_at' | 'active'>>;
export interface CreateUploadInput {
  id?: string; share_id?: string | null; member_id?: string | null; sender_id?: string | null;
  idempotency_key: string; uploader_name: string; file_name: string;
  file_size: number; mime_type: string; drive_file_id?: string | null;
}
export interface AdmissionLimits {
  maxActive?: number; maxActivePerMember?: number; maxActivePerSender?: number;
  maxActivePerShare?: number; availableBytes?: number;
}
export interface UploadPatch {
  drive_file_id?: string;
  google_offset?: number;
  last_error_code?: ErrorCode | null;
  session_ciphertext?: string;
  session_iv?: string;
  session_tag?: string;
  key_version?: number;
}
export class DatabaseConflictError extends Error {
  constructor(readonly code: 'CONFLICT' | 'CAPACITY_EXCEEDED' | 'SHARE_EXPIRED' | 'SHARE_INACTIVE' | 'AUTH_REQUIRED' | 'NOT_FOUND') {
    super(code);
    this.name = 'DatabaseConflictError';
  }
}
/** Local admission deadlines do not revoke a capability already issued by Google. */
export const UPLOAD_CANCEL_TIMEOUT_MS = 15 * 60_000;
export function reservationExpired(upload: UploadRecord, now: Date): boolean {
  return upload.lease_expires_at <= now.toISOString()
    || (upload.status === 'cancel_requested' && Date.parse(upload.updated_at) + UPLOAD_CANCEL_TIMEOUT_MS <= now.getTime());
}
const TERMINAL = new Set<UploadStatus>(['completed', 'cancelled', 'expired', 'failed']);
const TRANSITIONS: Record<UploadStatus, readonly UploadStatus[]> = {
  allocating: ['initiating', 'retryable_error', 'cancel_requested', 'failed', 'expired'],
  initiating: ['ready', 'verifying', 'retryable_error', 'cancel_requested', 'failed', 'expired'],
  ready: ['verifying', 'retryable_error', 'cancel_requested', 'failed', 'expired'],
  verifying: ['completed', 'ready', 'retryable_error', 'cancel_requested', 'failed', 'expired'],
  retryable_error: ['initiating', 'ready', 'verifying', 'cancel_requested', 'failed', 'expired'],
  cancel_requested: ['cancelled', 'completed', 'failed', 'expired'],
  completed: [], cancelled: [], expired: [], failed: [],
};
function nonempty(value: string, field: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new TypeError(`Invalid ${field}`);
  return value;
}
function utc(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new TypeError('Invalid UTC timestamp');
  return value;
}
function strictKeys(value: object, keys: readonly string[]): void {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) throw new TypeError('Unknown database field');
  }
}
function schemaSql(version: 1 | 2 | 3 | 4): string {
  // Source execution uses adjacent files; bundled deployments keep server/schema*.sql.
  const file = version === 1 ? 'schema.sql' : `schema-v${version}.sql`;
  const adjacent = new URL(`./${file}`, import.meta.url);
  try { return readFileSync(adjacent, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return readFileSync(resolve('server', file), 'utf8');
  }
}

export class UploaderDatabase {
  readonly connection: Database.Database;
  constructor(path = ':memory:', private readonly clock: () => Date = () => new Date()) {
    this.connection = new Database(path);
    try {
      this.connection.pragma('foreign_keys = ON');
      this.connection.pragma('busy_timeout = 5000');
      this.connection.pragma('journal_mode = WAL');
      this.migrate();
    } catch (error) { this.connection.close(); throw error; }
  }
  close(): void { this.connection.close(); }
  private now(): string { return this.clock().toISOString(); }
  /** Synchronous only. SQLite locks must never be held across Google/network awaits. */
  transaction<T>(work: () => T): T {
    return this.connection.transaction(() => {
      const result = work();
      if (result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result) {
        throw new TypeError('Database transactions must be synchronous');
      }
      return result;
    }).immediate();
  }
  migrate(): void {
    this.transaction(() => {
      this.connection.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
      const versions = this.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[];
      if (versions.some(({ version }, index) => version !== index + 1 || (version !== 1 && version !== 2 && version !== 3 && version !== 4))) throw new Error('Unsupported database schema version');
      for (const version of [1, 2, 3, 4] as const) {
        if (versions.some((applied) => applied.version === version)) continue;
        this.connection.exec(schemaSql(version));
        this.connection.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(version, this.now());
      }
    });
  }
  private share(row: unknown): ShareRecord | undefined {
    if (!row) return undefined;
    const record = row as Omit<ShareRecord, 'active'> & { active: number };
    return { ...record, active: record.active === 1 };
  }
  getShare(id: string): ShareRecord | undefined {
    return this.share(this.connection.prepare('SELECT * FROM shares WHERE id = ?').get(id));
  }
  getShareBySlug(slug: string): ShareRecord | undefined {
    return this.share(this.connection.prepare('SELECT * FROM shares WHERE slug = ?').get(slug));
  }
  listShares(limit = 100, offset = 0): ShareRecord[] {
    this.pagination(limit, offset);
    return this.connection.prepare('SELECT * FROM shares ORDER BY created_at DESC, id LIMIT ? OFFSET ?').all(limit, offset).map((row) => this.share(row)!);
  }
  createShare(input: CreateShareInput): ShareRecord {
    strictKeys(input, ['id', 'slug', 'title', 'folder_id', 'passcode_hash', 'max_file_bytes', 'expires_at', 'active']);
    const id = nonempty(input.id ?? randomUUID(), 'id');
    const slug = input.slug ?? randomUUID();
    if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(slug)) throw new TypeError('Invalid slug');
    const title = nonempty(input.title, 'title', 200).trim();
    const folder = nonempty(input.folder_id, 'folder_id');
    if (!/^[a-zA-Z0-9_-]+$/u.test(folder)) throw new TypeError('Invalid folder_id');
    const max = parseByteSize(input.max_file_bytes ?? MAX_FILE_BYTES, 'max_file_bytes');
    if (input.active !== undefined && typeof input.active !== 'boolean') throw new TypeError('Invalid active');
    const expires = input.expires_at == null ? null : utc(input.expires_at);
    const hash = input.passcode_hash == null ? null : nonempty(input.passcode_hash, 'passcode_hash', 2048);
    this.connection.prepare('INSERT INTO shares (id,slug,title,folder_id,passcode_hash,max_file_bytes,expires_at,created_at,active) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, slug, title, folder, hash, max, expires, this.now(), input.active === false ? 0 : 1);
    return this.getShare(id)!;
  }
  updateShare(id: string, patch: UpdateShareInput): ShareRecord | undefined {
    strictKeys(patch, ['title', 'passcode_hash', 'max_file_bytes', 'expires_at', 'active']);
    const changes: Record<string, string | number | null> = {};
    if ('title' in patch) changes.title = nonempty(patch.title!, 'title', 200).trim();
    if ('passcode_hash' in patch) changes.passcode_hash = patch.passcode_hash === null ? null : nonempty(patch.passcode_hash!, 'passcode_hash', 2048);
    if ('max_file_bytes' in patch) changes.max_file_bytes = parseByteSize(patch.max_file_bytes, 'max_file_bytes');
    if ('expires_at' in patch) changes.expires_at = patch.expires_at === null ? null : utc(patch.expires_at!);
    if ('active' in patch) {
      if (typeof patch.active !== 'boolean') throw new TypeError('Invalid active');
      changes.active = patch.active ? 1 : 0;
    }
    const keys = Object.keys(changes);
    if (keys.length) this.connection.prepare(`UPDATE shares SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(changes), id);
    return this.getShare(id);
  }
  /** Existing uploads restrict physical deletion. Deactivate shares to revoke new admissions. */
  deleteShare(id: string): boolean {
    return this.connection.prepare('DELETE FROM shares WHERE id = ?').run(id).changes === 1;
  }
  getUpload(id: string): UploadRecord | undefined {
    return this.connection.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as UploadRecord | undefined;
  }
  listUploads(shareId?: string, limit = 100, offset = 0): UploadRecord[] {
    this.pagination(limit, offset);
    if (shareId !== undefined) return this.connection.prepare('SELECT * FROM uploads WHERE share_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?').all(shareId, limit, offset) as UploadRecord[];
    return this.connection.prepare('SELECT * FROM uploads ORDER BY created_at DESC, id LIMIT ? OFFSET ?').all(limit, offset) as UploadRecord[];
  }
  private pagination(limit: number, offset: number): void {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || !Number.isSafeInteger(offset) || offset < 0) throw new TypeError('Invalid pagination');
  }
  reservedBytes(): number {
    return (this.connection.prepare('SELECT coalesce(sum(reserved_bytes), 0) AS bytes FROM uploads').get() as { bytes: number }).bytes;
  }
  /** Same scope/key + same normalized payload returns the existing reservation. */
  createUpload(input: CreateUploadInput, limits: AdmissionLimits = {}): UploadRecord {
    strictKeys(input, ['id', 'share_id', 'member_id', 'sender_id', 'idempotency_key', 'uploader_name', 'file_name', 'file_size', 'mime_type', 'drive_file_id']);
    const fileName = normalizeFileName(input.file_name);
    const size = parseByteSize(input.file_size);
    if (!ALLOWED_MIME_TYPES.includes(input.mime_type as typeof ALLOWED_MIME_TYPES[number])) throw new TypeError('Invalid MIME type');
    const uploader = nonempty(input.uploader_name, 'uploader_name', 120).trim();
    const key = nonempty(input.idempotency_key, 'idempotency_key', 128);
    const shareId = input.share_id ?? null;
    const memberId = input.member_id ?? null;
    const senderId = input.sender_id == null ? null : uuidV4Schema.parse(input.sender_id);
    if (!shareId && !memberId) throw new TypeError('Upload requires a share or member');
    const hash = createHash('sha256').update(JSON.stringify([shareId, memberId, fileName, size, input.mime_type, uploader])).digest('hex');
    const maxActive = limits.maxActive ?? 16;
    const perMember = limits.maxActivePerMember ?? 2;
    const perSender = limits.maxActivePerSender ?? 4;
    const perShare = limits.maxActivePerShare ?? 8;
    for (const value of [maxActive, perMember, perSender, perShare]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid admission limit');
    }
    if (limits.availableBytes !== undefined && (!Number.isSafeInteger(limits.availableBytes) || limits.availableBytes < 0)) throw new TypeError('Invalid available bytes');
    return this.transaction(() => {
      const now = this.now();
      // Destination authority is read under the same immediate lock as INSERT.
      // A concurrent account switch commits either wholly before or after this snapshot.
      const share = shareId ? this.getShare(shareId) : undefined;
      if (shareId) {
        if (!share) throw new DatabaseConflictError('NOT_FOUND');
        if (!share.active) throw new DatabaseConflictError('SHARE_INACTIVE');
        if (share.expires_at && share.expires_at <= now) throw new DatabaseConflictError('SHARE_EXPIRED');
        if (size > share.max_file_bytes) throw new RangeError('Share file size limit exceeded');
      }
      if (memberId) {
        const member = this.connection.prepare('SELECT disabled_at FROM members WHERE id = ?').get(memberId) as { disabled_at: string | null } | undefined;
        if (!member || member.disabled_at) throw new DatabaseConflictError('AUTH_REQUIRED');
      }
      // Admission must recover even when the background worker or Drive is unavailable.
      // This releases local capacity only; it never claims upstream revocation or deletes files.
      this.connection.prepare(`UPDATE uploads SET
        status = CASE WHEN status = 'cancel_requested' THEN 'cancelled' ELSE 'expired' END,
        reserved_bytes = 0, session_ciphertext = NULL, session_iv = NULL, session_tag = NULL,
        key_version = NULL, updated_at = ?
        WHERE reserved_bytes > 0 AND (lease_expires_at <= ? OR
          (status = 'cancel_requested' AND updated_at <= ?))`)
        .run(now, now, new Date(Date.parse(now) - UPLOAD_CANCEL_TIMEOUT_MS).toISOString());
      const existing = (memberId
        ? this.connection.prepare('SELECT * FROM uploads WHERE member_id = ? AND idempotency_key = ?').get(memberId, key)
        : this.connection.prepare('SELECT * FROM uploads WHERE member_id IS NULL AND share_id = ? AND idempotency_key = ?').get(shareId, key)) as UploadRecord | undefined;
      if (existing) {
        // A key is share-scoped, not a credential: a new sender cannot claim an old capability.
        if (existing.sender_id !== senderId) throw new DatabaseConflictError('NOT_FOUND');
        if (existing.request_hash !== hash) throw new DatabaseConflictError('CONFLICT');
        return existing;
      }
      // Member-only legacy rows may be replayed unchanged, but new admissions
      // must have an authoritative folder; NULL must never mean "use env folder".
      if (!share) throw new DatabaseConflictError('NOT_FOUND');
      const active = (this.connection.prepare('SELECT count(*) AS count FROM uploads WHERE reserved_bytes > 0').get() as { count: number }).count;
      const memberActive = memberId ? (this.connection.prepare('SELECT count(*) AS count FROM uploads WHERE member_id = ? AND reserved_bytes > 0').get(memberId) as { count: number }).count : 0;
      const senderActive = senderId ? (this.connection.prepare('SELECT count(*) AS count FROM uploads WHERE sender_id = ? AND reserved_bytes > 0').get(senderId) as { count: number }).count : 0;
      const shareActive = shareId ? (this.connection.prepare('SELECT count(*) AS count FROM uploads WHERE share_id = ? AND reserved_bytes > 0').get(shareId) as { count: number }).count : 0;
      if (active >= maxActive || memberActive >= perMember || senderActive >= perSender || shareActive >= perShare ||
          (limits.availableBytes !== undefined && size > limits.availableBytes - this.reservedBytes())) throw new DatabaseConflictError('CAPACITY_EXCEEDED');
      const id = nonempty(input.id ?? randomUUID(), 'id');
      const driveId = input.drive_file_id == null ? null : nonempty(input.drive_file_id, 'drive_file_id');
      const lease = new Date(Date.parse(now) + 24 * 60 * 60 * 1000).toISOString();
      this.connection.prepare(`INSERT INTO uploads
        (id,share_id,member_id,sender_id,idempotency_key,request_hash,drive_file_id,uploader_name,file_name,file_size,mime_type,reserved_bytes,lease_expires_at,created_at,updated_at,account_id,folder_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, shareId, memberId, senderId, key, hash, driveId, uploader, fileName, size, input.mime_type, size, lease, now, now, share.account_id ?? null, share.folder_id);
      return this.getUpload(id)!;
    });
  }
  /** CAS prevents stale complete/cancel updates. Caller must verify Google before terminal transitions. */
  updateUpload(id: string, expected: UploadStatus, next: UploadStatus, patch: UploadPatch = {}): UploadRecord | undefined {
    strictKeys(patch, ['drive_file_id', 'google_offset', 'last_error_code', 'session_ciphertext', 'session_iv', 'session_tag', 'key_version']);
    if (!UPLOAD_STATUSES.includes(expected) || !UPLOAD_STATUSES.includes(next)) throw new TypeError('Invalid upload status');
    return this.transaction(() => {
      const current = this.getUpload(id);
      if (!current || current.status !== expected) return undefined;
      if (TERMINAL.has(expected) || (expected !== next && !TRANSITIONS[expected].includes(next))) throw new DatabaseConflictError('CONFLICT');
      const changes: Record<string, string | number | null> = { status: next, updated_at: this.now() };
      if (patch.drive_file_id !== undefined) {
        nonempty(patch.drive_file_id, 'drive_file_id');
        if (current.drive_file_id && current.drive_file_id !== patch.drive_file_id) throw new DatabaseConflictError('CONFLICT');
        changes.drive_file_id = patch.drive_file_id;
      }
      if (patch.google_offset !== undefined) {
        if (!Number.isSafeInteger(patch.google_offset) || patch.google_offset < 0 || patch.google_offset > current.file_size) throw new RangeError('Invalid Google offset');
        changes.google_offset = patch.google_offset;
      }
      if (patch.last_error_code !== undefined) {
        if (patch.last_error_code !== null && !ERROR_CODES.includes(patch.last_error_code)) throw new TypeError('Invalid error code');
        changes.last_error_code = patch.last_error_code;
      }
      const encryptionFields = ['session_ciphertext', 'session_iv', 'session_tag', 'key_version'] as const;
      const encryptionProvided = encryptionFields.some((key) => patch[key] !== undefined);
      if (encryptionProvided) {
        if (encryptionFields.some((key) => patch[key] === undefined)) throw new TypeError('Incomplete encrypted session');
        for (const field of ['session_ciphertext', 'session_iv', 'session_tag'] as const) changes[field] = nonempty(patch[field]!, field, 32768);
        if (!Number.isSafeInteger(patch.key_version) || patch.key_version! <= 0) throw new TypeError('Invalid key version');
        changes.key_version = patch.key_version!;
      }
      if (next === 'completed') {
        changes.completed_at = changes.updated_at;
        changes.google_offset = current.file_size;
      }
      if (TERMINAL.has(next)) {
        changes.reserved_bytes = 0;
        for (const field of encryptionFields) changes[field] = null;
      }
      const keys = Object.keys(changes);
      const result = this.connection.prepare(`UPDATE uploads SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ? AND status = ?`).run(...Object.values(changes), id, expected);
      return result.changes === 1 ? this.getUpload(id) : undefined;
    });
  }
  /** Retention cleanup only; cannot delete active uploads or Drive files. */
  deleteUpload(id: string): boolean {
    return this.connection.prepare("DELETE FROM uploads WHERE id = ? AND status IN ('completed','cancelled','expired','failed') AND reserved_bytes = 0").run(id).changes === 1;
  }
}
export function openDatabase(path = ':memory:', clock?: () => Date): UploaderDatabase {
  return new UploaderDatabase(path, clock);
}

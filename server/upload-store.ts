import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import type { ShareRecord, UploadPatch, UploadRecord } from './db.js';
import { UploaderDatabase } from './db.js';
import { validateUploadUrl } from './google.js';
import type { AdminShareDto, AdminUploadDto, ShareDto, UploadDto } from '../shared/contracts.js';

export function shareDto(share: ShareRecord): ShareDto {
  return { id: share.id, slug: share.slug, title: share.title, maxFileBytes: share.max_file_bytes,
    expiresAt: share.expires_at, createdAt: share.created_at, active: share.active, requiresPasscode: share.passcode_hash !== null };
}
export function adminShareDto(share: ShareRecord): AdminShareDto { return { ...shareDto(share), folderId: share.folder_id }; }
export function uploadDto(upload: UploadRecord): UploadDto {
  return { id: upload.id, name: upload.file_name, mimeType: upload.mime_type, sizeBytes: upload.file_size,
    state: upload.status, googleOffset: upload.google_offset, createdAt: upload.created_at,
    completedAt: upload.completed_at, lastErrorCode: upload.last_error_code };
}
export function adminUploadDto(upload: UploadRecord): AdminUploadDto {
  return { ...uploadDto(upload), shareId: upload.share_id, uploaderName: upload.uploader_name, driveFileId: upload.drive_file_id };
}

/** Capability encryption is bound to the logical upload, share and member; never to client input. */
export class SessionCipher {
  private readonly keys: Map<number, Buffer>;
  constructor(keys: ReadonlyMap<number, Buffer>, readonly activeVersion: number) {
    this.keys = new Map([...keys].map(([version, key]) => {
      if (!Number.isSafeInteger(version) || version <= 0 || !Buffer.isBuffer(key) || key.length !== 32) throw new TypeError('Invalid capability encryption key');
      return [version, Buffer.from(key)];
    }));
    if (!this.keys.has(activeVersion)) throw new TypeError('Missing active capability encryption key');
  }
  private aad(upload: UploadRecord): Buffer { return Buffer.from(JSON.stringify([upload.id, upload.member_id, upload.share_id])); }
  encrypt(upload: UploadRecord, url: string): UploadPatch {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.activeVersion)!, iv);
    cipher.setAAD(this.aad(upload));
    const ciphertext = Buffer.concat([cipher.update(validateUploadUrl(url), 'utf8'), cipher.final()]);
    return { session_ciphertext: ciphertext.toString('base64'), session_iv: iv.toString('base64'),
      session_tag: cipher.getAuthTag().toString('base64'), key_version: this.activeVersion };
  }
  decrypt(upload: UploadRecord): string {
    try {
      const key = this.keys.get(upload.key_version!);
      if (!key || !upload.session_ciphertext || !upload.session_iv || !upload.session_tag) throw new Error();
      const iv = Buffer.from(upload.session_iv, 'base64');
      const tag = Buffer.from(upload.session_tag, 'base64');
      if (iv.length !== 12 || tag.length !== 16) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(this.aad(upload));
      decipher.setAuthTag(tag);
      return validateUploadUrl(Buffer.concat([decipher.update(Buffer.from(upload.session_ciphertext, 'base64')), decipher.final()]).toString('utf8'));
    } catch { throw new Error('Capability unavailable'); }
  }
}

/** Single-instance SQLite job lease. No transaction is held over a Google request. */
export class UploadStore {
  constructor(readonly db: UploaderDatabase) {
    db.connection.exec(`CREATE TABLE IF NOT EXISTS upload_reconciliation_lock (
      id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL, expires_at TEXT NOT NULL
    ) STRICT`);
  }
  acquireLease(now: Date, leaseMs: number): string | undefined {
    const token = randomUUID();
    const result = this.db.connection.prepare(`INSERT INTO upload_reconciliation_lock (id, token, expires_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
      WHERE upload_reconciliation_lock.expires_at <= ?`).run(token, new Date(now.getTime() + leaseMs).toISOString(), now.toISOString());
    return result.changes === 1 ? token : undefined;
  }
  renewLease(token: string, now: Date, leaseMs: number): boolean {
    return this.db.connection.prepare('UPDATE upload_reconciliation_lock SET expires_at = ? WHERE id = 1 AND token = ? AND expires_at > ?')
      .run(new Date(now.getTime() + leaseMs).toISOString(), token, now.toISOString()).changes === 1;
  }
  releaseLease(token: string): void { this.db.connection.prepare('DELETE FROM upload_reconciliation_lock WHERE id = 1 AND token = ?').run(token); }
  stale(now: Date, staleBefore: Date, limit: number): UploadRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new TypeError('Invalid reconciliation batch size');
    return this.db.connection.prepare(`SELECT * FROM uploads WHERE reserved_bytes > 0
      AND (lease_expires_at <= ? OR status = 'cancel_requested' OR updated_at <= ?)
      ORDER BY updated_at, id LIMIT ?`).all(now.toISOString(), staleBefore.toISOString(), limit) as UploadRecord[];
  }
}

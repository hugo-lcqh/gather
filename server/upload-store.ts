import { randomUUID } from 'node:crypto';
import { SecretCipher } from './secret-cipher.js';
import type { ShareRecord, UploadPatch, UploadRecord } from './db.js';
import { UploaderDatabase } from './db.js';
import { validateUploadUrl } from './google.js';
import type { AdminShareDto, AdminUploadDto, ShareDto, UploadDto } from '../shared/contracts.js';

export function shareDto(share: ShareRecord): ShareDto {
  return { id: share.id, slug: share.slug, title: share.title, maxFileBytes: share.max_file_bytes,
    expiresAt: share.expires_at, createdAt: share.created_at, active: share.active, requiresPasscode: share.passcode_hash !== null };
}
export function adminShareDto(share: ShareRecord, accountEmail: string | null = null): AdminShareDto {
  return { ...shareDto(share), folderId: share.folder_id, accountId: share.account_id ?? 'env', accountEmail };
}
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
  private readonly secrets: SecretCipher;
  constructor(keys: ReadonlyMap<number, Buffer>, readonly activeVersion: number) {
    this.secrets = new SecretCipher(keys, activeVersion);
  }
  // Preserve the exact legacy tuple (including nulls and order) for capabilities already issued.
  private aad(upload: UploadRecord): readonly (string | null)[] { return [upload.id, upload.member_id, upload.share_id]; }
  encrypt(upload: UploadRecord, url: string): UploadPatch {
    const secret = this.secrets.encrypt(validateUploadUrl(url), this.aad(upload));
    return { session_ciphertext: secret.ciphertext, session_iv: secret.iv,
      session_tag: secret.tag, key_version: secret.keyVersion };
  }
  decrypt(upload: UploadRecord): string {
    try {
      if (!upload.session_ciphertext || !upload.session_iv || !upload.session_tag || upload.key_version === null) throw new Error();
      return validateUploadUrl(this.secrets.decrypt({ ciphertext: upload.session_ciphertext,
        iv: upload.session_iv, tag: upload.session_tag, keyVersion: upload.key_version }, this.aad(upload)));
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

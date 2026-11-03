import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UploaderDatabase } from '../server/db.js';
import type { CreateUploadInput } from '../server/db.js';

const NOW = '2026-11-03T10:00:00.000Z';
let db: UploaderDatabase;
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'uploader-db-'));
  db = new UploaderDatabase(join(directory, 'test.sqlite'), () => new Date(NOW));
});
afterEach(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});
function share(overrides = {}) {
  return db.createShare({ id: 'share-1', slug: 'team', title: 'Team media', folder_id: 'drive_folder', ...overrides });
}
function input(overrides: Partial<CreateUploadInput> = {}): CreateUploadInput {
  return {
    id: 'upload-1', share_id: 'share-1', idempotency_key: 'key-1',
    uploader_name: 'Alice', file_name: 'photo.jpg', file_size: 100,
    mime_type: 'image/jpeg', drive_file_id: 'drive-1', ...overrides,
  };
}
function member(id = 'member-1') {
  db.connection.prepare('INSERT INTO members (id,username,display_name,password_hash,created_at) VALUES (?,?,?,?,?)')
    .run(id, id, 'Alice', 'scrypt-parameters-and-salt-hash', NOW);
}
function ready(id = 'upload-1') {
  db.updateUpload(id, 'allocating', 'initiating');
  return db.updateUpload(id, 'initiating', 'ready', {
    session_ciphertext: 'encrypted', session_iv: 'iv', session_tag: 'tag', key_version: 1,
  });
}

describe('SQLite initialization and migrations', () => {
  it('enables foreign keys, WAL, busy timeout and records migration once', () => {
    expect(db.connection.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.connection.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.connection.pragma('busy_timeout', { simple: true })).toBe(5000);
    db.migrate();
    expect(db.connection.prepare('SELECT * FROM schema_migrations').all()).toEqual([{ version: 1, applied_at: NOW }]);
    share();
    const other = new UploaderDatabase(join(directory, 'test.sqlite'));
    try { expect(other.getShare('share-1')?.title).toBe('Team media'); }
    finally { other.close(); }
  });
  it('fails closed on newer schema versions', () => {
    db.connection.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(2, NOW);
    expect(() => new UploaderDatabase(join(directory, 'test.sqlite'))).toThrow('Unsupported database schema version');
  });
  it('rolls back all writes and rejects asynchronous transactions', () => {
    expect(() => db.transaction(() => { share(); throw new Error('rollback'); })).toThrow('rollback');
    expect(db.listShares()).toEqual([]);
    expect(() => db.transaction(() => { share(); return Promise.resolve(); })).toThrow('must be synchronous');
    expect(db.listShares()).toEqual([]);
  });
  it('rolls back nested transaction changes when the outer transaction fails', () => {
    expect(() => db.transaction(() => { share(); db.createUpload(input()); throw new Error('outer'); })).toThrow('outer');
    expect(db.listUploads()).toEqual([]);
    expect(db.reservedBytes()).toBe(0);
  });
});

describe('share CRUD', () => {
  it('creates, reads by slug, lists, updates and deletes without leaking plaintext passcodes', () => {
    const result = share({ passcode_hash: 'scrypt-hash' });
    expect(result).toMatchObject({ active: true, max_file_bytes: 10 * 1024 ** 3, created_at: NOW, expires_at: null });
    expect(db.getShareBySlug('team')).toEqual(result);
    expect(db.listShares()).toEqual([result]);
    expect(db.updateShare(result.id, { active: false, title: 'New title', passcode_hash: null, expires_at: '2026-12-01T00:00:00.000Z', max_file_bytes: 200 }))
      .toMatchObject({ active: false, title: 'New title', passcode_hash: null, max_file_bytes: 200 });
    expect(db.updateShare('missing', { active: false })).toBeUndefined();
    expect(db.deleteShare(result.id)).toBe(true);
    expect(db.deleteShare(result.id)).toBe(false);
  });
  it('enforces unique slugs, allowed fields and value bounds', () => {
    share();
    expect(() => share({ id: 'share-2' })).toThrow();
    expect(() => share({ id: 'share-2', slug: 'bad/slug' })).toThrow('Invalid slug');
    expect(() => db.updateShare('share-1', { max_file_bytes: 0 })).toThrow();
    expect(() => db.updateShare('share-1', { expires_at: 'tomorrow' })).toThrow();
    expect(() => db.updateShare('share-1', { folder_id: 'attacker' } as never)).toThrow('Unknown database field');
    expect(() => db.listShares(-1)).toThrow();
  });
  it('restricts deletion of a referenced share and enforces foreign keys', () => {
    share();
    db.createUpload(input());
    expect(() => db.deleteShare('share-1')).toThrow();
    expect(() => db.connection.prepare('UPDATE uploads SET share_id = ? WHERE id = ?').run('missing', 'upload-1')).toThrow();
  });
});

describe('upload CRUD, admission and idempotency', () => {
  beforeEach(() => { share(); });
  it('stores metadata and reservation, reuses same idempotency key, rejects changed payload', () => {
    const upload = db.createUpload(input());
    expect(upload).toMatchObject({ status: 'allocating', reserved_bytes: 100, google_offset: 0, completed_at: null });
    expect(db.createUpload(input({ id: 'another-id' }))).toEqual(upload);
    expect(db.reservedBytes()).toBe(100);
    expect(() => db.createUpload(input({ file_size: 101 }))).toThrow('CONFLICT');
    expect(db.listUploads('share-1')).toEqual([upload]);
    expect(db.getUpload('missing')).toBeUndefined();
    expect(db.deleteUpload(upload.id)).toBe(false);
    db.updateUpload(upload.id, 'allocating', 'failed');
    expect(db.deleteUpload(upload.id)).toBe(true);
    expect(db.deleteUpload(upload.id)).toBe(false);
    expect(db.deleteShare('share-1')).toBe(true);
  });
  it('scopes idempotency by member or share and prevents duplicate Drive IDs', () => {
    member();
    member('member-2');
    db.createUpload(input({ member_id: 'member-1' }));
    expect(() => db.createUpload(input({ id: 'upload-2', member_id: 'member-2' }))).toThrow();
    const second = db.createUpload(input({ id: 'upload-2', member_id: 'member-2', drive_file_id: 'drive-2' }));
    expect(second.id).toBe('upload-2');
    expect(db.reservedBytes()).toBe(200);
  });
  it('rejects inactive, expired, oversized shares and disabled members', () => {
    db.updateShare('share-1', { active: false });
    expect(() => db.createUpload(input())).toThrow('SHARE_INACTIVE');
    db.updateShare('share-1', { active: true, expires_at: NOW });
    expect(() => db.createUpload(input())).toThrow('SHARE_EXPIRED');
    db.updateShare('share-1', { expires_at: null, max_file_bytes: 99 });
    expect(() => db.createUpload(input())).toThrow('limit exceeded');
    member();
    db.connection.prepare('UPDATE members SET disabled_at = ?').run(NOW);
    expect(() => db.createUpload(input({ share_id: null, member_id: 'member-1' }))).toThrow('AUTH_REQUIRED');
    expect(db.reservedBytes()).toBe(0);
  });
  it('atomically enforces quota and active limits across connections without duplicate reservations', () => {
    db.createUpload(input(), { availableBytes: 150 });
    const other = new UploaderDatabase(join(directory, 'test.sqlite'));
    try {
      expect(other.createUpload(input()).id).toBe('upload-1');
      expect(() => other.createUpload(input({ id: 'upload-2', idempotency_key: 'key-2', drive_file_id: 'drive-2' }), { availableBytes: 150 })).toThrow('CAPACITY_EXCEEDED');
      expect(() => other.createUpload(input({ id: 'upload-2', idempotency_key: 'key-2', drive_file_id: 'drive-2' }), { maxActive: 1 })).toThrow('CAPACITY_EXCEEDED');
      expect(other.reservedBytes()).toBe(100);
    } finally { other.close(); }
  });
  it('limits active member uploads to two and allows sixteen system-wide', () => {
    member();
    for (let i = 0; i < 16; i++) {
      db.createUpload(input({ id: `upload-${i}`, idempotency_key: `key-${i}`, drive_file_id: `drive-${i}`, member_id: i < 2 ? 'member-1' : null }));
    }
    expect(() => db.createUpload(input({ id: 'extra', idempotency_key: 'extra', drive_file_id: null }))).toThrow('CAPACITY_EXCEEDED');
    db.updateUpload('upload-15', 'allocating', 'failed');
    expect(() => db.createUpload(input({ id: 'extra', idempotency_key: 'extra', drive_file_id: null, member_id: 'member-1' }))).toThrow('CAPACITY_EXCEEDED');
    expect(db.reservedBytes()).toBe(1500);
  });
  it('rejects unsafe, fractional, zero sizes and invalid MIME before writing', () => {
    for (const file_size of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => db.createUpload(input({ file_size }))).toThrow();
    }
    expect(() => db.createUpload(input({ mime_type: 'application/octet-stream' }))).toThrow();
    expect(() => db.createUpload(input({ share_id: null }))).toThrow();
    expect(db.listUploads()).toHaveLength(0);
  });
});

describe('CAS upload state changes and terminal cleanup', () => {
  beforeEach(() => { share(); db.createUpload(input()); });
  it('completes after verification, clears ciphertext and releases reservation exactly once', () => {
    expect(ready()?.session_ciphertext).toBe('encrypted');
    db.updateUpload('upload-1', 'ready', 'verifying', { google_offset: 100 });
    const completed = db.updateUpload('upload-1', 'verifying', 'completed');
    expect(completed).toMatchObject({ status: 'completed', reserved_bytes: 0, completed_at: NOW, google_offset: 100, session_ciphertext: null, key_version: null });
    expect(db.updateUpload('upload-1', 'verifying', 'completed')).toBeUndefined();
    expect(db.updateUpload('upload-1', 'ready', 'cancel_requested')).toBeUndefined();
    expect(() => db.updateUpload('upload-1', 'completed', 'cancelled')).toThrow('CONFLICT');
    expect(db.reservedBytes()).toBe(0);
  });
  it('retains reservation on cancel request until reconciliation confirms a terminal state', () => {
    ready();
    db.updateUpload('upload-1', 'ready', 'cancel_requested');
    expect(db.reservedBytes()).toBe(100);
    expect(db.updateUpload('upload-1', 'ready', 'verifying')).toBeUndefined();
    expect(db.updateUpload('upload-1', 'cancel_requested', 'cancelled')).toMatchObject({ reserved_bytes: 0, session_ciphertext: null });
    expect(db.updateUpload('upload-1', 'cancel_requested', 'cancelled')).toBeUndefined();
  });
  it('rejects invalid transitions, offset bounds, incomplete encryption and Drive ID replacement', () => {
    expect(() => db.updateUpload('upload-1', 'allocating', 'completed')).toThrow('CONFLICT');
    expect(() => db.updateUpload('upload-1', 'allocating', 'initiating', { google_offset: 101 })).toThrow();
    expect(() => db.updateUpload('upload-1', 'allocating', 'initiating', { session_ciphertext: 'only-one' })).toThrow();
    expect(() => db.updateUpload('upload-1', 'allocating', 'initiating', { drive_file_id: 'different' })).toThrow('CONFLICT');
    expect(() => db.updateUpload('upload-1', 'allocating', 'initiating', { last_error_code: 'raw Google payload' } as never)).toThrow('Invalid error code');
    expect(db.getUpload('upload-1')?.status).toBe('allocating');
  });
  it('has SQL constraints even when callers bypass the repository', () => {
    expect(() => db.connection.prepare("UPDATE uploads SET status = 'completed' WHERE id = ?").run('upload-1')).toThrow();
    expect(() => db.connection.prepare('UPDATE uploads SET file_size = ? WHERE id = ?').run(-1, 'upload-1')).toThrow();
    expect(() => db.connection.prepare('UPDATE uploads SET google_offset = ? WHERE id = ?').run(101, 'upload-1')).toThrow();
  });
});

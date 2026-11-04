import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UploaderDatabase } from '../server/db.js';
import type { CreateUploadInput } from '../server/db.js';

const NOW = '2026-11-03T10:00:00.000Z';
const SENDER_ID = '12345678-1234-4234-8234-123456789abc';
const INVALID_SENDER_IDS = [
  '', SENDER_ID.toUpperCase(), ` ${SENDER_ID}`, `${SENDER_ID}\n`,
  '12345678-1234-1234-8234-123456789abc', '12345678-1234-4234-7234-123456789abc',
  'g2345678-1234-4234-8234-123456789abc', '12345678-1234-4234-8234-123456789ab-',
  `${SENDER_ID}\0suffix`,
];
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

function v1Fixture(): Database.Database {
  const legacy = new Database(join(directory, 'v1.sqlite'));
  legacy.pragma('foreign_keys = ON');
  legacy.exec(readFileSync(new URL('../server/schema.sql', import.meta.url), 'utf8'));
  legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
  legacy.prepare('INSERT INTO schema_migrations VALUES (1, ?)').run(NOW);
  legacy.prepare('INSERT INTO members (id,username,display_name,password_hash,created_at) VALUES (?,?,?,?,?)')
    .run('member-1', 'alice', 'Alice', 'legacy-hash', NOW);
  legacy.prepare('INSERT INTO shares (id,slug,title,folder_id,created_at) VALUES (?,?,?,?,?)')
    .run('share-1', 'team', 'Team media', 'drive_folder', NOW);
  for (const status of ['ready', 'completed', 'cancel_requested']) {
    const completed = status === 'completed';
    legacy.prepare(`INSERT INTO uploads
      (id,share_id,member_id,idempotency_key,request_hash,drive_file_id,uploader_name,file_name,file_size,mime_type,
       status,google_offset,reserved_bytes,session_ciphertext,session_iv,session_tag,key_version,
       lease_expires_at,created_at,updated_at,completed_at,last_error_code)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(status, 'share-1', status === 'ready' ? 'member-1' : null, `key-${status}`, `hash-${status}`, `drive-${status}`,
        'Alice', `${status}.jpg`, 100, 'image/jpeg', status, completed ? 100 : 25, completed ? 0 : 100,
        completed ? null : `cipher-${status}`, completed ? null : 'iv', completed ? null : 'tag', completed ? null : 1,
        '2026-11-04T10:00:00.000Z', NOW, NOW, completed ? NOW : null, null);
  }
  legacy.prepare('INSERT INTO audit_events (id,occurred_at,member_id,upload_id,event,outcome,request_id) VALUES (?,?,?,?,?,?,?)')
    .run('audit-1', NOW, 'member-1', 'completed', 'complete', 'success', 'request-1');
  return legacy;
}

describe('SQLite initialization and migrations', () => {
  it('enables foreign keys, WAL, busy timeout and records migration once', () => {
    expect(db.connection.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.connection.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.connection.pragma('busy_timeout', { simple: true })).toBe(5000);
    db.migrate();
    expect(db.connection.prepare('SELECT * FROM schema_migrations ORDER BY version').all())
      .toEqual([{ version: 1, applied_at: NOW }, { version: 2, applied_at: NOW }]);
    share();
    const other = new UploaderDatabase(join(directory, 'test.sqlite'));
    try { expect(other.getShare('share-1')?.title).toBe('Team media'); }
    finally { other.close(); }
  });
  it('fails closed on newer schema versions', () => {
    db.connection.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(3, NOW);
    expect(() => new UploaderDatabase(join(directory, 'test.sqlite'))).toThrow('Unsupported database schema version');
  });
  it('preserves v1 records, references, constraints and reservations through migration and reopen', () => {
    const legacy = v1Fixture();
    const uploads = legacy.prepare('SELECT * FROM uploads ORDER BY id').all();
    const shares = legacy.prepare('SELECT * FROM shares').all();
    const members = legacy.prepare('SELECT * FROM members').all();
    const audit = legacy.prepare('SELECT * FROM audit_events').all();
    const originalSchema = legacy.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all() as { type: string; name: string; sql: string }[];
    legacy.close();
    const path = join(directory, 'v1.sqlite');
    const migrated = new UploaderDatabase(path, () => new Date(NOW));
    try {
      migrated.migrate();
      expect(migrated.connection.prepare('SELECT * FROM uploads ORDER BY id').all())
        .toEqual(uploads.map((row) => ({ ...(row as object), sender_id: null })));
      expect(migrated.reservedBytes()).toBe(200);
      expect(migrated.connection.prepare('SELECT * FROM shares').all()).toEqual(shares);
      expect(migrated.connection.prepare('SELECT * FROM members').all()).toEqual(members);
      expect(migrated.connection.prepare('SELECT * FROM audit_events').all()).toEqual(audit);
      expect(migrated.connection.pragma('foreign_key_check')).toEqual([]);
      // ALTER TABLE retains every v1 CHECK/FK; old indexes retain their exact SQL.
      const uploadSql = (migrated.connection.prepare("SELECT sql FROM sqlite_master WHERE name = 'uploads'").get() as { sql: string }).sql;
      for (const line of originalSchema.find((row) => row.name === 'uploads')!.sql.split('\n').filter((line) => line.includes('CHECK') || line.includes('REFERENCES'))) {
        expect(uploadSql).toContain(line.trim());
      }
      for (const index of originalSchema.filter((row) => row.type === 'index')) {
        expect(migrated.connection.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(index.name)).toEqual({ sql: index.sql });
      }
      expect(() => migrated.connection.prepare("UPDATE uploads SET mime_type = 'application/pdf' WHERE id = 'ready'").run()).toThrow();
      expect(() => migrated.connection.prepare("UPDATE uploads SET reserved_bytes = 100 WHERE id = 'completed'").run()).toThrow();
      expect(() => migrated.connection.prepare("UPDATE uploads SET completed_at = NULL WHERE id = 'completed'").run()).toThrow();
      expect(() => migrated.connection.prepare("UPDATE uploads SET session_tag = NULL WHERE id = 'ready'").run()).toThrow();
      expect(() => migrated.connection.prepare("UPDATE uploads SET idempotency_key = 'key-completed' WHERE id = 'cancel_requested'").run()).toThrow();
      expect(() => migrated.deleteShare('share-1')).toThrow();
    } finally { migrated.close(); }
    const reopened = new UploaderDatabase(path);
    try {
      expect(reopened.connection.prepare('SELECT * FROM uploads ORDER BY id').all())
        .toEqual(uploads.map((row) => ({ ...(row as object), sender_id: null })));
      expect(reopened.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }]);
    } finally { reopened.close(); }
  });
  it('creates the sender and partial monitoring indexes', () => {
    expect(db.connection.prepare("SELECT name,sql FROM sqlite_master WHERE name IN ('uploads_sender_created','uploads_completed_time','uploads_active_updated') ORDER BY name").all())
      .toEqual([
        { name: 'uploads_active_updated', sql: 'CREATE INDEX uploads_active_updated ON uploads(updated_at, id) WHERE reserved_bytes > 0' },
        { name: 'uploads_completed_time', sql: "CREATE INDEX uploads_completed_time ON uploads(completed_at, id) WHERE status = 'completed'" },
        { name: 'uploads_sender_created', sql: 'CREATE INDEX uploads_sender_created ON uploads(sender_id, created_at, id)' },
      ]);
  });
  it('rolls back the column, indexes and migration version on a mid-migration failure', () => {
    const legacy = v1Fixture();
    try {
      // The final CREATE INDEX fails after the ALTER TABLE and first two indexes.
      legacy.exec('CREATE INDEX uploads_active_updated ON uploads(id)');
      const schemaBefore = legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
      const rowsBefore = legacy.prepare('SELECT * FROM uploads ORDER BY id').all();
      expect(() => new UploaderDatabase(join(directory, 'v1.sqlite'))).toThrow('already exists');
      expect(legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all()).toEqual(schemaBefore);
      expect(legacy.prepare('SELECT * FROM uploads ORDER BY id').all()).toEqual(rowsBefore);
      expect(legacy.prepare('SELECT * FROM schema_migrations').all()).toEqual([{ version: 1, applied_at: NOW }]);
      legacy.exec('DROP INDEX uploads_active_updated');
    } finally { legacy.close(); }
    const retried = new UploaderDatabase(join(directory, 'v1.sqlite'));
    try { expect(retried.getUpload('ready')?.sender_id).toBeNull(); }
    finally { retried.close(); }
  });
  it('rejects a migration history missing v1 without attempting to repair it', () => {
    db.connection.prepare('DELETE FROM schema_migrations WHERE version = 1').run();
    expect(() => db.migrate()).toThrow('Unsupported database schema version');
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
  it('stores canonical sender identity independently from names and allows legacy null identity', () => {
    const upload = db.createUpload(input({ sender_id: SENDER_ID }));
    expect(upload.sender_id).toBe(SENDER_ID);
    expect(db.createUpload(input({ sender_id: SENDER_ID }))).toEqual(upload);
    expect(db.createUpload(input({ id: 'upload-2', idempotency_key: 'key-2', drive_file_id: 'drive-2', sender_id: '12345678-1234-4234-b234-123456789abc' })))
      .toMatchObject({ uploader_name: 'Alice', sender_id: '12345678-1234-4234-b234-123456789abc' });
    member();
    expect(db.createUpload(input({ id: 'upload-3', idempotency_key: 'key-3', drive_file_id: 'drive-3', member_id: 'member-1', sender_id: null })).sender_id).toBeNull();
    expect(db.createUpload(input({ id: 'upload-4', idempotency_key: 'key-4', drive_file_id: 'drive-4' })).sender_id).toBeNull();
  });
  it('rejects non-canonical sender UUIDs at both application and SQL boundaries', () => {
    for (const sender_id of [...INVALID_SENDER_IDS, 123, {}, false]) {
      expect(() => db.createUpload(input({ sender_id } as never))).toThrow();
    }
    expect(db.listUploads()).toEqual([]);
    db.createUpload(input({ sender_id: SENDER_ID }));
    for (const sender of INVALID_SENDER_IDS) {
      expect(() => db.connection.prepare('UPDATE uploads SET sender_id = ? WHERE id = ?').run(sender, 'upload-1')).toThrow();
    }
    expect(db.getUpload('upload-1')?.sender_id).toBe(SENDER_ID);
    expect(() => db.updateUpload('upload-1', 'allocating', 'initiating', { sender_id: SENDER_ID } as never)).toThrow('Unknown database field');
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
    share({ id: 'share-2', slug: 'team-2' });
    for (let i = 0; i < 16; i++) {
      db.createUpload(input({ id: `upload-${i}`, share_id: i < 8 ? 'share-1' : 'share-2', idempotency_key: `key-${i}`, drive_file_id: `drive-${i}`, member_id: i < 2 ? 'member-1' : null }));
    }
    share({ id: 'share-3', slug: 'team-3' });
    expect(() => db.createUpload(input({ id: 'extra', share_id: 'share-3', idempotency_key: 'extra', drive_file_id: null }))).toThrow('CAPACITY_EXCEEDED');
    db.updateUpload('upload-15', 'allocating', 'failed');
    expect(() => db.createUpload(input({ id: 'extra', share_id: 'share-2', idempotency_key: 'extra', drive_file_id: null, member_id: 'member-1' }))).toThrow('CAPACITY_EXCEEDED');
    expect(db.reservedBytes()).toBe(1500);
  });
  it('hides idempotency records from a different sender, including legacy records', () => {
    const first = db.createUpload(input({ sender_id: SENDER_ID }));
    for (const sender_id of [null, '12345678-1234-4234-b234-123456789abc']) {
      expect(() => db.createUpload(input({ sender_id }))).toThrow('NOT_FOUND');
    }
    expect(db.createUpload(input({ sender_id: SENDER_ID }), { maxActive: 1 }).id).toBe(first.id);
    db.createUpload(input({ id: 'legacy', idempotency_key: 'legacy', drive_file_id: null }));
    expect(() => db.createUpload(input({ idempotency_key: 'legacy', sender_id: SENDER_ID }))).toThrow('NOT_FOUND');
    expect(db.reservedBytes()).toBe(200);
  });
  it('enforces sender four and share eight across connections, with replay before capacity', () => {
    const other = new UploaderDatabase(join(directory, 'test.sqlite'), () => new Date(NOW));
    const secondSender = '12345678-1234-4234-b234-123456789abc';
    try {
      for (let i = 0; i < 8; i++) {
        (i % 2 ? other : db).createUpload(input({ id: `upload-${i}`, idempotency_key: `key-${i}`,
          drive_file_id: `drive-${i}`, sender_id: i < 4 ? SENDER_ID : secondSender }));
        if (i === 3) {
          expect(() => other.createUpload(input({ id: 'extra', idempotency_key: 'extra', drive_file_id: null, sender_id: SENDER_ID }))).toThrow('CAPACITY_EXCEEDED');
        }
      }
      expect(other.createUpload(input({ id: 'upload-0', idempotency_key: 'key-0', drive_file_id: 'drive-0', sender_id: SENDER_ID })).id).toBe('upload-0');
      expect(() => other.createUpload(input({ id: 'extra', idempotency_key: 'extra', drive_file_id: null }))).toThrow('CAPACITY_EXCEEDED');
      expect(db.listUploads()).toHaveLength(8);
      expect(other.reservedBytes()).toBe(800);
      db.updateUpload('upload-0', 'allocating', 'failed');
      expect(other.createUpload(input({ id: 'extra', idempotency_key: 'extra', drive_file_id: null, sender_id: SENDER_ID })).id).toBe('extra');
    } finally { other.close(); }
  });
  it('validates the new admission limit bounds before writing', () => {
    for (const value of [0, -1, 1.5, Infinity, NaN]) {
      expect(() => db.createUpload(input(), { maxActivePerSender: value })).toThrow('Invalid admission limit');
      expect(() => db.createUpload(input(), { maxActivePerShare: value })).toThrow('Invalid admission limit');
    }
    expect(db.listUploads()).toEqual([]);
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

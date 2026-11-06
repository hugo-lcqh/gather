import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function creationRequest(overrides: Record<string, unknown> = {}) {
  return {
    idempotency_key: SENDER_ID,
    request_id: '22345678-1234-4234-8234-123456789abc',
    request_hash: 'a'.repeat(64), folder_mode: 'auto', parent_folder_id: 'root_folder',
    folder_id: null, folder_name: 'Ngày hội 2026', title: 'Ngày hội 2026',
    passcode_hash: null, max_file_bytes: 10737418240, expires_at: null,
    share_id: '32345678-1234-4234-8234-123456789abc', share_slug: 'reserved-share',
    state: 'pending', lease_token: null, lease_expires_at: null, created_at: NOW, updated_at: NOW,
    ...overrides,
  };
}
function insertCreationRequest(connection: Database.Database, overrides: Record<string, unknown> = {}) {
  const record = creationRequest(overrides);
  connection.prepare(`INSERT INTO share_creation_requests (${Object.keys(record).join(',')})
    VALUES (${Object.keys(record).map((key) => `@${key}`).join(',')})`).run(record);
  return { ...record, account_id: null };
}

function v4Rows(table: string, rows: unknown[]): unknown[] {
  return rows.map((row) => ({ ...(row as object),
    ...(['shares', 'uploads', 'share_creation_requests'].includes(table) ? { account_id: null } : {}),
    ...(table === 'uploads' ? { folder_id: 'drive_folder' } : {}),
  }));
}
function account(overrides: Record<string, unknown> = {}, connection = db.connection) {
  const record = {
    id: SENDER_ID, email: 'alice@example.test', display_name: 'Alice', permission_id: 'permission-1',
    oauth_client_id: 'web-client', root_folder_id: 'allocated_root', root_folder_request_id: SENDER_ID,
    token_ciphertext: 'encrypted', token_iv: 'iv', token_tag: 'tag', key_version: 1,
    status: 'active', is_default: 0, created_at: NOW, updated_at: NOW, ...overrides,
  };
  connection.prepare(`INSERT INTO google_accounts (${Object.keys(record).join(',')})
    VALUES (${Object.keys(record).map((key) => `@${key}`).join(',')})`).run(record);
  return record;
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
      .toEqual([{ version: 1, applied_at: NOW }, { version: 2, applied_at: NOW }, { version: 3, applied_at: NOW }, { version: 4, applied_at: NOW }]);
    share();
    const other = new UploaderDatabase(join(directory, 'test.sqlite'));
    try { expect(other.getShare('share-1')?.title).toBe('Team media'); }
    finally { other.close(); }
  });
  it('fails closed on newer schema versions', () => {
    db.connection.prepare('INSERT INTO schema_migrations VALUES (?,?)').run(5, NOW);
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
        .toEqual(uploads.map((row) => ({ ...(row as object), sender_id: null, account_id: null, folder_id: 'drive_folder' })));
      expect(migrated.reservedBytes()).toBe(200);
      expect(migrated.connection.prepare('SELECT * FROM shares').all()).toEqual(shares.map((row) => ({ ...(row as object), account_id: null })));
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
        .toEqual(uploads.map((row) => ({ ...(row as object), sender_id: null, account_id: null, folder_id: 'drive_folder' })));
      expect(reopened.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
    } finally { reopened.close(); }
  });
  it('upgrades v2 additively, preserves all records and schema, and reopens without rerunning migration 3', () => {
    const legacy = v1Fixture();
    legacy.exec(readFileSync(new URL('../server/schema-v2.sql', import.meta.url), 'utf8'));
    legacy.prepare('INSERT INTO schema_migrations VALUES (2, ?)').run(NOW);
    legacy.prepare('UPDATE uploads SET sender_id = ? WHERE id = ?').run(SENDER_ID, 'ready');
    const tables = ['shares', 'uploads', 'members', 'audit_events'] as const;
    const rows = tables.map((table) => legacy.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
    const schema = legacy.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
    legacy.close();
    const path = join(directory, 'v1.sqlite');
    const migrated = new UploaderDatabase(path, () => new Date(NOW));
    let request: ReturnType<typeof creationRequest>;
    try {
      for (const [index, table] of tables.entries()) {
        expect(migrated.connection.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).toEqual(v4Rows(table, rows[index]!));
      }
      for (const row of schema as { type: string; name: string; sql: string }[]) {
        const actual = migrated.connection.prepare('SELECT type,name,sql FROM sqlite_master WHERE name = ?').get(row.name);
        if (row.name === 'shares' || row.name === 'uploads') {
          expect(actual).toMatchObject({ type: row.type, name: row.name });
          for (const line of row.sql.split('\n').filter((line) => line.includes('CHECK') || line.includes('REFERENCES'))) {
            expect((actual as { sql: string }).sql).toContain(line.trim());
          }
        } else expect(actual).toEqual(row);
      }
      expect(migrated.connection.pragma('foreign_key_check')).toEqual([]);
      expect(migrated.connection.pragma('table_list')).toContainEqual(expect.objectContaining({ name: 'share_creation_requests', strict: 1 }));
      request = insertCreationRequest(migrated.connection, { folder_id: 'saved_child' });
      migrated.migrate();
    } finally { migrated.close(); }
    const reopened = new UploaderDatabase(path);
    try {
      expect(reopened.connection.prepare('SELECT * FROM share_creation_requests').all()).toEqual([request!]);
      expect(reopened.connection.prepare('SELECT * FROM schema_migrations ORDER BY version').all())
        .toEqual([{ version: 1, applied_at: NOW }, { version: 2, applied_at: NOW }, { version: 3, applied_at: NOW }, { version: 4, applied_at: NOW }]);
      for (const [index, table] of tables.entries()) {
        expect(reopened.connection.prepare(`SELECT * FROM ${table} ORDER BY id`).all()).toEqual(v4Rows(table, rows[index]!));
      }
    } finally { reopened.close(); }
  });
  it('rolls back migration 3 and its version if its final index cannot be created', () => {
    const legacy = v1Fixture();
    try {
      legacy.exec(readFileSync(new URL('../server/schema-v2.sql', import.meta.url), 'utf8'));
      legacy.prepare('INSERT INTO schema_migrations VALUES (2, ?)').run(NOW);
      legacy.exec('CREATE INDEX share_creation_requests_state_lease ON shares(id)');
      const schemaBefore = legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
      const uploadsBefore = legacy.prepare('SELECT * FROM uploads ORDER BY id').all();
      expect(() => new UploaderDatabase(join(directory, 'v1.sqlite'))).toThrow('already exists');
      expect(legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all()).toEqual(schemaBefore);
      expect(legacy.prepare('SELECT * FROM uploads ORDER BY id').all()).toEqual(uploadsBefore);
      expect(legacy.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }]);
      legacy.exec('DROP INDEX share_creation_requests_state_lease');
    } finally { legacy.close(); }
    const retried = new UploaderDatabase(join(directory, 'v1.sqlite'));
    try { expect(retried.connection.prepare('SELECT * FROM share_creation_requests').all()).toEqual([]); }
    finally { retried.close(); }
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

describe('v4 multi-Google schema and snapshots', () => {
  it('upgrades v3 ready/completed records and member-only rows without inventing destinations', () => {
    const legacy = v1Fixture();
    legacy.exec(readFileSync(new URL('../server/schema-v2.sql', import.meta.url), 'utf8'));
    legacy.exec(readFileSync(new URL('../server/schema-v3.sql', import.meta.url), 'utf8'));
    legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(2, NOW);
    legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(3, NOW);
    legacy.prepare("UPDATE uploads SET share_id = NULL WHERE id = 'ready'").run();
    insertCreationRequest(legacy, { folder_id: 'saved_child' });
    const before = legacy.prepare('SELECT * FROM uploads ORDER BY id').all();
    const requestBefore = legacy.prepare('SELECT * FROM share_creation_requests').get();
    legacy.close();
    const migrated = new UploaderDatabase(join(directory, 'v1.sqlite'), () => new Date(NOW));
    try {
      expect(migrated.connection.prepare('SELECT * FROM uploads ORDER BY id').all()).toEqual(before.map((row) => ({
        ...(row as object), account_id: null, folder_id: (row as { share_id: string | null }).share_id ? 'drive_folder' : null,
      })));
      expect(migrated.connection.prepare('SELECT * FROM share_creation_requests').get()).toEqual({ ...(requestBefore as object), account_id: null });
      expect(migrated.connection.pragma('foreign_key_check')).toEqual([]);
      const snapshot = migrated.connection.prepare('SELECT * FROM uploads ORDER BY id').all();
      migrated.connection.prepare("UPDATE shares SET folder_id = 'changed_after_migration'").run();
      migrated.migrate();
      expect(migrated.connection.prepare('SELECT * FROM uploads ORDER BY id').all()).toEqual(snapshot);
      expect(migrated.reservedBytes()).toBe(200);
    } finally { migrated.close(); }
  });
  it('rolls back all v4 DDL, backfill and version on failure and permits retry', () => {
    const legacy = v1Fixture();
    legacy.exec(readFileSync(new URL('../server/schema-v2.sql', import.meta.url), 'utf8'));
    legacy.exec(readFileSync(new URL('../server/schema-v3.sql', import.meta.url), 'utf8'));
    legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(2, NOW);
    legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(3, NOW);
    legacy.exec('CREATE INDEX uploads_account_status ON uploads(id)');
    const schema = legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all();
    const rows = legacy.prepare('SELECT * FROM uploads ORDER BY id').all();
    try {
      expect(() => new UploaderDatabase(join(directory, 'v1.sqlite'))).toThrow('already exists');
      expect(legacy.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY name').all()).toEqual(schema);
      expect(legacy.prepare('SELECT * FROM uploads ORDER BY id').all()).toEqual(rows);
      legacy.exec('DROP INDEX uploads_account_status');
    } finally { legacy.close(); }
    const retried = new UploaderDatabase(join(directory, 'v1.sqlite'));
    try { expect(retried.getUpload('ready')).toMatchObject({ folder_id: 'drive_folder', account_id: null }); }
    finally { retried.close(); }
  });
  it('enforces account identity, tokens, allocated root and active-only unique default', () => {
    for (const overrides of [
      { id: 'env' }, { root_folder_request_id: 'invalid' }, { root_folder_id: null }, { root_folder_id: '' },
      { status: 'deleting' }, { status: 'provisioning', root_folder_id: null }, { token_tag: null },
      { token_ciphertext: '' }, { key_version: 0 }, { is_default: 2 }, { status: 'deleted', is_default: 1 },
      { status: 'disabled' }, { disabled: 2 }, { disabled: null }, { disabled: 1, is_default: 1 },
    ]) expect(() => account(overrides)).toThrow();
    account({ is_default: 1 });
    expect(db.connection.prepare('SELECT disabled FROM google_accounts').get()).toEqual({ disabled: 0 });
    expect(() => account({ id: '22345678-1234-4234-8234-123456789abc' })).toThrow();
    expect(() => account({ id: '22345678-1234-4234-8234-123456789abc', permission_id: 'permission-2', is_default: 1 })).toThrow();
    account({ id: '22345678-1234-4234-8234-123456789abc', permission_id: 'permission-2', status: 'provisioning' });
    db.connection.prepare(`UPDATE google_accounts SET status = 'deleted', is_default = 0,
      token_ciphertext = NULL, token_iv = NULL, token_tag = NULL, key_version = NULL WHERE id = ?`).run(SENDER_ID);
    expect(() => db.connection.prepare("UPDATE google_accounts SET status = 'active' WHERE id = ?").run(SENDER_ID)).toThrow();
    expect(db.connection.pragma('foreign_key_check')).toEqual([]);
  });
  it('preserves historical account FKs without SET NULL and creates lookup indexes only in scope', () => {
    account(); share();
    db.connection.prepare('UPDATE shares SET account_id = ?').run(SENDER_ID);
    const upload = db.createUpload(input());
    insertCreationRequest(db.connection);
    for (const table of ['shares', 'uploads', 'share_creation_requests']) {
      expect(db.connection.pragma(`foreign_key_list(${table})`)).toContainEqual(
        expect.objectContaining({ table: 'google_accounts', from: 'account_id', on_delete: 'NO ACTION' }));
      expect(() => db.connection.prepare(`UPDATE ${table} SET account_id = 'missing'`).run()).toThrow();
    }
    db.connection.prepare('UPDATE share_creation_requests SET account_id = ?').run(SENDER_ID);
    db.updateUpload(upload.id, 'allocating', 'failed');
    db.connection.prepare(`UPDATE google_accounts SET status = 'deleted', token_ciphertext = NULL,
      token_iv = NULL, token_tag = NULL, key_version = NULL`).run();
    expect(db.getUpload(upload.id)).toMatchObject({ account_id: SENDER_ID, folder_id: 'drive_folder', status: 'failed' });
    expect(() => db.connection.prepare('DELETE FROM google_accounts').run()).toThrow();
    for (const name of ['shares_account', 'share_creation_requests_account', 'uploads_account_status', 'google_oauth_states_expiry']) {
      expect(db.connection.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('index', name)).toEqual({ name });
    }
    for (const table of ['google_accounts', 'google_oauth_client', 'google_oauth_states']) {
      expect(db.connection.pragma('table_list')).toContainEqual(expect.objectContaining({ name: table, strict: 1 }));
    }
    expect(db.connection.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'share_account_change%' OR name LIKE 'rate_limit%'").all()).toEqual([]);
    expect(db.connection.pragma('table_info(google_accounts)')).not.toContainEqual(expect.objectContaining({ name: 'root_lease_token' }));
    expect(db.connection.pragma('foreign_key_check')).toEqual([]);
  });
  it('constrains singleton client and hashed one-use OAuth state', () => {
    const insertClient = db.connection.prepare('INSERT INTO google_oauth_client VALUES (?, ?, ?, ?, ?, ?, ?)');
    expect(() => insertClient.run(2, 'client', 'cipher', 'iv', 'tag', 1, NOW)).toThrow();
    expect(() => insertClient.run(1, 'client', 'cipher', 'iv', 'tag', 0, NOW)).toThrow();
    insertClient.run(1, 'client', 'cipher', 'iv', 'tag', 1, NOW);
    expect(() => insertClient.run(1, 'client', 'cipher', 'iv', 'tag', 1, NOW)).toThrow();
    const insertState = db.connection.prepare('INSERT INTO google_oauth_states VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const hash of ['raw-state', 'g'.repeat(64), 'A'.repeat(64)]) {
      expect(() => insertState.run(hash, 'b'.repeat(64), 'cipher', 'iv', 'tag', 1, NOW)).toThrow();
      expect(() => insertState.run('a'.repeat(64), hash, 'cipher', 'iv', 'tag', 1, NOW)).toThrow();
    }
    insertState.run('a'.repeat(64), 'b'.repeat(64), 'cipher', 'iv', 'tag', 1, NOW);
    expect(() => insertState.run('a'.repeat(64), 'b'.repeat(64), 'cipher', 'iv', 'tag', 1, NOW)).toThrow();
  });
  it('snapshots fresh share inside admission and keeps old destinations on idempotent retries', () => {
    share(); account();
    const other = new UploaderDatabase(join(directory, 'test.sqlite'), () => new Date(NOW));
    try {
      const staleShare = db.getShare('share-1');
      const transaction = db.transaction.bind(db);
      const hook = vi.spyOn(db, 'transaction').mockImplementationOnce((work) => {
        other.connection.prepare("UPDATE shares SET account_id = ?, folder_id = 'folder_B' WHERE id = 'share-1'").run(SENDER_ID);
        return transaction(work);
      });
      const upload = db.createUpload(input({ sender_id: SENDER_ID }));
      hook.mockRestore();
      expect(staleShare).toMatchObject({ account_id: null, folder_id: 'drive_folder' });
      expect(upload).toMatchObject({ account_id: SENDER_ID, folder_id: 'folder_B' });
      other.connection.prepare("UPDATE shares SET account_id = NULL, folder_id = 'folder_C'").run();
      expect(db.createUpload(input({ sender_id: SENDER_ID }))).toEqual(upload);
      expect(() => db.createUpload(input({ sender_id: SENDER_ID, file_size: 101 }))).toThrow('CONFLICT');
      expect(() => db.createUpload(input())).toThrow('NOT_FOUND');
      expect(other.createUpload(input({ id: 'upload-2', idempotency_key: 'key-2', drive_file_id: 'drive-2' })))
        .toMatchObject({ account_id: null, folder_id: 'folder_C' });
      expect(db.getUpload(upload.id)).toEqual(upload);
      expect(() => db.createUpload({ ...input(), account_id: SENDER_ID } as never)).toThrow('Unknown database field');
      expect(() => db.createUpload({ ...input(), folder_id: 'attacker' } as never)).toThrow('Unknown database field');
      expect(() => db.updateUpload(upload.id, 'allocating', 'initiating', { folder_id: 'attacker' } as never)).toThrow('Unknown database field');
    } finally { other.close(); }
  });
  it('fails closed for new member-only admissions instead of defaulting to env', () => {
    member();
    expect(() => db.createUpload(input({ share_id: null, member_id: 'member-1' }))).toThrow('NOT_FOUND');
    expect(db.listUploads()).toEqual([]);
    expect(db.reservedBytes()).toBe(0);
  });
});

describe('durable share creation schema', () => {
  it('creates a STRICT table and the state/lease index on a fresh database', () => {
    expect(db.connection.pragma('table_list')).toContainEqual(expect.objectContaining({ name: 'share_creation_requests', strict: 1 }));
    expect(db.connection.pragma('foreign_key_list(share_creation_requests)')).toEqual([
      expect.objectContaining({ table: 'google_accounts', from: 'account_id', to: 'id', on_delete: 'NO ACTION' }),
    ]);
    expect(db.connection.prepare("SELECT sql FROM sqlite_master WHERE name = 'share_creation_requests_state_lease'").get())
      .toEqual({ sql: 'CREATE INDEX share_creation_requests_state_lease ON share_creation_requests(state, lease_expires_at)' });
    expect(db.connection.pragma('index_info(share_creation_requests_state_lease)')).toEqual([
      expect.objectContaining({ seqno: 0, name: 'state' }), expect.objectContaining({ seqno: 1, name: 'lease_expires_at' }),
    ]);
  });
  it('supports reservation, allocation, leasing and completion before a share exists', () => {
    const reserved = insertCreationRequest(db.connection);
    expect(db.listShares()).toEqual([]);
    db.connection.prepare('UPDATE share_creation_requests SET folder_id = ?, lease_token = ?, lease_expires_at = ?')
      .run('saved_child', SENDER_ID, '2026-11-03T10:01:00.000Z');
    expect(() => db.connection.prepare("UPDATE share_creation_requests SET state = 'completed'").run()).toThrow();
    db.connection.prepare("UPDATE share_creation_requests SET state = 'completed', lease_token = NULL, lease_expires_at = NULL").run();
    expect(db.connection.prepare('SELECT * FROM share_creation_requests').get())
      .toEqual({ ...reserved, folder_id: 'saved_child', state: 'completed' });
    const existing = db.createShare({ id: reserved.share_id, slug: reserved.share_slug, title: reserved.title, folder_id: 'saved_child' });
    expect(db.deleteShare(existing.id)).toBe(true);
    expect(db.connection.prepare('SELECT state FROM share_creation_requests').get()).toEqual({ state: 'completed' });
  });
  it('accepts manual requests with a folder and without auto-only fields', () => {
    const record = insertCreationRequest(db.connection, {
      folder_mode: 'manual', folder_id: 'manual_folder', parent_folder_id: null, folder_name: null,
      state: 'completed', passcode_hash: 'scrypt-salt-hash', expires_at: '2026-12-01T00:00:00.000Z',
    });
    expect(db.connection.prepare('SELECT * FROM share_creation_requests').get()).toEqual(record);
  });
  it.each([
    { folder_mode: 'unknown' }, { state: 'failed' },
    { parent_folder_id: null }, { folder_name: null },
    { folder_mode: 'manual', folder_id: null, parent_folder_id: null, folder_name: null },
    { folder_mode: 'manual', folder_id: 'manual', parent_folder_id: 'root', folder_name: null },
    { folder_mode: 'manual', folder_id: 'manual', parent_folder_id: null, folder_name: 'name' },
    { state: 'completed' },
    { state: 'completed', folder_id: 'child', lease_token: SENDER_ID, lease_expires_at: NOW },
    { lease_token: SENDER_ID }, { lease_expires_at: NOW },
    { title: '' }, { title: ' '.repeat(3) }, { title: 'a'.repeat(201) },
    { folder_name: '.' }, { folder_name: '..' }, { folder_name: 'a/b' }, { folder_name: 'a\\b' },
    { folder_id: '' }, { folder_id: 'bad/id' }, { folder_id: 'a'.repeat(201) },
    { parent_folder_id: '' }, { parent_folder_id: 'bad/id' },
    { max_file_bytes: 0 }, { max_file_bytes: 10737418241 }, { max_file_bytes: 1.5 }, { max_file_bytes: 'invalid' },
    { request_hash: 'a'.repeat(63) }, { request_hash: 'g'.repeat(64) },
    { share_slug: '' }, { share_slug: 'bad/slug' },
    ...['request_id', 'share_id', 'request_hash', 'title', 'max_file_bytes', 'share_slug', 'state', 'created_at', 'updated_at']
      .map((field) => ({ [field]: null })),
  ])('rejects invalid mode, state, lease or snapshot data: %j', (overrides) => {
    expect(() => insertCreationRequest(db.connection, overrides)).toThrow();
    expect(db.connection.prepare('SELECT * FROM share_creation_requests').all()).toEqual([]);
  });
  it('enforces canonical UUIDs, unique reserved identities, and non-null idempotency keys', () => {
    for (const field of ['idempotency_key', 'request_id', 'share_id', 'lease_token']) {
      for (const value of INVALID_SENDER_IDS) {
        const lease = field === 'lease_token' ? { lease_expires_at: NOW } : {};
        expect(() => insertCreationRequest(db.connection, { ...lease, [field]: value })).toThrow();
      }
    }
    expect(() => insertCreationRequest(db.connection, { idempotency_key: null })).toThrow();
    insertCreationRequest(db.connection);
    const different = {
      idempotency_key: '42345678-1234-4234-8234-123456789abc',
      request_id: '52345678-1234-4234-8234-123456789abc',
      share_id: '62345678-1234-4234-8234-123456789abc', share_slug: 'other-share',
    };
    for (const field of Object.keys(different)) {
      expect(() => insertCreationRequest(db.connection, { ...different, [field]: creationRequest()[field as keyof ReturnType<typeof creationRequest>] })).toThrow();
    }
    expect(() => insertCreationRequest(db.connection, different)).not.toThrow();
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
    const other = new UploaderDatabase(join(directory, 'test.sqlite'), () => new Date(NOW));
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

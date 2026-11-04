import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UploaderDatabase } from '../server/db.js';
import type { UploadStatus } from '../shared/contracts.js';
import { adminUploadsResponseSchema, analyticsResponseSchema, uploadersResponseSchema } from '../shared/contracts.js';
import { DashboardAggregateOverflowError, DashboardNotFoundError, DashboardStore } from '../server/dashboard-store.js';
import { UploadTelemetryStore } from '../server/upload-telemetry.js';

const time = '2026-01-02T00:00:00.000Z';
const from = '2026-01-01T00:00:00.000Z';
const to = '2026-01-03T00:00:00.000Z';
let db: UploaderDatabase;
let store: DashboardStore;
let shareId: string;
function seed(options: { sender?: string | null; member?: string; share?: string; name?: string; state?: UploadStatus;
  size?: number; mime?: string; created?: string; updated?: string; completed?: string } = {}) {
  const id = randomUUID();
  const state = options.state ?? 'completed';
  const terminal = ['completed', 'cancelled', 'expired', 'failed'].includes(state);
  const size = options.size ?? 100;
  db.connection.prepare(`INSERT INTO uploads (id,share_id,member_id,sender_id,idempotency_key,request_hash,
    drive_file_id,uploader_name,file_name,file_size,mime_type,status,google_offset,reserved_bytes,
    lease_expires_at,created_at,updated_at,completed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, options.share ?? shareId, options.member ?? null, options.sender ?? null, randomUUID(), 'hash-secret',
      randomUUID(), options.name ?? 'Same name', 'photo.png', size, options.mime ?? 'image/png', state,
      state === 'completed' ? size : 0, terminal ? 0 : size, to, options.created ?? time,
      options.updated ?? time, state === 'completed' ? options.completed ?? time : null);
  return id;
}
beforeEach(() => {
  db = new UploaderDatabase(':memory:', () => new Date(time));
  shareId = db.createShare({ title: 'Photos', folder_id: 'folder' }).id;
  store = new DashboardStore(db, { clock: () => new Date(time) });
});
afterEach(() => db.close());

describe('dashboard SQL aggregate and sender grouping', () => {
  it('aggregates >100 records, verified bytes and kinds across the full scope, not a page', () => {
    for (let i = 0; i < 137; i++) seed({ sender: randomUUID(), size: i + 1, mime: i % 2 ? 'video/mp4' : 'image/png' });
    for (const state of ['allocating', 'initiating', 'ready', 'verifying', 'retryable_error', 'cancel_requested', 'failed', 'expired', 'cancelled'] as const) seed({ state, size: 999 });
    const result = store.analytics();
    expect(result.completed).toEqual({ files: 137, bytes: 9453, byKind: { image: 69, video: 68, other: 0 }, senderGroups: 137 });
    expect(result.current).toEqual({ active: 6, failed: 1, expired: 1, cancelled: 1 });
    expect(analyticsResponseSchema.parse(result)).toEqual(result);
    expect(store.uploaders({ limit: 50 }).uploaders).toHaveLength(50);
  });

  it('uses [from,to) completed time and share scope while current counts ignore the date range', () => {
    const sender = randomUUID();
    seed({ sender, completed: from });
    seed({ sender, completed: to });
    seed({ sender, completed: '2025-12-31T23:59:59.999Z' });
    seed({ sender, state: 'ready', created: '2025-01-01T00:00:00.000Z' });
    seed({ sender, state: 'failed', created: '2025-01-01T00:00:00.000Z' });
    const otherShare = db.createShare({ title: 'Other', folder_id: 'other' }).id;
    seed({ share: otherShare });
    expect(store.analytics({ shareId, from, to })).toMatchObject({
      scope: { shareId, from, to }, completed: { files: 1, bytes: 100, senderGroups: 1 }, current: { active: 1, failed: 1 },
    });
    expect(store.uploaders({ shareId, from, to, limit: 100 }).uploaders[0]).toMatchObject({ completedFiles: 1, activeFiles: 1, failedFiles: 1 });
    expect(() => store.analytics({ shareId: randomUUID() })).toThrow(DashboardNotFoundError);
    expect(() => store.analytics({ from })).toThrow();
    expect(() => store.analytics({ from: to, to: from })).toThrow();
  });

  it('keeps same-name sessions separate; normalizes legacy names per share and preserves member grouping', () => {
    const a = randomUUID();
    const b = randomUUID();
    seed({ sender: a, name: 'Older', created: from });
    const newerIds = [seed({ sender: a, name: 'Newer', created: time }), seed({ sender: a, name: 'Newest tie', created: time })];
    seed({ sender: b, name: 'Older' });
    seed({ name: ' Café ' });
    seed({ name: 'Café' });
    seed({ name: 'café' });
    const otherShare = db.createShare({ title: 'Other', folder_id: 'other' }).id;
    seed({ name: 'Café', share: otherShare });
    const member = randomUUID();
    db.connection.prepare('INSERT INTO members VALUES (?,?,?,?,NULL,?)').run(member, 'legacy', 'Legacy', 'secret', time);
    seed({ member, name: 'Member before', created: from });
    seed({ member, name: 'Member now' });
    const result = store.uploaders({ limit: 100 });
    expect(result.uploaders).toHaveLength(6);
    const newestId = [...newerIds].sort().at(-1)!;
    expect(result.uploaders.find((row) => row.uploaderKey === `session:${a}`)).toMatchObject({
      identityKind: 'session', displayName: db.getUpload(newestId)!.uploader_name, nameVariantCount: 3, completedFiles: 3,
    });
    expect(result.uploaders.find((row) => row.uploaderKey === `member:${member}`)).toMatchObject({ identityKind: 'member', displayName: 'Member now', completedFiles: 2 });
    expect(result.uploaders.filter((row) => row.identityKind === 'legacy_name').map((row) => row.completedFiles).sort()).toEqual([1, 1, 2]);
    expect(store.analytics().completed.senderGroups).toBe(6);
    expect(uploadersResponseSchema.parse(result)).toEqual(result);
  });

  it('includes active-only senders in date-filtered rows, excludes failed-only/out-of-range completed but includes all without dates', () => {
    seed({ sender: randomUUID(), completed: '2025-01-01T00:00:00.000Z' });
    seed({ sender: randomUUID(), state: 'failed' });
    seed({ sender: randomUUID(), state: 'ready' });
    seed({ sender: randomUUID() });
    expect(store.analytics({ from, to }).completed.senderGroups).toBe(1);
    const rows = store.uploaders({ from, to, limit: 50 }).uploaders;
    expect(rows).toHaveLength(2);
    expect(rows.reduce((total, row) => total + row.activeFiles, 0)).toBe(1);
    expect(store.uploaders({ limit: 50 }).uploaders).toHaveLength(4);
  });

  it('pages all senders by key, allows page-size changes and rejects malformed or cross-filter cursors', () => {
    for (let i = 0; i < 123; i++) seed({ sender: randomUUID() });
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = store.uploaders({ limit: cursor ? 17 : 11, cursor });
      keys.push(...page.uploaders.map((row) => row.uploaderKey));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(keys).toHaveLength(123);
    expect(new Set(keys).size).toBe(123);
    expect(keys).toEqual([...keys].sort());
    const first = store.uploaders({ limit: 1 });
    for (const change of [{ shareId }, { from, to }]) expect(() => store.uploaders({ ...change, limit: 1, cursor: first.nextCursor! })).toThrow();
    for (const value of ['!', 'a'.repeat(1025), Buffer.from('{}').toString('base64url'),
      Buffer.from(JSON.stringify({ v: 9, filter: 'forged', last: ["'; DROP TABLE uploads;--"] })).toString('base64url')]) {
      expect(() => store.uploaders({ limit: 1, cursor: value })).toThrow();
    }
    expect(store.analytics().completed.files).toBe(123);
  });

  it('returns empty totals and fails closed instead of rounding unsafe aggregate values', () => {
    expect(store.analytics().completed).toEqual({ files: 0, bytes: 0, byKind: { image: 0, video: 0, other: 0 }, senderGroups: 0 });
    // Simulate a future very large dataset using a SQLite aggregate returning an exact bigint.
    db.connection.aggregate('sum', { start: 0n, step: (_total, _value) => BigInt(Number.MAX_SAFE_INTEGER) + 1n });
    seed();
    expect(() => store.analytics()).toThrow(DashboardAggregateOverflowError);
    expect(() => store.uploaders({ limit: 50 })).toThrow(DashboardAggregateOverflowError);
  });
});

describe('monitoring snapshots', () => {
  it('pages tied timestamps descending by id and binds cursors to state/share', () => {
    const ids = Array.from({ length: 115 }, () => seed({ state: 'ready', sender: randomUUID() })).sort().reverse();
    const completedId = seed();
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = store.uploads({ state: 'active', limit: 23, cursor });
      seen.push(...page.uploads.map((row) => row.id));
      expect(adminUploadsResponseSchema.parse(page)).toEqual(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(ids);
    expect(store.uploads({ state: 'terminal', limit: 50 }).uploads.map((row) => row.id)).toEqual([completedId]);
    const first = store.uploads({ state: 'active', limit: 1 });
    expect(() => store.uploads({ state: 'all', limit: 1, cursor: first.nextCursor! })).toThrow();
    expect(() => store.uploads({ shareId, state: 'active', limit: 1, cursor: first.nextCursor! })).toThrow();
    expect(() => store.uploaders({ limit: 1, cursor: first.nextCursor! })).toThrow();
    expect(() => store.uploads({ state: 'all', limit: 0 })).toThrow();
  });

  it('orders by creation time before id and applies share scope before pagination', () => {
    const old = seed({ state: 'ready', created: from });
    const recent = seed({ state: 'ready', created: to });
    const middle = seed({ state: 'ready', created: time });
    const other = db.createShare({ title: 'Other', folder_id: 'other' }).id;
    seed({ share: other, state: 'ready', created: to });
    const first = store.uploads({ shareId, state: 'all', limit: 2 });
    expect(first.uploads.map((row) => row.id)).toEqual([recent, middle]);
    const second = store.uploads({ shareId, state: 'all', limit: 2, cursor: first.nextCursor! });
    expect(second.uploads.map((row) => row.id)).toEqual([old]);
    expect(second.nextCursor).toBeNull();
    // Even a cursor with a matching filter fingerprint must have the right version/position shape.
    const data = JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8'));
    for (const patch of [{ v: 2 }, { last: ["'; DROP TABLE uploads;--", recent] }, { last: [time] }, { extra: true }]) {
      const cursor = Buffer.from(JSON.stringify({ ...data, ...patch })).toString('base64url');
      expect(() => store.uploads({ shareId, state: 'all', limit: 2, cursor })).toThrow();
    }
    expect(store.analytics().current.active).toBe(4);
  });

  it('joins observed data with live/stale/null semantics, never changes confirmed values and terminal server state wins', () => {
    let now = Date.parse(time);
    const telemetry = new UploadTelemetryStore({ clock: () => now });
    store = new DashboardStore(db, { telemetry, clock: () => new Date(now) });
    const id = seed({ sender: randomUUID(), state: 'ready' });
    const upload = db.getUpload(id)!;
    expect(store.uploads({ state: 'active', limit: 50 }).uploads[0].observed).toBeNull();
    telemetry.record(upload, { sequence: 0, observedBytes: 100, phase: 'uploading' });
    let snapshot = store.uploads({ state: 'active', limit: 50 }).uploads[0];
    expect(snapshot).toMatchObject({ state: 'ready', googleOffset: 0, observed: { bytes: 100, freshness: 'live' } });
    now += 10_001;
    snapshot = store.uploads({ state: 'active', limit: 50 }).uploads[0];
    expect(snapshot.observed?.freshness).toBe('stale');
    expect(db.getUpload(id)).toEqual(upload);
    db.connection.prepare("UPDATE uploads SET status='completed',google_offset=file_size,reserved_bytes=0,completed_at=? WHERE id=?").run(time, id);
    snapshot = store.uploads({ state: 'terminal', limit: 50 }).uploads[0];
    expect(snapshot).toMatchObject({ state: 'completed', googleOffset: 100, observed: null });
    expect(telemetry.get(upload)).toBeNull();
    expect(Object.keys(snapshot).sort()).toEqual(['id', 'shareId', 'uploaderKey', 'uploaderName', 'name', 'mimeType', 'sizeBytes', 'state', 'googleOffset', 'createdAt', 'completedAt', 'lastErrorCode', 'observed'].sort());
  });
});

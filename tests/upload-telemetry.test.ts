import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SHARE_COOKIE, AuthService, hashPin } from '../server/auth.js';
import type { IssuedSession } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { TELEMETRY_MAX_ENTRIES, TELEMETRY_TTL_MS, UploadTelemetryStore, createUploadTelemetryRouter } from '../server/upload-telemetry.js';
import type { TelemetryUpload } from '../server/upload-telemetry.js';

const origin = 'https://uploader.example';
const sample = { sequence: 0, observedBytes: 50, phase: 'uploading' };
let now = Date.parse('2026-01-01T00:00:00.000Z');

beforeEach(() => { now = Date.parse('2026-01-01T00:00:00.000Z'); });

function snapshot(): TelemetryUpload {
  return { id: randomUUID(), sender_id: randomUUID(), status: 'ready', file_size: 100 };
}

describe('bounded observed telemetry store', () => {
  it('accepts only newer sequences, permits rollback bytes and never exposes its identity/sequence', () => {
    const store = new UploadTelemetryStore({ clock: () => now });
    const upload = snapshot();
    expect(store.get(upload)).toBeNull();
    expect(store.record(upload, { ...sample, sequence: 10 })).toEqual({ accepted: true, receivedAt: new Date(now).toISOString() });
    now += 1000;
    for (const sequence of [9, 10]) {
      expect(store.record(upload, { ...sample, sequence, observedBytes: 99 })).toEqual({ accepted: false, receivedAt: null });
    }
    expect(store.get(upload)).toEqual({ bytes: 50, phase: 'uploading', receivedAt: '2026-01-01T00:00:00.000Z', freshness: 'live' });
    expect(store.record(upload, { ...sample, sequence: 11, observedBytes: 20, phase: 'retrying' }).accepted).toBe(true);
    const observed = store.get(upload)!;
    expect(observed).toMatchObject({ bytes: 20, phase: 'retrying' });
    observed.bytes = 99;
    expect(store.get(upload)?.bytes).toBe(20);
    expect(store.get({ ...upload, sender_id: randomUUID() })).toBeNull();
    expect(store.record(upload, { ...sample, sequence: Number.MAX_SAFE_INTEGER }).accepted).toBe(true);
    expect(store.record(upload, { ...sample, sequence: Number.MAX_SAFE_INTEGER }).accepted).toBe(false);
  });

  it('uses server receipt time: live through 10s, stale thereafter, expires at 10 minutes without stale refresh', () => {
    const store = new UploadTelemetryStore({ clock: () => now });
    const upload = snapshot();
    store.record(upload, sample);
    now += 10_000;
    expect(store.get(upload)?.freshness).toBe('live');
    now++;
    expect(store.get(upload)?.freshness).toBe('stale');
    expect(store.record(upload, sample).accepted).toBe(false);
    now += TELEMETRY_TTL_MS - 10_002;
    expect(store.get(upload)?.freshness).toBe('stale');
    now++;
    expect(store.get(upload)).toBeNull();
    expect(store.record(upload, sample).accepted).toBe(true);
    expect(new UploadTelemetryStore().get(upload)).toBeNull();
  });

  it('caps the default map at 1024, updates existing entries when full and reclaims TTL entries', () => {
    const store = new UploadTelemetryStore({ clock: () => now });
    const uploads = Array.from({ length: TELEMETRY_MAX_ENTRIES + 1 }, snapshot);
    for (const upload of uploads.slice(0, TELEMETRY_MAX_ENTRIES)) expect(store.record(upload, sample).accepted).toBe(true);
    expect(store.record(uploads[TELEMETRY_MAX_ENTRIES], sample)).toEqual({ accepted: false, receivedAt: null });
    now++;
    expect(store.record(uploads[0], { ...sample, sequence: 1 }).accepted).toBe(true);
    expect(store.get(uploads[1])?.bytes).toBe(50);
    now += TELEMETRY_TTL_MS - 1;
    expect(store.record(uploads[TELEMETRY_MAX_ENTRIES], sample).accepted).toBe(true);
    expect(store.get(uploads[0])).not.toBeNull();
    expect(store.get(uploads[1])).toBeNull();
    for (const maxEntries of [0, -1, 1.5, 1025, Infinity]) expect(() => new UploadTelemetryStore({ maxEntries })).toThrow(TypeError);
  });

  it('clears client terminal signals without touching server state; ignores stale signals', () => {
    const store = new UploadTelemetryStore({ clock: () => now, maxEntries: 1 });
    const upload = snapshot();
    store.record(upload, { ...sample, sequence: 2 });
    expect(store.record(upload, { ...sample, sequence: 1, phase: 'cancelled' }).accepted).toBe(false);
    expect(store.get(upload)).not.toBeNull();
    let sequence = 3;
    for (const phase of ['failed', 'cancelled']) {
      expect(store.record(upload, { ...sample, sequence: sequence++, phase }).accepted).toBe(true);
      expect(store.get(upload)).toBeNull();
      expect(upload.status).toBe('ready');
      expect(store.record(upload, sample).accepted).toBe(false);
      expect(store.record(upload, { ...sample, sequence: sequence++ }).accepted).toBe(true);
    }
    for (const status of ['completed', 'cancelled', 'expired', 'failed'] as const) {
      expect(store.get({ ...upload, status })).toBeNull();
      expect(store.record({ ...upload, status }, sample)).toEqual({ accepted: false, receivedAt: null });
      expect(store.record(upload, sample).accepted).toBe(true);
    }
    expect(store.record({ ...upload, sender_id: null }, sample).accepted).toBe(false);
  });

  it('rejects invalid samples without mutating existing observations', () => {
    const store = new UploadTelemetryStore({ clock: () => now });
    const upload = snapshot();
    store.record(upload, sample);
    const before = store.get(upload);
    for (const invalid of [null, [], {}, { ...sample, sequence: -1 }, { ...sample, sequence: 0.1 },
      { ...sample, sequence: Number.MAX_SAFE_INTEGER + 1 }, { ...sample, observedBytes: NaN },
      { ...sample, observedBytes: Infinity }, { ...sample, observedBytes: -1 }, { ...sample, observedBytes: 0.5 },
      { ...sample, observedBytes: 101 }, { ...sample, phase: 'completed' }, { ...sample, receivedAt: 'forged' },
      { ...sample, senderId: upload.sender_id }]) {
      expect(() => store.record(upload, invalid)).toThrow();
      expect(store.get(upload)).toEqual(before);
    }
  });
});

describe('progress endpoint trust boundary', () => {
  let db: UploaderDatabase;
  let auth: AuthService;
  let store: UploadTelemetryStore;
  let app: express.Express;
  let session: IssuedSession;
  let shareId: string;
  let id: string;
  const cookie = (identity: IssuedSession) => `${SHARE_COOKIE}=${identity.token}`;
  const post = (body: object = sample, identity = session, uploadId = id) => request(app).post(`/api/uploads/${uploadId}/progress`)
    .set('Origin', origin).set('Cookie', cookie(identity)).set('X-CSRF-Token', identity.csrfToken).send(body);

  beforeEach(async () => {
    db = new UploaderDatabase(':memory:', () => new Date(now));
    shareId = db.createShare({ slug: 'photos', title: 'Photos', folder_id: 'folder' }).id;
    auth = new AuthService({ shares: db, adminPassword: 'long admin test password', sessionPepper: 'p'.repeat(32), clock: () => now });
    session = (await auth.unlockShare('photos', ''))!;
    id = db.createUpload({ share_id: shareId, sender_id: session.senderId, idempotency_key: randomUUID(),
      uploader_name: 'Same name', file_name: 'photo.png', file_size: 100, mime_type: 'image/png' }).id;
    store = new UploadTelemetryStore({ clock: () => now });
    app = express();
    app.use('/api', createUploadTelemetryRouter({ db, auth, store, appOrigin: origin, clock: () => now }));
  });
  afterEach(() => db.close());

  it('returns allowlisted observations and cannot mutate DB status, offsets, reservations or lease', async () => {
    const before = db.getUpload(id)!;
    now += 1000;
    const response = await post({ ...sample, observedBytes: 100 });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ accepted: true, receivedAt: new Date(now).toISOString() });
    expect(store.get(before)).toEqual({ bytes: 100, phase: 'uploading', receivedAt: new Date(now).toISOString(), freshness: 'live' });
    expect(db.getUpload(id)).toEqual(before);
    for (const phase of ['paused', 'preparing', 'retrying', 'verifying', 'failed', 'cancelled']) {
      expect((await post({ ...sample, sequence: now++, phase })).status).toBe(200);
      expect(db.getUpload(id)).toEqual(before);
    }
    db.updateUpload(id, 'allocating', 'failed');
    const terminal = db.getUpload(id)!;
    expect((await post()).body).toEqual({ accepted: false, receivedAt: null });
    expect(store.get(terminal)).toBeNull();
    expect(db.getUpload(id)).toEqual(terminal);
  });

  it('authenticates before upload lookup: invalid/revoked/expired/PIN-rotated sessions return 401', async () => {
    for (const uploadId of [id, randomUUID()]) {
      expect((await request(app).post(`/api/uploads/${uploadId}/progress`).set('Origin', origin).send(sample)).status).toBe(401);
      expect((await post(sample, { ...session, token: 'x'.repeat(43) }, uploadId)).status).toBe(401);
    }
    const admin = (await auth.loginAdmin('long admin test password'))!;
    expect((await post(sample, admin)).status).toBe(401);
    expect((await request(app).post(`/api/uploads/${id}/progress`).set('Origin', origin)
      .set('Cookie', `${cookie(session)}; ${cookie(session)}`).set('X-CSRF-Token', session.csrfToken).send(sample)).status).toBe(401);
    auth.revoke(session.token);
    expect((await post()).status).toBe(401);
    session = (await auth.unlockShare('photos', ''))!;
    now += 8 * 60 * 60_000;
    expect((await post()).status).toBe(401);
    session = (await auth.unlockShare('photos', ''))!;
    db.updateShare(shareId, { passcode_hash: await hashPin('1234') });
    expect((await post()).status).toBe(401);
    expect(store.get(db.getUpload(id)!)).toBeNull();
  });

  it('hides other shares, other same-name sender sessions, absent uploads and legacy null ownership with 404', async () => {
    expect((await post()).status).toBe(200);
    const before = store.get(db.getUpload(id)!);
    const other = (await auth.unlockShare('photos', ''))!;
    expect((await post(sample, other)).status).toBe(404);
    db.createShare({ slug: 'other', title: 'Other', folder_id: 'folder-2' });
    const otherShare = (await auth.unlockShare('other', ''))!;
    expect((await post(sample, otherShare)).status).toBe(404);
    expect((await post(sample, session, randomUUID())).status).toBe(404);
    const legacy = db.createUpload({ share_id: shareId, idempotency_key: randomUUID(), uploader_name: 'Same name',
      file_name: 'old.png', file_size: 100, mime_type: 'image/png' });
    expect((await post(sample, session, legacy.id)).status).toBe(404);
    expect(store.get(db.getUpload(id)!)).toEqual(before);
  });

  it('requires same-origin JSON and CSRF, rejects unknown fields and oversized or malformed JSON', async () => {
    const path = `/api/uploads/${id}/progress`;
    for (const requestOrigin of [undefined, 'https://evil.example']) {
      let req = request(app).post(path).set('Cookie', cookie(session)).set('X-CSRF-Token', session.csrfToken);
      if (requestOrigin) req = req.set('Origin', requestOrigin);
      expect((await req.send(sample)).status).toBe(403);
    }
    expect((await request(app).post(path).set('Origin', origin).set('Cookie', cookie(session)).send(sample)).status).toBe(403);
    expect((await post(sample, { ...session, csrfToken: 'wrong' })).status).toBe(403);
    expect((await request(app).post(path).set('Origin', origin).set('Cookie', cookie(session))
      .set('X-CSRF-Token', session.csrfToken).type('text').send('hello')).status).toBe(415);
    for (const invalid of [{ ...sample, observedBytes: 101 }, { ...sample, phase: 'completed' }, { ...sample, uploadUrl: 'secret' },
      { ...sample, sequence: 1.5 }, { ...sample, observedBytes: -1 }]) expect((await post(invalid)).status).toBe(400);
    expect((await post({ ...sample, padding: 'x'.repeat(16_384) })).status).toBe(413);
    expect((await request(app).post(path).set('Origin', origin).set('Cookie', cookie(session))
      .set('X-CSRF-Token', session.csrfToken).type('json').send('{')).status).toBe(400);
    expect(store.get(db.getUpload(id)!)).toBeNull();
  });

  it('limits all requests per authenticated sender across uploads, with actual Retry-After and independent buckets', async () => {
    for (let i = 0; i < 180; i++) expect((await post()).status).toBe(200);
    now += 12_345;
    const limited = await post(sample, session, randomUUID());
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('48');
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterMs: 47_655 });
    const other = (await auth.unlockShare('photos', ''))!;
    expect((await post(sample, other)).status).toBe(404);
    now += 47_655;
    expect((await post({ ...sample, sequence: 1 })).status).toBe(200);
  });
});

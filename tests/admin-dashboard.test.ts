import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, SHARE_COOKIE, AuthService } from '../server/auth.js';
import type { IssuedSession } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { DashboardStore } from '../server/dashboard-store.js';
import { createAdminDashboardRouter } from '../server/admin-dashboard.js';
import type { DashboardDriveStatusReader } from '../server/admin-dashboard.js';
import { UploadTelemetryStore } from '../server/upload-telemetry.js';
import { securityError } from '../server/security.js';
import type { DriveStatusQuery, DriveStatusResponse } from '../shared/contracts.js';

const origin = 'https://uploader.example';
const time = '2026-01-02T00:00:00.000Z';
const paths = ['analytics', 'uploaders', 'uploads', 'drive-status'];
let db: UploaderDatabase;
let auth: AuthService;
let app: express.Express;
let admin: IssuedSession;
let shareId: string;
let id: string;
let now: number;
let store: DashboardStore;
let telemetry: UploadTelemetryStore;
let driveStatus: DashboardDriveStatusReader;
function mount(reader?: DashboardDriveStatusReader) {
  const result = express();
  result.use('/api', createAdminDashboardRouter({ auth, store, shares: db, appOrigin: origin,
    driveStatus: reader, clock: () => new Date(now) }));
  result.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    securityError(res, 500, 'INTERNAL_ERROR');
  });
  return result;
}
const get = (path: string) => request(app).get(`/api/admin/${path}`).set('Cookie', `${ADMIN_COOKIE}=${admin.token}`);

beforeEach(async () => {
  now = Date.parse(time);
  db = new UploaderDatabase(':memory:', () => new Date(now));
  shareId = db.createShare({ slug: 'photos', title: 'Photos', folder_id: 'secret-folder', passcode_hash: null }).id;
  auth = new AuthService({ shares: db, adminPassword: 'long admin test password', sessionPepper: 'p'.repeat(32), clock: () => now });
  admin = (await auth.loginAdmin('long admin test password'))!;
  id = db.createUpload({ share_id: shareId, sender_id: randomUUID(), idempotency_key: randomUUID(),
    uploader_name: '<script>Sender</script>', file_name: 'photo.png', file_size: 100, mime_type: 'image/png' }).id;
  db.connection.prepare(`UPDATE uploads SET session_ciphertext='secret-cipher',session_iv='secret-iv',session_tag='secret-tag',
    key_version=1,drive_file_id='secret-drive-id' WHERE id=?`).run(id);
  telemetry = new UploadTelemetryStore({ clock: () => now });
  store = new DashboardStore(db, { telemetry, clock: () => new Date(now) });
  driveStatus = { getStatus: vi.fn((query: DriveStatusQuery): DriveStatusResponse => ({
    generatedAt: new Date(now).toISOString(), scope: query.shareId ? 'share' : 'default', shareId: query.shareId ?? null,
    state: 'unavailable', checkedAt: time, lastSuccessAt: null, stale: false, errorCode: 'DRIVE_UNAVAILABLE',
  })) };
  app = mount(driveStatus);
});
afterEach(() => db.close());

describe('admin-only dashboard read routes', () => {
  it('requires a live admin session for every route, including before query validation', async () => {
    const sender = (await auth.unlockShare('photos', ''))!;
    for (const path of paths) {
      expect((await request(app).get(`/api/admin/${path}?unknown=1`)).status).toBe(401);
      expect((await request(app).get(`/api/admin/${path}`).set('Cookie', `${SHARE_COOKIE}=${sender.token}`)).status).toBe(401);
      expect((await request(app).get(`/api/admin/${path}`).set('Cookie', `${ADMIN_COOKIE}=${sender.token}`)).status).toBe(401);
      expect((await request(app).get(`/api/admin/${path}`).set('Cookie', `${ADMIN_COOKIE}=${admin.token}; ${ADMIN_COOKIE}=${admin.token}`)).status).toBe(401);
      expect((await get(path)).status).toBe(200);
    }
    auth.revoke(admin.token);
    expect((await get('analytics')).status).toBe(401);
    admin = (await auth.loginAdmin('long admin test password'))!;
    now += 8 * 60 * 60_000;
    for (const path of paths) expect((await get(path)).status).toBe(401);
  });

  it('preserves same-origin and no-store guards', async () => {
    for (const path of paths) {
      const response = await get(path).set('Origin', origin);
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect((await get(path).set('Origin', 'https://attacker.example')).status).toBe(403);
      expect((await get(path).set('Sec-Fetch-Site', 'cross-site')).status).toBe(403);
    }
  });

  it('rejects unknown/duplicate/malformed filters, limits and cursor inputs', async () => {
    const invalid = [
      'analytics?shareId=invalid', 'analytics?from=2026-01-01T00:00:00.000Z',
      'analytics?from=2026-01-03T00:00:00.000Z&to=2026-01-02T00:00:00.000Z',
      'analytics?from=not-a-date&to=not-a-date', 'analytics?shareId=x&shareId=y',
      'analytics?unknown=x', 'uploaders?limit=0', 'uploaders?limit=101', 'uploaders?limit=1.5',
      'uploaders?limit=1&limit=2', 'uploaders?cursor=invalid', 'uploaders?cursor=x&cursor=y',
      'uploads?state=ready', 'uploads?limit=NaN', 'uploads?limit=Infinity', 'uploads?state=active&state=terminal',
      'uploads?from=2026-01-01T00:00:00.000Z', 'drive-status?folderId=secret-folder', 'drive-status?shareId=x&shareId=y',
    ];
    for (const path of invalid) {
      const response = await get(path);
      expect(response.status, path).toBe(400);
      expect(response.body.error.code).toBe('INVALID_REQUEST');
    }
    for (const path of paths) expect((await get(`${path}?shareId=${randomUUID()}`)).status).toBe(404);
    expect(driveStatus.getStatus).not.toHaveBeenCalled();
  });

  it('returns a strict monitoring allowlist without capability, credentials or DB internals', async () => {
    telemetry.record(db.getUpload(id)!, { sequence: 0, observedBytes: 50, phase: 'paused' });
    const response = await get(`uploads?shareId=${shareId}`);
    expect(response.status).toBe(200);
    expect(response.body.uploads).toEqual([{
      id, shareId, uploaderKey: `session:${db.getUpload(id)!.sender_id}`, uploaderName: '<script>Sender</script>',
      name: 'photo.png', mimeType: 'image/png', sizeBytes: 100, state: 'allocating', googleOffset: 0,
      createdAt: time, completedAt: null, lastErrorCode: null,
      observed: { bytes: 50, phase: 'paused', receivedAt: time, freshness: 'live' },
    }]);
    for (const path of paths) {
      const body = JSON.stringify((await get(path)).body);
      for (const secret of ['secret-cipher', 'secret-iv', 'secret-tag', 'secret-drive-id', 'secret-folder', admin.token,
        'uploadUrl', 'session_ciphertext', 'request_hash', 'idempotency_key', 'lease_expires_at', 'csrfToken', 'passcode_hash']) {
        expect(body).not.toContain(secret);
      }
    }
  });

  it('reads cached Drive status by validated scope without requiring upstream availability', async () => {
    expect((await get('analytics')).body.current.active).toBe(1);
    const response = await get(`drive-status?shareId=${shareId}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ generatedAt: time, scope: 'share', shareId, state: 'unavailable',
      checkedAt: time, lastSuccessAt: null, stale: false, errorCode: 'DRIVE_UNAVAILABLE' });
    expect(driveStatus.getStatus).toHaveBeenCalledWith({ shareId });
    app = mount();
    expect((await get('drive-status')).body).toEqual({ generatedAt: time, scope: 'default', shareId: null,
      state: 'unknown', checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null });
  });

  it('serves pagination cursors and rejects reuse with different filters', async () => {
    db.createUpload({ share_id: shareId, sender_id: randomUUID(), idempotency_key: randomUUID(),
      uploader_name: 'Other', file_name: 'other.png', file_size: 100, mime_type: 'image/png' });
    for (const path of ['uploads', 'uploaders']) {
      const first = await get(`${path}?limit=1`);
      expect(first.status).toBe(200);
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await get(`${path}?limit=1&cursor=${first.body.nextCursor}`);
      expect(second.status).toBe(200);
      expect(second.body[path][0]).not.toEqual(first.body[path][0]);
      expect(second.body.nextCursor).toBeNull();
      expect((await get(`${path}?shareId=${shareId}&cursor=${first.body.nextCursor}`)).status).toBe(400);
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { randomUUID } from 'node:crypto';
import { AuthService, SHARE_COOKIE } from '../server/auth.js';
import { DashboardStore } from '../server/dashboard-store.js';
import { DriveStatusCache } from '../server/drive-status.js';
import { UploadTelemetryStore } from '../server/upload-telemetry.js';
import { UploaderDatabase } from '../server/db.js';
import { configuredPort, startServer } from '../server/main.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';
import { GoogleAccountsStore } from '../server/google-accounts-store.js';
import { GoogleOAuthService } from '../server/google-oauth.js';
import { DbDriveRegistry } from '../server/drive-registry.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { ShareAccountChangeService } from '../server/share-account-change.js';

const origin = 'https://uploader.example.test';
const password = 'test-admin-password-only';
let db: UploaderDatabase;
let staticDir: string;
let app: ReturnType<typeof createApp>;
let ready: boolean;
let auth: AuthService;
let uploads: UploadService;

beforeEach(() => {
  db = new UploaderDatabase();
  staticDir = mkdtempSync(join(tmpdir(), 'uploader-app-'));
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><div id="root">SPA fixture</div>');
  writeFileSync(join(staticDir, 'entry.js'), 'console.log("fixture");');
  auth = new AuthService({ shares: db, adminPassword: password, sessionPepper: 'p'.repeat(32) });
  uploads = new UploadService({ db, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1),
    instanceId: 'test-instance', drive: { checkFolderAccess: vi.fn(), generateFileId: vi.fn(), createResumableUploadSession: vi.fn(), verifyFile: vi.fn() } });
  ready = true;
  app = createApp({ appOrigin: origin, auth, uploads, staticDir, isReady: () => ready });
});
afterEach(() => { db.close(); rmSync(staticDir, { recursive: true, force: true }); });

async function login() {
  return request(app).post('/api/auth/login').set('Origin', origin).send({ password }).expect(200);
}

describe('same-origin composition', () => {
  it('serves entrypoint and static assets with restrictive security headers', async () => {
    for (const route of ['/', '/admin', '/admin/', '/admin/activity', '/admin/activity/', '/admin/google', '/admin/google/', '/s/share-slug', '/s/share-slug/']) {
      const response = await request(app).get(route).expect(200);
      expect(response.text).toContain('SPA fixture');
      expect(response.headers['content-security-policy']).toContain("connect-src 'self' https://www.googleapis.com");
      expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['x-powered-by']).toBeUndefined();
    }
    await request(app).get('/entry.js').expect('Content-Type', /javascript/u).expect(200);
  });

  it('never falls back to HTML for unknown APIs, assets or invalid SPA routes', async () => {
    for (const route of ['/api/missing', '/missing.js', '/admin/extra', '/s/slug/extra', '/.env']) {
      const response = await request(app).get(route).expect(404);
      expect(response.body.error.code).toBe('NOT_FOUND');
      expect(response.text).not.toContain('SPA fixture');
    }
  });

  it('mounts auth and admin upload routers with cookie and CSRF protection', async () => {
    await request(app).get('/api/admin/shares').expect(401);
    const response = await login();
    const cookie = response.headers['set-cookie'][0].split(';')[0];
    expect(response.headers['set-cookie'][0]).toMatch(/Secure; SameSite=Strict/u);
    await request(app).get('/api/admin/shares').set('Cookie', cookie).expect(200, { shares: [] });
    await request(app).post('/api/auth/logout').set('Origin', origin).set('Cookie', cookie).send({}).expect(403);
    await request(app).post('/api/auth/logout').set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', response.body.csrfToken).send({}).expect(204);
    await request(app).get('/api/auth/session').set('Cookie', cookie).expect(401);
  });

  it.each([false, true])('shares telemetry with all dashboard routes (explicit injection: %s)', async (injected) => {
    const share = db.createShare({ title: 'V2 share', folder_id: 'private-folder', slug: 'v2-share' });
    const sender = (await auth.unlockShare(share.slug, ''))!;
    const upload = db.createUpload({ share_id: share.id, sender_id: sender.senderId!, idempotency_key: randomUUID(),
      uploader_name: 'Sender', file_name: 'photo.png', mime_type: 'image/png', file_size: 100 });
    if (injected) {
      const telemetry = new UploadTelemetryStore();
      app = createApp({ appOrigin: origin, auth, uploads, staticDir, telemetry, dashboard: new DashboardStore(db, { telemetry }) });
    }
    const path = `/api/uploads/${upload.id}/progress`;
    const sample = { sequence: 0, observedBytes: 50, phase: 'uploading' };
    const cookie = `${SHARE_COOKIE}=${sender.token}`;
    await request(app).post(path).set('Origin', origin).send(sample).expect(401);
    await request(app).post(path).set('Origin', origin).set('Cookie', cookie).send(sample).expect(403);
    await request(app).post(path).set('Origin', 'https://attacker.example').set('Cookie', cookie)
      .set('X-CSRF-Token', sender.csrfToken).send(sample).expect(403);
    const progress = await request(app).post(path).set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', sender.csrfToken).send(sample).expect(200);
    expect(progress.body).toEqual({ accepted: true, receivedAt: expect.any(String) });
    expect(progress.headers['cache-control']).toBe('no-store');
    const admin = await login();
    const adminCookie = admin.headers['set-cookie'][0].split(';')[0];
    for (const route of ['analytics', 'uploaders', 'uploads', 'drive-status']) {
      await request(app).get(`/api/admin/${route}`).expect(401);
      await request(app).get(`/api/admin/${route}`).set('Cookie', cookie).expect(401);
      const response = await request(app).get(`/api/admin/${route}`).set('Cookie', adminCookie).expect(200);
      expect(response.headers['cache-control']).toBe('no-store');
      if (route === 'uploads') expect(response.body.uploads[0].observed).toMatchObject({ bytes: 50, phase: 'uploading', freshness: 'live' });
      if (route === 'analytics') expect(response.body.current.active).toBe(1);
      if (route === 'uploaders') expect(response.body.uploaders[0].uploaderKey).toBe(`session:${sender.senderId}`);
      if (route === 'drive-status') expect(response.body).toMatchObject({ state: 'unknown', stale: true });
    }
    expect(db.getUpload(upload.id)).toEqual(upload);
  });

  it('uses the injected scoped Drive cache without duplicating folder probes', async () => {
    const share = db.createShare({ title: 'Scoped share', folder_id: 'share-folder', slug: 'scoped-share' });
    const checkFolderAccess = vi.fn(async () => undefined);
    const status = new DriveStatusCache({ drive: { checkFolderAccess }, defaultFolderId: 'default-folder', shares: db });
    try {
      await status.refresh([share.id]);
      app = createApp({ appOrigin: origin, auth, uploads, staticDir, driveStatus: status });
      const admin = await login();
      const cookie = admin.headers['set-cookie'][0].split(';')[0];
      const defaultStatus = await request(app).get('/api/admin/drive-status').set('Cookie', cookie).expect(200);
      expect(defaultStatus.body).toMatchObject({ scope: 'default', shareId: null, state: 'connected', stale: false });
      const scopedStatus = await request(app).get(`/api/admin/drive-status?shareId=${share.id}`).set('Cookie', cookie).expect(200);
      expect(scopedStatus.body).toMatchObject({ scope: 'share', shareId: share.id, state: 'connected', stale: false });
      expect(checkFolderAccess.mock.calls).toEqual([['default-folder'], ['share-folder']]);
      expect(JSON.stringify(scopedStatus.body)).not.toContain('share-folder');
    } finally { await status.close(); }
  });

  it('switches a share to a DB account end-to-end with admin/CSRF and the target adapter', async () => {
    const store = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1));
    store.saveClient({ clientId: 'web-client', clientSecret: 'fixture-secret' });
    const account = store.upsertAccount({ email: 'target@example.test', displayName: 'Target', permissionId: 'target-permission',
      oauthClientId: 'web-client', refreshToken: 'target-token', rootFolderId: 'target-root' });
    store.activateAccount(account.id, account.updated_at);
    let child: Record<string, unknown> | undefined;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        expect(String(init?.body)).toContain('refresh_token=target-token');
        return Response.json({ access_token: 'target-access', expires_in: 3600 });
      }
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer target-access');
      if (url.includes('/generateIds')) return Response.json({ ids: ['target-child'] });
      if (url.includes('/about?')) return Response.json({ user: { permissionId: 'target-permission' }, storageQuota: {} });
      if (url.includes('/files/target-root?')) return Response.json({ id: 'target-root', mimeType: 'application/vnd.google-apps.folder',
        trashed: false, owners: [{ permissionId: 'target-permission' }], capabilities: { canAddChildren: true } });
      if (url.includes('/files/target-child?')) return child ? Response.json(child) : new Response('', { status: 404 });
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        expect(body.parents).toEqual(['target-root']);
        child = { id: 'target-child', name: body.name, mimeType: body.mimeType, parents: body.parents,
          trashed: false, owners: [{ permissionId: 'target-permission' }], capabilities: { canAddChildren: true }, appProperties: body.appProperties };
        return Response.json({ id: 'target-child' });
      }
      throw new Error('Unexpected mocked request');
    });
    const registry = new DbDriveRegistry(store, undefined, { fetch: fetcher });
    const share = db.createShare({ title: 'Switch me', slug: 'switch-me', folder_id: 'old-folder' });
    app = createApp({ appOrigin: origin, auth, uploads, staticDir, driveRegistry: registry,
      shareAccountChange: new ShareAccountChangeService({ db, registry, instanceId: 'fixture' }) });
    const path = `/api/admin/shares/${share.id}/account`;
    const body = { accountId: account.id, expectedAccountId: 'env' };
    await request(app).post(path).set('Origin', origin).send(body).expect(401);
    const admin = await login();
    const cookie = admin.headers['set-cookie'][0].split(';')[0];
    await request(app).post(path).set('Origin', origin).set('Cookie', cookie).send(body).expect(403);
    const changed = await request(app).post(path).set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', admin.body.csrfToken).send(body);
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ accountId: account.id, accountEmail: 'target@example.test' });
    expect(db.getShare(share.id)).toMatchObject({ account_id: account.id, folder_id: 'target-child' });
    const calls = fetcher.mock.calls.length;
    await request(app).post(path).set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', admin.body.csrfToken).send(body).expect(409);
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it('loads schema v4 before the app can serve requests', () => {
    expect(db.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
    expect(db.connection.prepare('PRAGMA table_info(uploads)').all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'sender_id' })]));
  });

  it('mounts public share metadata without exposing folder details', async () => {
    db.createShare({ title: 'Test share', folder_id: 'private-folder', slug: 'test-share' });
    const response = await request(app).get('/api/shares/test-share').expect(200);
    expect(response.body.title).toBe('Test share');
    expect(response.body.folderId).toBeUndefined();
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('rejects missing and foreign Origin before processing mutations', async () => {
    for (const supplied of [undefined, 'https://attacker.example']) {
      const call = request(app).post('/api/auth/login');
      if (supplied) call.set('Origin', supplied);
      const response = await call.send({ password }).expect(403);
      expect(response.body.error.code).toBe('FORBIDDEN_ORIGIN');
    }
  });

  it('rejects media bodies and media PUT endpoints', async () => {
    await request(app).post('/api/uploads').set('Origin', origin).set('Content-Type', 'video/mp4').send('media').expect(415);
    await request(app).put('/api/uploads/file').set('Origin', origin).send({}).expect(415);
    await request(app).get('/api/shares/slug').set('Content-Type', 'application/json').send('{}').expect(415);
  });

  it('bounds JSON bodies, including chunked bodies', async () => {
    const response = await request(app).post('/api/auth/login').set('Origin', origin).send({ password: 'x'.repeat(17 * 1024) }).expect(413);
    expect(response.body.error.code).toBe('INVALID_REQUEST');
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const chunked = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const call = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port,
          path: '/api/auth/login', method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' } }, (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => { body += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body }));
        });
        call.on('error', reject);
        call.write(JSON.stringify({ password: 'x'.repeat(17 * 1024) }));
        call.end();
      });
      expect(chunked.status).toBe(413);
      expect(JSON.parse(chunked.body).error.requestId).toEqual(expect.any(String));
    } finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it('returns sanitized JSON errors for malformed and compressed requests', async () => {
    const response = await request(app).post('/api/auth/login').set('Origin', origin)
      .set('Content-Type', 'application/json').send('{"secret-value":').expect(400);
    expect(response.text).not.toContain('secret-value');
    expect(response.text).not.toContain('SyntaxError');
    await request(app).post('/api/auth/login').set('Origin', origin)
      .set('Content-Encoding', 'gzip').send({ password }).expect(415);
  });

  it('keeps liveness independent from cached readiness and checks SQLite', async () => {
    await request(app).get('/health/live').expect(200, { status: 'ok' });
    await request(app).get('/health/ready').expect(200, { status: 'ok' });
    ready = false;
    await request(app).get('/health/ready').expect(503, { status: 'unavailable' });
    await request(app).get('/health/live').expect(200);
    ready = true;
    const prepare = vi.spyOn(db.connection, 'prepare').mockImplementation(() => { throw new Error('private DB error'); });
    await request(app).get('/health/ready').expect(503, { status: 'unavailable' });
    prepare.mockRestore();
  });
});

describe('Google account app boundaries', () => {
  let store: GoogleAccountsStore;
  let oauth: GoogleOAuthService;
  beforeEach(() => {
    store = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1));
    oauth = new GoogleOAuthService(store, { connect: vi.fn() }, { appOrigin: origin });
    app = createApp({ appOrigin: origin, auth, uploads, staticDir,
      googleAccounts: { store, oauth, registry: new DbDriveRegistry(store) } });
  });

  it('allows only the exact GET callback before the cross-site guard, without admin cookies', async () => {
    const callback = vi.spyOn(oauth, 'callback').mockResolvedValue({ connected: false,
      code: 'OAUTH_DENIED', setCookie: '', redirect: '/untrusted' });
    const response = await request(app).get('/api/admin/google/callback?state=fixture&error=access_denied')
      .set('Sec-Fetch-Site', 'cross-site').set('Origin', 'https://accounts.google.com').expect(303);
    expect(response.headers.location).toBe('/admin?google=error&code=OAUTH_DENIED');
    expect(response.headers['set-cookie'][0]).toContain('Max-Age=0');
    expect(callback).toHaveBeenCalledWith('state=fixture&error=access_denied', undefined);
    for (const path of ['/api/admin/google/callback/', '/API/admin/google/callback',
      '/api/admin/google/Callback', '/api/admin/google/callback/extra', '/api/admin/google/accounts', '/api/auth/session']) {
      await request(app).get(path).set('Sec-Fetch-Site', 'cross-site').expect(403);
    }
    await request(app).head('/api/admin/google/callback').set('Sec-Fetch-Site', 'cross-site').expect(403);
    await request(app).post('/api/admin/google/callback').set('Sec-Fetch-Site', 'cross-site').send({}).expect(403);
    expect(callback).toHaveBeenCalledOnce();
  });

  it('shares login/logout auth and enforces CSRF and the client-password attempt limiter', async () => {
    await request(app).get('/api/admin/google/client').expect(401);
    const admin = await login();
    const cookie = admin.headers['set-cookie'][0].split(';')[0];
    const body = { clientId: 'fixture.apps.googleusercontent.com', clientSecret: 'fixture-secret', currentPassword: password };
    await request(app).get('/api/admin/google/client').set('Cookie', cookie).expect(200);
    await request(app).put('/api/admin/google/client').set('Origin', origin).set('Cookie', cookie).send(body).expect(403);
    await request(app).put('/api/admin/google/client').set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', admin.body.csrfToken).send(body).expect(200);
    expect(store.getClient()?.clientId).toBe(body.clientId);
    for (let attempt = 0; attempt < 4; attempt++) {
      await request(app).put('/api/admin/google/client').set('Origin', origin).set('Cookie', cookie)
        .set('X-CSRF-Token', admin.body.csrfToken).send({ ...body, currentPassword: 'wrong-password' }).expect(401);
    }
    await request(app).put('/api/admin/google/client').set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', admin.body.csrfToken).send(body).expect(429);
    await request(app).post('/api/auth/logout').set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', admin.body.csrfToken).send({}).expect(204);
    await request(app).get('/api/admin/google/accounts').set('Cookie', cookie).expect(401);
  });

  it('opens JSON PUT only for the exact client path and preserves parsing/body caps', async () => {
    for (const path of ['/api/admin/google/client/', '/api/admin/google/Client', '/api/admin/google/accounts', '/api/uploads/file']) {
      await request(app).put(path).set('Origin', origin).send({}).expect(415);
    }
    await request(app).put('/api/admin/google/client').set('Origin', origin).set('Content-Type', 'text/plain').send('secret').expect(415);
    const malformed = await request(app).put('/api/admin/google/client').set('Origin', origin)
      .set('Content-Type', 'application/json').send('{"secret":').expect(400);
    expect(malformed.text).not.toContain('secret');
    await request(app).put('/api/admin/google/client').set('Origin', origin).send({ json: 'x'.repeat(17 * 1024) }).expect(413);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const call = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port,
          path: '/api/admin/google/client', method: 'PUT', headers: { Origin: origin, 'Content-Type': 'application/json' } }, response => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        });
        call.on('error', reject);
        call.write(JSON.stringify({ json: 'x'.repeat(17 * 1024) }));
        call.end();
      });
      expect(status).toBe(413);
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    await request(app).put('/api/admin/google/client').set('Origin', origin).set('Content-Encoding', 'gzip').send({}).expect(415);
  });
});

describe('runtime lifecycle', () => {
  it('validates configured ports and defaults to 3000', () => {
    expect(configuredPort(undefined)).toBe(3000);
    expect(configuredPort('8080')).toBe(8080);
    for (const value of ['', '0', '65536', '-1', '3.5', '3000junk']) expect(() => configuredPort(value)).toThrow('Invalid PORT');
  });

  it('awaits asynchronous resource cleanup during shutdown', async () => {
    let finish!: () => void;
    const close = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const runtime = await startServer({ app, port: 0, host: '127.0.0.1', runMaintenance: async () => {}, close });
    try {
      let stopped = false;
      const shutdown = runtime.shutdown().then(() => { stopped = true; });
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      expect(stopped).toBe(false);
      finish();
      await shutdown;
      expect(stopped).toBe(true);
    } finally { finish?.(); await runtime.shutdown(); }
  });

  it('schedules single-flight reconciliation and drains it before closing resources', async () => {
    let finish!: () => void;
    const maintenance = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const close = vi.fn();
    const runtime = await startServer({ app, port: 0, host: '127.0.0.1', runMaintenance: maintenance, close, maintenanceMs: 10 });
    try {
      await vi.waitFor(() => expect(maintenance).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 35));
      expect(maintenance).toHaveBeenCalledTimes(1);
      const shutdown = runtime.shutdown();
      expect(runtime.shutdown()).toBe(shutdown);
      expect(close).not.toHaveBeenCalled();
      finish();
      await shutdown;
      expect(close).toHaveBeenCalledTimes(1);
      expect(runtime.server.listening).toBe(false);
    } finally { finish?.(); await runtime.shutdown(); }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.js';
import { AuthService } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { configuredPort, startServer } from '../server/main.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';

const origin = 'https://uploader.example.test';
const password = 'test-admin-password-only';
let db: UploaderDatabase;
let staticDir: string;
let app: ReturnType<typeof createApp>;
let ready: boolean;

beforeEach(() => {
  db = new UploaderDatabase();
  staticDir = mkdtempSync(join(tmpdir(), 'uploader-app-'));
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><div id="root">SPA fixture</div>');
  writeFileSync(join(staticDir, 'entry.js'), 'console.log("fixture");');
  const auth = new AuthService({ shares: db, adminPassword: password, sessionPepper: 'p'.repeat(32) });
  const uploads = new UploadService({ db, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1),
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
    for (const route of ['/', '/admin', '/admin/', '/s/share-slug', '/s/share-slug/']) {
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

describe('runtime lifecycle', () => {
  it('validates configured ports and defaults to 3000', () => {
    expect(configuredPort(undefined)).toBe(3000);
    expect(configuredPort('8080')).toBe(8080);
    for (const value of ['', '0', '65536', '-1', '3.5', '3000junk']) expect(() => configuredPort(value)).toThrow('Invalid PORT');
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

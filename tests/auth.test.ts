import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, SHARE_COOKIE, AuthService, createAuthRouter, hashPassword, hashPin, verifyPassword } from '../server/auth.js';
import type { ShareRecord } from '../server/db.js';

const origin = 'https://uploader.example';
const password = 'a long admin password for tests';
const pepper = 'a separate session pepper of at least 32 bytes';
let now: number;
let share: ShareRecord;
let auth: AuthService;
function app() {
  const server = express();
  server.use(express.json({ limit: '16kb' }));
  server.use('/api/auth', createAuthRouter(auth, origin));
  server.post('/upload/:id', auth.requireShare((req) => req.params.id as string), (_req, res) => res.json({ ok: true }));
  return server;
}
function cookie(response: request.Response): string {
  return (response.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
}
beforeEach(async () => {
  now = Date.parse('2026-01-01T00:00:00.000Z');
  share = { id: 'share-1', slug: 'photos', title: 'Photos', folder_id: 'folder', passcode_hash: await hashPin('123456'), max_file_bytes: 1000, expires_at: null, created_at: new Date(now).toISOString(), active: true };
  auth = new AuthService({ shares: { getShare: (id) => id === share.id ? share : undefined, getShareBySlug: (slug) => slug === share.slug ? share : undefined }, adminPassword: password, sessionPepper: pepper, clock: () => now });
});

describe('scrypt credentials', () => {
  it('uses random salts, verifies the exact secret, and rejects malformed or expensive hashes', async () => {
    const hash = await hashPassword(password);
    expect(hash).not.toContain(password);
    expect(hash).not.toBe(await hashPassword(password));
    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword(`${password} `, hash)).toBe(false);
    for (const invalid of ['plaintext', hash.replace('16384', '1073741824'), `${hash}$extra`, null]) {
      expect(await verifyPassword(password, invalid)).toBe(false);
    }
    expect(await verifyPassword('a'.repeat(1025), hash)).toBe(false);
    expect(await verifyPassword({}, hash)).toBe(false);
  });
  it('fails closed for missing configuration and reads admin credentials from environment', async () => {
    vi.stubEnv('ADMIN_PASSWORD', password);
    vi.stubEnv('SESSION_PEPPER', pepper);
    try {
      const configured = new AuthService({ shares: { getShare: () => undefined, getShareBySlug: () => undefined } });
      expect(await configured.loginAdmin(password)).toBeDefined();
      expect(() => new AuthService({ shares: { getShare: () => undefined, getShareBySlug: () => undefined }, adminPassword: '', sessionPepper: pepper })).toThrow('ADMIN_PASSWORD');
      expect(() => new AuthService({ shares: { getShare: () => undefined, getShareBySlug: () => undefined }, adminPassword: password, sessionPepper: 'short' })).toThrow('SESSION_PEPPER');
    } finally { vi.unstubAllEnvs(); }
  });
});

describe('opaque admin and share sessions', () => {
  it('issues random admin credentials and rejects wrong passwords, tampering and cross-role access', async () => {
    expect(await auth.loginAdmin('incorrect')).toBeUndefined();
    const first = (await auth.loginAdmin(password))!;
    const second = (await auth.loginAdmin(password))!;
    expect(first.token).not.toBe(second.token);
    expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(auth.authenticate(first.token, 'admin')?.csrfToken).toBe(first.csrfToken);
    expect(auth.authenticate(`${first.token}x`, 'admin')).toBeUndefined();
    expect(auth.authenticate(first.token, 'share', share.id)).toBeUndefined();
    auth.revoke(first.token);
    expect(auth.authenticate(first.token, 'admin')).toBeUndefined();
  });
  it('enforces idle and absolute expiry even with activity', async () => {
    const idle = (await auth.loginAdmin(password))!;
    now += 8 * 60 * 60_000;
    expect(auth.authenticate(idle.token, 'admin')).toBeUndefined();
    const active = (await auth.loginAdmin(password))!;
    for (let i = 0; i < 3; i++) { now += 7 * 60 * 60_000; expect(auth.authenticate(active.token, 'admin')).toBeDefined(); }
    now += 3 * 60 * 60_000;
    expect(auth.authenticate(active.token, 'admin')).toBeUndefined();
  });
  it('binds PIN access to one live share and revokes it on PIN change/deactivation', async () => {
    expect(await auth.unlockShare(share.slug, 'wrong')).toBeUndefined();
    expect(await auth.unlockShare('missing', '123456')).toBeUndefined();
    const session = (await auth.unlockShare(share.slug, '123456'))!;
    expect(auth.authenticate(session.token, 'share', share.id)).toBeDefined();
    expect(auth.authenticate(session.token, 'share', 'other')).toBeUndefined();
    expect(auth.authenticate(session.token, 'admin')).toBeUndefined();
    share.passcode_hash = await hashPin('654321');
    expect(auth.authenticate(session.token, 'share', share.id)).toBeUndefined();
    const changed = (await auth.unlockShare(share.slug, '654321'))!;
    share.active = false;
    expect(auth.authenticate(changed.token, 'share', share.id)).toBeUndefined();
    expect(await auth.unlockShare(share.slug, '654321')).toBeUndefined();
  });
  it('does not issue access when a PIN changes while verification is pending', async () => {
    const pending = auth.unlockShare(share.slug, '123456');
    share.passcode_hash = null;
    expect(await pending).toBeUndefined();
  });
  it('rejects expired shares, caps sessions and expires existing access with the share', async () => {
    share.expires_at = new Date(now + 1000).toISOString();
    const session = (await auth.unlockShare(share.slug, '123456'))!;
    expect(session.expiresAt).toBe(now + 1000);
    now += 1000;
    expect(auth.authenticate(session.token, 'share', share.id)).toBeUndefined();
    expect(await auth.unlockShare(share.slug, '123456')).toBeUndefined();
    const limited = new AuthService({ shares: { getShare: () => share, getShareBySlug: () => share }, adminPassword: password, sessionPepper: pepper, maxSessions: 1 });
    await limited.loginAdmin(password);
    await expect(limited.loginAdmin(password)).rejects.toThrow('capacity');
  });
});

describe('HTTP authentication boundary', () => {
  it('sets a host-only HttpOnly Secure cookie without leaking the token in JSON', async () => {
    const response = await request(app()).post('/api/auth/login').set('Origin', origin).send({ password }).expect(200);
    const setCookie = response.headers['set-cookie'][0];
    for (const flag of [ADMIN_COOKIE, 'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) expect(setCookie).toContain(flag);
    expect(setCookie).not.toContain('Domain=');
    expect(response.body).toEqual({ role: 'admin', csrfToken: expect.any(String) });
    expect(response.headers['cache-control']).toBe('no-store');
  });
  it('requires origin, strict input and generic failure; limits login attempts', async () => {
    const server = app();
    await request(server).post('/api/auth/login').send({ password }).expect(403);
    await request(server).post('/api/auth/login').set('Origin', 'https://evil.example').send({ password }).expect(403);
    await request(server).post('/api/auth/login').set('Origin', origin).send({ password, role: 'admin' }).expect(400);
    for (let i = 0; i < 4; i++) {
      const response = await request(server).post('/api/auth/login').set('Origin', origin).send({ password: 'wrong' }).expect(401);
      expect(response.body.error.code).toBe('AUTH_REQUIRED');
      expect(JSON.stringify(response.body)).not.toContain(password);
    }
    await request(server).post('/api/auth/login').set('Origin', origin).send({ password }).expect(429);
  });
  it('requires CSRF on logout, rejects duplicate cookies, and revokes sessions', async () => {
    const server = app();
    const response = await request(server).post('/api/auth/login').set('Origin', origin).send({ password }).expect(200);
    const sessionCookie = cookie(response);
    await request(server).get('/api/auth/session').set('Cookie', sessionCookie).expect(200);
    await request(server).get('/api/auth/session').set('Cookie', `${sessionCookie}; ${sessionCookie}`).expect(401);
    await request(server).post('/api/auth/logout').set('Origin', origin).set('Cookie', sessionCookie).expect(403);
    const logout = await request(server).post('/api/auth/logout').set('Origin', origin).set('Cookie', sessionCookie).set('X-CSRF-Token', response.body.csrfToken).expect(204);
    expect(logout.headers['set-cookie'][0]).toContain('Expires=Thu, 01 Jan 1970');
    await request(server).get('/api/auth/session').set('Cookie', sessionCookie).expect(401);
  });
  it('issues share-only cookies and checks upload CSRF and share identity', async () => {
    const server = app();
    const unlocked = await request(server).post('/api/auth/shares/photos/unlock').set('Origin', origin).send({ passcode: '123456' }).expect(200);
    expect(unlocked.headers['set-cookie'][0]).toContain(SHARE_COOKIE);
    const credential = cookie(unlocked);
    await request(server).get('/api/auth/session').set('Cookie', credential).expect(401);
    await request(server).post('/upload/share-1').set('Cookie', credential).expect(403);
    await request(server).post('/upload/share-1').set('Cookie', credential).set('X-CSRF-Token', unlocked.body.csrfToken).expect(200);
    await request(server).post('/upload/other').set('Cookie', credential).set('X-CSRF-Token', unlocked.body.csrfToken).expect(401);
  });
});

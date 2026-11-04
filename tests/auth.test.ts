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
  server.post('/upload/:id', auth.requireShare((req) => req.params.id as string), (_req, res) => res.json({ ok: true, senderId: res.locals.auth.senderId }));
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
    expect(first).not.toHaveProperty('senderId');
    expect(auth.authenticate(first.token, 'admin')).not.toHaveProperty('senderId');
    expect(auth.authenticate(first.token, 'admin')?.csrfToken).toBe(first.csrfToken);
    expect(auth.authenticate(`${first.token}x`, 'admin')).toBeUndefined();
    expect(auth.authenticate(first.token, 'share', share.id)).toBeUndefined();
    auth.revoke(first.token);
    expect(auth.authenticate(first.token, 'admin')).toBeUndefined();
  });
  it('assigns each unlock an independent UUIDv4 sender identity and preserves it during the session', async () => {
    for (const pin of ['123456', null]) {
      if (pin === null) share.passcode_hash = null;
      const first = (await auth.unlockShare(share.slug, pin ?? 'unused'))!;
      const second = (await auth.unlockShare(share.slug, pin ?? 'unused'))!;
      expect(first.senderId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
      expect(second.senderId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
      expect(first.senderId).not.toBe(second.senderId);
      expect(first.senderId).not.toBe(first.token);
      expect(first.senderId).not.toBe(first.csrfToken);
      now += 60_000;
      expect(auth.authenticate(first.token, 'share', share.id)).toEqual({ role: 'share', shareId: share.id, senderId: first.senderId, csrfToken: first.csrfToken });
    }
  });
  it('expires share sender identities on idle/absolute deadlines and loses them on restart', async () => {
    const idle = (await auth.unlockShare(share.slug, '123456'))!;
    now += 8 * 60 * 60_000;
    expect(auth.authenticate(idle.token, 'share', share.id)).toBeUndefined();
    const active = (await auth.unlockShare(share.slug, '123456'))!;
    for (let i = 0; i < 3; i++) {
      now += 7 * 60 * 60_000;
      expect(auth.authenticate(active.token, 'share', share.id)?.senderId).toBe(active.senderId);
    }
    now += 3 * 60 * 60_000;
    expect(auth.authenticate(active.token, 'share', share.id)).toBeUndefined();
    const beforeRestart = (await auth.unlockShare(share.slug, '123456'))!;
    const restarted = new AuthService({ shares: { getShare: () => share, getShareBySlug: () => share }, adminPassword: password, sessionPepper: pepper, clock: () => now });
    expect(restarted.authenticate(beforeRestart.token, 'share', share.id)).toBeUndefined();
    const afterRestart = (await restarted.unlockShare(share.slug, '123456'))!;
    expect(afterRestart.senderId).not.toBe(beforeRestart.senderId);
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
    expect(changed.senderId).not.toBe(session.senderId);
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

describe('share cookie authentication without a share ID', () => {
  it.each([true, false])('resolves a share identity and refreshes idle expiry (PIN protected: %s)', async (protectedByPin) => {
    if (!protectedByPin) share.passcode_hash = null;
    const session = (await auth.unlockShare(share.slug, '123456'))!;
    const identity = { role: 'share', shareId: share.id, senderId: session.senderId, csrfToken: session.csrfToken };
    now += 7 * 60 * 60_000;
    expect(auth.authenticateShare(session.token)).toEqual(identity);
    now += 7 * 60 * 60_000;
    expect(auth.authenticateShare(session.token)).toEqual(identity);
  });
  it('rejects malformed, tampered, unknown, admin and revoked cookies', async () => {
    const session = (await auth.unlockShare(share.slug, '123456'))!;
    const tampered = `${session.token[0] === 'A' ? 'B' : 'A'}${session.token.slice(1)}`;
    for (const invalid of [undefined, null, {}, 123, '', 'a'.repeat(42), 'a'.repeat(44), '!'.repeat(43), `${SHARE_COOKIE}=${session.token}`, tampered]) {
      expect(auth.authenticateShare(invalid)).toBeUndefined();
    }
    const admin = (await auth.loginAdmin(password))!;
    expect(auth.authenticateShare(admin.token)).toBeUndefined();
    expect(auth.authenticate(admin.token, 'admin')).toBeDefined();
    const restarted = new AuthService({ shares: { getShare: () => share, getShareBySlug: () => share }, adminPassword: password, sessionPepper: pepper, clock: () => now });
    expect(restarted.authenticateShare(session.token)).toBeUndefined();
    auth.revoke(session.token);
    expect(auth.authenticateShare(session.token)).toBeUndefined();
  });
  it('enforces idle and absolute session expiry at their exact deadlines', async () => {
    const idle = (await auth.unlockShare(share.slug, '123456'))!;
    now += 8 * 60 * 60_000;
    expect(auth.authenticateShare(idle.token)).toBeUndefined();
    const active = (await auth.unlockShare(share.slug, '123456'))!;
    for (let i = 0; i < 3; i++) {
      now += 7 * 60 * 60_000;
      expect(auth.authenticateShare(active.token)).toBeDefined();
    }
    now += 3 * 60 * 60_000;
    expect(auth.authenticateShare(active.token)).toBeUndefined();
  });
  it.each(['deleted', 'inactive', 'expired', 'invalid expiry'])('revokes access when the database share is %s', async (state) => {
    const session = (await auth.unlockShare(share.slug, '123456'))!;
    const original = { ...share };
    if (state === 'deleted') share.id = 'another-share';
    if (state === 'inactive') share.active = false;
    if (state === 'expired') share.expires_at = new Date(now).toISOString();
    if (state === 'invalid expiry') share.expires_at = 'invalid';
    expect(auth.authenticateShare(session.token)).toBeUndefined();
    share = original;
    expect(auth.authenticateShare(session.token)).toBeUndefined();
  });
  it('expires a cookie at the share deadline set when issued', async () => {
    share.expires_at = new Date(now + 1000).toISOString();
    const session = (await auth.unlockShare(share.slug, '123456'))!;
    expect(auth.authenticateShare(session.token)).toBeDefined();
    now += 1000;
    expect(auth.authenticateShare(session.token)).toBeUndefined();
  });
  it.each(['rotated', 'removed', 'added'])('revokes access when a PIN hash is %s', async (change) => {
    if (change === 'added') share.passcode_hash = null;
    const session = (await auth.unlockShare(share.slug, '123456'))!;
    const originalHash = share.passcode_hash;
    share.passcode_hash = change === 'removed' ? null : await hashPin('654321');
    expect(auth.authenticateShare(session.token)).toBeUndefined();
    share.passcode_hash = originalHash;
    expect(auth.authenticateShare(session.token)).toBeUndefined();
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
  it('rejects client-supplied sender IDs and replaces sender identity on another unlock', async () => {
    const server = app();
    const senderId = '11111111-1111-4111-8111-111111111111';
    await request(server).post('/api/auth/shares/photos/unlock').set('Origin', origin).send({ passcode: '123456', senderId }).expect(400);
    const first = await request(server).post('/api/auth/shares/photos/unlock').set('Origin', origin).send({ passcode: '123456' }).expect(200);
    expect(first.body).toEqual({ csrfToken: expect.any(String) });
    const firstUpload = await request(server).post('/upload/share-1').set('Cookie', cookie(first)).set('X-CSRF-Token', first.body.csrfToken).send({ senderId }).expect(200);
    expect(firstUpload.body.senderId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(firstUpload.body.senderId).not.toBe(senderId);
    const second = await request(server).post('/api/auth/shares/photos/unlock').set('Origin', origin).set('Cookie', cookie(first)).send({ passcode: '123456' }).expect(200);
    await request(server).post('/upload/share-1').set('Cookie', cookie(first)).set('X-CSRF-Token', first.body.csrfToken).expect(401);
    const secondUpload = await request(server).post('/upload/share-1').set('Cookie', cookie(second)).set('X-CSRF-Token', second.body.csrfToken).expect(200);
    expect(secondUpload.body.senderId).not.toBe(firstUpload.body.senderId);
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

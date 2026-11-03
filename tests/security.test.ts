import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { constantTimeEqual, createRateLimiter, csrfProtection, originGuard, safeAuditEvent, securityHeaders, validateOrigin } from '../server/security.js';

const origin = 'https://uploader.example';
function guarded() {
  const app = express();
  app.use(securityHeaders());
  app.use(originGuard(origin));
  app.all('/api', (_req, res) => res.json({ ok: true }));
  return app;
}
describe('same-origin/CORS guard', () => {
  it('allows exact same-origin requests and originless reads only', async () => {
    const app = guarded();
    await request(app).get('/api').expect(200);
    await request(app).head('/api').expect(200);
    const response = await request(app).post('/api').set('Origin', origin).expect(200);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers.vary).toContain('Origin');
    for (const method of ['post', 'put', 'patch', 'delete'] as const) await request(app)[method]('/api').expect(403);
  });
  it('rejects null, suffix, subdomain, scheme and port confusion, even on GET', async () => {
    const app = guarded();
    for (const bad of ['null', 'https://uploader.example.evil', 'https://sub.uploader.example', 'http://uploader.example', 'https://uploader.example:444', `${origin}/`, `${origin}, https://evil.example`]) {
      const response = await request(app).get('/api').set('Origin', bad).expect(403);
      expect(response.body.error.code).toBe('FORBIDDEN_ORIGIN');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
    await request(app).post('/api').set('Origin', origin).set('Sec-Fetch-Site', 'cross-site').expect(403);
  });
  it('answers only allowlisted same-origin preflight methods and headers', async () => {
    const app = guarded();
    await request(app).options('/api').set('Origin', origin).set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'content-type, X-CSRF-Token, idempotency-key').expect(204);
    await request(app).options('/api').set('Origin', origin).set('Access-Control-Request-Method', 'TRACE').expect(403);
    await request(app).options('/api').set('Origin', origin).set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'Authorization').expect(403);
    await request(app).options('/api').set('Access-Control-Request-Method', 'POST').expect(403);
  });
  it('validates origin configuration rather than allowing wildcards or arbitrary CSP text', () => {
    expect(validateOrigin('http://localhost:3000')).toBe('http://localhost:3000');
    for (const invalid of ['*', 'null', 'https://example.com/path', 'https://user:pass@example.com', 'http://example.com', 'https://example.com?x=1', 'https://example.com#x', 'https://example.com;script-src *']) {
      expect(() => originGuard(invalid)).toThrow();
    }
    expect(() => securityHeaders(['https://*.google.com'])).toThrow();
    expect(() => securityHeaders(['http://localhost:3000'])).toThrow();
  });
});
describe('protective headers', () => {
  it('sets restrictive CSP, disables framing and prevents caching/referrer leakage', async () => {
    const app = express();
    app.use(securityHeaders(['https://www.googleapis.com']));
    app.get('/', (_req, res) => res.send('ok'));
    const response = await request(app).get('/').expect(200);
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(response.headers['permissions-policy']).toContain('camera=()');
    const csp = response.headers['content-security-policy'];
    for (const directive of ["default-src 'self'", "object-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "img-src 'self' blob:", "media-src 'self' blob:", "connect-src 'self' https://www.googleapis.com"]) expect(csp).toContain(directive);
    expect(csp).not.toContain('*');
    expect(csp).not.toContain('unsafe-inline');
  });
  it('includes protective headers on denied requests too', async () => {
    const response = await request(guarded()).post('/api').expect(403);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});
describe('bounded rate limiting', () => {
  it('returns 429 with Retry-After then resets exactly at the window boundary', async () => {
    let now = 100;
    const app = express();
    app.use(createRateLimiter({ limit: 2, windowMs: 1500, clock: () => now }));
    app.get('/', (_req, res) => res.send('ok'));
    await request(app).get('/').expect(200);
    await request(app).get('/').expect(200);
    const limited = await request(app).get('/').expect(429);
    expect(limited.headers['retry-after']).toBe('2');
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterMs: 1500, requestId: expect.any(String) });
    now += 1499;
    await request(app).get('/').expect(429);
    now++;
    await request(app).get('/').expect(200);
  });
  it('does not trust spoofed forwarding headers', async () => {
    const app = express();
    app.set('trust proxy', true);
    app.use(createRateLimiter({ limit: 1 }));
    app.get('/', (_req, res) => res.send('ok'));
    await request(app).get('/').set('X-Forwarded-For', '1.2.3.4').expect(200);
    await request(app).get('/').set('X-Forwarded-For', '5.6.7.8').expect(429);
  });
  it('fails closed when identity capacity is exhausted without evicting existing limits', async () => {
    let now = 0;
    const app = express();
    // Test-only identity resolver; production defaults to the direct socket peer.
    app.use(createRateLimiter({ limit: 1, maxKeys: 1, windowMs: 1000, clock: () => now, key: (req) => req.headers['x-test-key'] as string }));
    app.get('/', (_req, res) => res.send('ok'));
    await request(app).get('/').set('X-Test-Key', 'one').expect(200);
    await request(app).get('/').set('X-Test-Key', 'two').expect(429);
    await request(app).get('/').set('X-Test-Key', 'one').expect(429);
    now = 1000;
    await request(app).get('/').set('X-Test-Key', 'two').expect(200);
  });
  it('rejects invalid limiter configuration', () => {
    for (const value of [0, -1, NaN, Infinity, 1.5]) expect(() => createRateLimiter({ limit: value })).toThrow();
    expect(() => createRateLimiter({ maxKeys: 0 })).toThrow();
    expect(() => createRateLimiter({ windowMs: 0 })).toThrow();
  });
});
describe('CSRF and safe audit data', () => {
  it('requires a session-bound token on mutations only', async () => {
    const app = express();
    app.use(csrfProtection(() => 'session-bound-token'));
    app.all('/', (_req, res) => res.send('ok'));
    await request(app).get('/').expect(200);
    await request(app).post('/').expect(403);
    await request(app).post('/').set('X-CSRF-Token', 'incorrect').expect(403);
    await request(app).post('/').set('X-CSRF-Token', 'session-bound-token').expect(200);
    expect(constantTimeEqual('same', 'same')).toBe(true);
    expect(constantTimeEqual('same', 'diff')).toBe(false);
    expect(constantTimeEqual('same', 'longer')).toBe(false);
  });
  it('does not put arbitrary payloads, URL queries or cookies in audit events', () => {
    expect(safeAuditEvent('auth.login', 'failed', 'request-1')).toEqual({ event: 'auth.login', outcome: 'failed', requestId: 'request-1' });
    const event = safeAuditEvent('https://google.example/upload?upload_id=secret', 'Cookie: token=secret', '<script>');
    expect(event).toEqual({ event: 'redacted', outcome: 'redacted', requestId: 'redacted' });
  });
});

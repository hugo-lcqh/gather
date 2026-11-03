import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';

export function securityError(res: Response, status: number, code: string, retryAfterMs?: number): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ error: { code, message: code === 'RATE_LIMITED' ? 'Too many requests' : 'Request rejected', retryable: status === 429, requestId: randomUUID(), ...(retryAfterMs === undefined ? {} : { retryAfterMs }) } });
}
export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function validateOrigin(value: string): string {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.origin !== value || url.username || url.password ||
      (url.hostname !== '[::1]' && !/^[a-z0-9.-]+$/u.test(url.hostname))) throw new TypeError('Invalid APP_ORIGIN');
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new TypeError('APP_ORIGIN requires HTTPS');
  return value;
}
/** Same-origin API: no wildcard CORS, including on login. Missing Origin is only allowed on reads. */
export function originGuard(appOrigin: string): RequestHandler {
  const allowed = validateOrigin(appOrigin);
  return (req, res, next) => {
    const origin = req.headers.origin;
    const read = ['GET', 'HEAD'].includes(req.method);
    if ((origin !== undefined && origin !== allowed) || (!read && origin !== allowed) || req.headers['sec-fetch-site'] === 'cross-site') {
      securityError(res, 403, 'FORBIDDEN_ORIGIN');
      return;
    }
    res.vary('Origin');
    if (origin === allowed) {
      res.setHeader('Access-Control-Allow-Origin', allowed);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    }
    if (req.method === 'OPTIONS') {
      const method = req.headers['access-control-request-method'];
      const headers = req.headers['access-control-request-headers'];
      const allowedHeaders = ['content-type', 'x-csrf-token', 'idempotency-key'];
      if (typeof method !== 'string' || !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
          (headers !== undefined && (typeof headers !== 'string' || headers.split(',').some((header) => !allowedHeaders.includes(header.trim().toLowerCase()))))) {
        securityError(res, 403, 'FORBIDDEN_ORIGIN');
        return;
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, Idempotency-Key');
      res.status(204).end();
      return;
    }
    next();
  };
}
/** Upload hosts must come from the verified Google feasibility gate, not user input. */
export function securityHeaders(uploadOrigins: readonly string[] = []): RequestHandler {
  const origins = uploadOrigins.map((value) => {
    const origin = validateOrigin(value);
    if (!origin.startsWith('https://')) throw new TypeError('Upload origin requires HTTPS');
    return origin;
  });
  const csp = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'${origins.length ? ` ${origins.join(' ')}` : ''}; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
  return (_req, res, next) => {
    res.removeHeader('X-Powered-By');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    // HSTS belongs at the TLS edge; do not infer HTTPS from untrusted forwarding headers.
    next();
  };
}
export interface RateLimitOptions {
  limit?: number;
  windowMs?: number;
  maxKeys?: number;
  clock?: () => number;
  /** Override only with a trusted proxy-aware identity; never read X-Forwarded-For directly. */
  key?: (req: Request) => string;
}
/** Bounded, process-local fixed-window limiter. Restart clears buckets; use a durable store before multi-instance deployment. */
export function createRateLimiter(options: RateLimitOptions = {}): RequestHandler {
  const { limit = 50, windowMs = 15 * 60_000, maxKeys = 10_000, clock = Date.now, key = (req: Request) => req.socket.remoteAddress ?? 'unknown' } = options;
  for (const value of [limit, windowMs, maxKeys]) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid rate limit');
  const buckets = new Map<string, { count: number; expires: number }>();
  return (req, res, next) => {
    const now = clock();
    for (const [id, bucket] of buckets) if (bucket.expires <= now) buckets.delete(id);
    const id = key(req);
    let bucket = buckets.get(id);
    if (!bucket && buckets.size < maxKeys) {
      bucket = { count: 0, expires: now + windowMs };
      buckets.set(id, bucket);
    }
    if (!bucket || bucket.count >= limit) {
      const retryAfterMs = bucket ? bucket.expires - now : windowMs;
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
      securityError(res, 429, 'RATE_LIMITED', retryAfterMs);
      return;
    }
    bucket.count++;
    next();
  };
}
export function csrfProtection(expectedToken: (req: Request) => string | undefined): RequestHandler {
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) { next(); return; }
    const expected = expectedToken(req);
    const received = req.headers['x-csrf-token'];
    if (!expected || typeof received !== 'string' || received.length > 256 || !constantTimeEqual(received, expected)) {
      securityError(res, 403, 'AUTH_REQUIRED');
      return;
    }
    next();
  };
}
/** Allowlist logging: never copy request URLs, headers, bodies, filenames, or upstream responses. */
export function safeAuditEvent(event: string, outcome: string, requestId: string): Record<string, string> {
  const safe = (value: string) => /^[a-zA-Z0-9_.-]{1,128}$/u.test(value) ? value : 'redacted';
  return { event: safe(event), outcome: safe(outcome), requestId: safe(requestId) };
}

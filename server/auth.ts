import { createHash, createHmac, randomBytes, randomUUID, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type { ShareRecord } from './db.js';
import { constantTimeEqual, createRateLimiter, originGuard, securityError } from './security.js';

const SCRYPT_N = 16384;
const MAX_SECRET_BYTES = 1024;
export const ADMIN_COOKIE = '__Host-team_session';
export const SHARE_COOKIE = '__Host-team_share';
const IDLE_MS = 8 * 60 * 60_000;
const ABSOLUTE_MS = 24 * 60 * 60_000;
function validSecret(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= MAX_SECRET_BYTES;
}
function derive(secret: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    nodeScrypt(secret, salt, 64, { N: SCRYPT_N, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key));
  });
}
/** Versioned, salted scrypt format. Parameters are fixed/validated before running an expensive KDF. */
export async function hashPassword(secret: string): Promise<string> {
  if (!validSecret(secret)) throw new TypeError('Invalid secret');
  const salt = randomBytes(16);
  const key = await derive(secret, salt);
  return `scrypt$${SCRYPT_N}$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
}
export const hashPin = hashPassword;
export async function verifyPassword(secret: unknown, encoded: unknown): Promise<boolean> {
  if (!validSecret(secret) || typeof encoded !== 'string') return false;
  const match = /^scrypt\$16384\$8\$1\$([a-f0-9]{32})\$([a-f0-9]{128})$/u.exec(encoded);
  if (!match) return false;
  const actual = await derive(secret, Buffer.from(match[1], 'hex'));
  return timingSafeEqual(actual, Buffer.from(match[2], 'hex'));
}
export const verifyPin = verifyPassword;
export interface ShareLookup { getShare(id: string): ShareRecord | undefined; getShareBySlug(slug: string): ShareRecord | undefined }
export interface AuthOptions {
  shares: ShareLookup;
  adminPassword?: string;
  sessionPepper?: string;
  clock?: () => number;
  maxSessions?: number;
}
export interface SessionIdentity { role: 'admin' | 'share'; shareId?: string; senderId?: string; csrfToken: string }
export interface IssuedSession extends SessionIdentity { token: string; expiresAt: number }
interface StoredSession {
  role: 'admin' | 'share'; shareId?: string; senderId?: string; pinHash?: string | null;
  created: number; lastSeen: number; expires: number;
}
function tokenHash(token: string): string { return createHash('sha256').update(token).digest('hex'); }
function liveShare(share: ShareRecord | undefined, now: number): share is ShareRecord {
  return !!share && share.active && (share.expires_at === null || (Number.isFinite(Date.parse(share.expires_at)) && Date.parse(share.expires_at) > now));
}
/** Opaque hashed sessions are process-local: restarting intentionally logs everyone out. */
export class AuthService {
  private readonly adminHash: Promise<string>;
  private readonly pepper: string;
  private readonly clock: () => number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, StoredSession>();
  private readonly shares: ShareLookup;
  constructor(options: AuthOptions) {
    this.shares = options.shares;
    const password = options.adminPassword ?? process.env.ADMIN_PASSWORD;
    const pepper = options.sessionPepper ?? process.env.SESSION_PEPPER;
    if (!validSecret(password) || password.length < 14) throw new TypeError('ADMIN_PASSWORD must contain at least 14 characters');
    if (!validSecret(pepper) || Buffer.byteLength(pepper) < 32) throw new TypeError('SESSION_PEPPER must contain at least 32 bytes');
    this.pepper = pepper;
    this.adminHash = hashPassword(password);
    this.clock = options.clock ?? Date.now;
    this.maxSessions = options.maxSessions ?? 10_000;
    if (!Number.isSafeInteger(this.maxSessions) || this.maxSessions < 1) throw new TypeError('Invalid session capacity');
  }
  private csrf(token: string): string { return createHmac('sha256', this.pepper).update(`csrf:${token}`).digest('base64url'); }
  private issue(role: 'admin' | 'share', share?: ShareRecord): IssuedSession {
    const now = this.clock();
    for (const [key, session] of this.sessions) if (session.expires <= now || session.lastSeen + IDLE_MS <= now) this.sessions.delete(key);
    if (this.sessions.size >= this.maxSessions) throw new Error('Session capacity exceeded');
    const token = randomBytes(32).toString('base64url');
    const expires = Math.min(now + ABSOLUTE_MS, share?.expires_at ? Date.parse(share.expires_at) : Infinity);
    // Sender identity is independently random, never derived from a credential or client input.
    const identity = { role, ...(share ? { shareId: share.id, senderId: randomUUID() } : {}) };
    const session: StoredSession = { ...identity, created: now, lastSeen: now, expires, ...(share ? { pinHash: share.passcode_hash } : {}) };
    this.sessions.set(tokenHash(token), session);
    return { ...identity, token, csrfToken: this.csrf(token), expiresAt: expires };
  }
  /** Reauthenticate sensitive settings without allocating or replacing a session. */
  async verifyAdminPassword(password: unknown): Promise<boolean> {
    return verifyPassword(password, await this.adminHash);
  }
  async loginAdmin(password: unknown): Promise<IssuedSession | undefined> {
    if (!await this.verifyAdminPassword(password)) return undefined;
    return this.issue('admin');
  }
  async unlockShare(slug: string, pin: unknown): Promise<IssuedSession | undefined> {
    const share = this.shares.getShareBySlug(slug);
    // Use the same KDF even for a missing/disabled share to reduce enumeration signals.
    const pinHash = share?.passcode_hash;
    const hash = pinHash ?? await this.adminHash;
    const verified = await verifyPin(pin, hash);
    if (!liveShare(share, this.clock()) || (pinHash !== null && !verified)) return undefined;
    // Re-read after the asynchronous KDF so a concurrent PIN change/deactivation cannot issue stale access.
    const current = this.shares.getShare(share.id);
    if (!liveShare(current, this.clock()) || current.passcode_hash !== pinHash) return undefined;
    return this.issue('share', current);
  }
  authenticate(token: unknown, role: 'admin' | 'share', shareId?: string): SessionIdentity | undefined {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) return undefined;
    const key = tokenHash(token);
    const session = this.sessions.get(key);
    if (!session) return undefined;
    const now = this.clock();
    if (session.expires <= now || session.lastSeen + IDLE_MS <= now) { this.sessions.delete(key); return undefined; }
    if (session.role !== role || (role === 'share' && (!shareId || session.shareId !== shareId))) return undefined;
    if (role === 'share') {
      const share = this.shares.getShare(shareId!);
      if (!liveShare(share, now) || share.passcode_hash !== session.pinHash) { this.sessions.delete(key); return undefined; }
    }
    session.lastSeen = now;
    return { role, ...(session.shareId ? { shareId: session.shareId, senderId: session.senderId } : {}), csrfToken: this.csrf(token) };
  }
  /** Resolve the share from server-side session state, never from untrusted cookie data. */
  authenticateShare(cookieValue: unknown): SessionIdentity | undefined {
    if (typeof cookieValue !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(cookieValue)) return undefined;
    const session = this.sessions.get(tokenHash(cookieValue));
    if (session?.role !== 'share') return undefined;
    return this.authenticate(cookieValue, 'share', session.shareId);
  }
  revoke(token: unknown): void { if (typeof token === 'string' && token.length <= 128) this.sessions.delete(tokenHash(token)); }
  requireAdmin(): RequestHandler { return this.guard('admin'); }
  requireShare(shareId: (req: Request) => string): RequestHandler { return this.guard('share', shareId); }
  private guard(role: 'admin' | 'share', shareId?: (req: Request) => string): RequestHandler {
    return (req, res, next) => {
      const session = this.authenticate(readCookie(req, role === 'admin' ? ADMIN_COOKIE : SHARE_COOKIE), role, shareId?.(req));
      if (!session) { securityError(res, 401, 'AUTH_REQUIRED'); return; }
      const csrf = req.headers['x-csrf-token'];
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && (typeof csrf !== 'string' || csrf.length > 256 || !constantTimeEqual(csrf, session.csrfToken))) {
        securityError(res, 403, 'AUTH_REQUIRED'); return;
      }
      res.locals.auth = session;
      next();
    };
  }
}
export function readCookie(req: Request, name: string): string | undefined {
  const values = (req.headers.cookie ?? '').split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`));
  // Reject duplicate cookies rather than permitting parser-dependent credential selection.
  return values.length === 1 ? values[0].slice(name.length + 1) : undefined;
}
export function setSessionCookie(res: Response, name: typeof ADMIN_COOKIE | typeof SHARE_COOKIE, session: IssuedSession): void {
  res.cookie(name, session.token, { httpOnly: true, secure: true, sameSite: 'strict', path: '/', expires: new Date(session.expiresAt) });
}
function clearSessionCookie(res: Response, name: string): void {
  res.clearCookie(name, { httpOnly: true, secure: true, sameSite: 'strict', path: '/' });
}
function exactBody(body: unknown, field: string): body is Record<string, string> {
  return typeof body === 'object' && body !== null && !Array.isArray(body) && Object.keys(body).length === 1 && Object.hasOwn(body, field) && validSecret((body as Record<string, unknown>)[field]);
}
/** Mount at /api/auth after express.json({ limit: '16kb' }). Mount originGuard globally as well. */
export function createAuthRouter(auth: AuthService, appOrigin: string): Router {
  const router = Router();
  router.use(originGuard(appOrigin));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const attempts = createRateLimiter({ limit: 5 });
  router.post('/login', attempts, async (req, res) => {
    if (!exactBody(req.body, 'password')) { securityError(res, 400, 'INVALID_REQUEST'); return; }
    const session = await auth.loginAdmin(req.body.password);
    if (!session) { securityError(res, 401, 'AUTH_REQUIRED'); return; }
    auth.revoke(readCookie(req, ADMIN_COOKIE));
    setSessionCookie(res, ADMIN_COOKIE, session);
    res.json({ role: session.role, csrfToken: session.csrfToken });
  });
  router.get('/session', auth.requireAdmin(), (_req, res) => res.json(res.locals.auth));
  router.post('/logout', auth.requireAdmin(), (req, res) => {
    auth.revoke(readCookie(req, ADMIN_COOKIE));
    clearSessionCookie(res, ADMIN_COOKIE);
    res.status(204).end();
  });
  router.post('/shares/:slug/unlock', attempts, async (req, res) => {
    if (!exactBody(req.body, 'passcode') || !/^[a-zA-Z0-9_-]{1,128}$/u.test(req.params.slug as string)) { securityError(res, 400, 'INVALID_REQUEST'); return; }
    const session = await auth.unlockShare(req.params.slug as string, req.body.passcode);
    if (!session) { securityError(res, 401, 'AUTH_REQUIRED'); return; }
    auth.revoke(readCookie(req, SHARE_COOKIE));
    setSessionCookie(res, SHARE_COOKIE, session);
    res.json({ csrfToken: session.csrfToken });
  });
  return router;
}

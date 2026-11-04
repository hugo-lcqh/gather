import { Router, json } from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { SHARE_COOKIE, readCookie } from './auth.js';
import type { AuthService, SessionIdentity } from './auth.js';
import type { UploadRecord } from './db.js';
import { constantTimeEqual, createRateLimiter, originGuard, securityError } from './security.js';
import { ContractValidationError, uploadProgressRequestSchema, uuidV4Schema } from '../shared/contracts.js';
import type { ObservedUploadDto, UploadProgressResponse } from '../shared/contracts.js';

export const TELEMETRY_MAX_ENTRIES = 1024;
export const TELEMETRY_TTL_MS = 10 * 60_000;
export const TELEMETRY_LIVE_MS = 10_000;
export type TelemetryUpload = Pick<UploadRecord, 'id' | 'sender_id' | 'status' | 'file_size'>;
const terminal = new Set<UploadRecord['status']>(['completed', 'cancelled', 'expired', 'failed']);
interface Entry {
  senderId: string; sequence: number; observedBytes: number;
  phase: ObservedUploadDto['phase']; receivedAt: number;
}
export interface UploadTelemetryReader { get(upload: TelemetryUpload): ObservedUploadDto | null }

/** Process-local observations only. This store never writes upload state, offsets or leases. */
export class UploadTelemetryStore implements UploadTelemetryReader {
  private readonly entries = new Map<string, Entry>();
  private readonly clock: () => number;
  private readonly maxEntries: number;
  constructor(options: { clock?: () => number; maxEntries?: number } = {}) {
    this.clock = options.clock ?? Date.now;
    this.maxEntries = options.maxEntries ?? TELEMETRY_MAX_ENTRIES;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1 || this.maxEntries > TELEMETRY_MAX_ENTRIES) {
      throw new TypeError('Invalid telemetry capacity');
    }
  }
  private prune(now: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.receivedAt + TELEMETRY_TTL_MS <= now) this.entries.delete(id);
    }
  }
  record(upload: TelemetryUpload, value: unknown): UploadProgressResponse {
    const sample = uploadProgressRequestSchema.parse(value);
    if (sample.observedBytes > upload.file_size) throw new ContractValidationError('observedBytes');
    const now = this.clock();
    this.prune(now);
    const rejected: UploadProgressResponse = { accepted: false, receivedAt: null };
    if (terminal.has(upload.status)) {
      this.entries.delete(upload.id);
      return rejected;
    }
    if (!upload.sender_id) return rejected;
    const previous = this.entries.get(upload.id);
    if (previous && (previous.senderId !== upload.sender_id || sample.sequence <= previous.sequence)) return rejected;
    // Client terminal samples remain as bounded, expiring sequence tombstones.
    // They clear the visible observation, not replay protection or server state.
    if (!previous && this.entries.size >= this.maxEntries) return rejected;
    this.entries.set(upload.id, { senderId: upload.sender_id, ...sample, receivedAt: now });
    return { accepted: true, receivedAt: new Date(now).toISOString() };
  }
  /** Call with the current DB snapshot: server terminal state always wins. */
  get(upload: TelemetryUpload): ObservedUploadDto | null {
    const now = this.clock();
    this.prune(now);
    if (terminal.has(upload.status)) { this.entries.delete(upload.id); return null; }
    const entry = this.entries.get(upload.id);
    if (!entry || !upload.sender_id || entry.senderId !== upload.sender_id ||
      entry.phase === 'failed' || entry.phase === 'cancelled') return null;
    return { bytes: entry.observedBytes, phase: entry.phase, receivedAt: new Date(entry.receivedAt).toISOString(),
      freshness: now - entry.receivedAt <= TELEMETRY_LIVE_MS ? 'live' : 'stale' };
  }
}

/** Mount at /api; authenticate independently of the requested upload to distinguish 401 from hidden 404. */
export function createUploadTelemetryRouter(options: {
  db: { getUpload(id: string): UploadRecord | undefined }; auth: AuthService;
  store: UploadTelemetryStore; appOrigin: string; clock?: () => number;
}): Router {
  const { db, auth, store } = options;
  const router = Router();
  router.use(originGuard(options.appOrigin));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const access: RequestHandler = (req, res, next) => {
    const session = auth.authenticateShare(readCookie(req, SHARE_COOKIE));
    if (!session?.shareId || !session.senderId) { securityError(res, 401, 'AUTH_REQUIRED'); return; }
    const csrf = req.headers['x-csrf-token'];
    if (typeof csrf !== 'string' || csrf.length > 256 || !constantTimeEqual(csrf, session.csrfToken)) {
      securityError(res, 403, 'AUTH_REQUIRED'); return;
    }
    res.locals.auth = session;
    next();
  };
  const rate = createRateLimiter({ limit: 180, windowMs: 60_000, clock: options.clock,
    key: (req) => (req.res!.locals.auth as SessionIdentity).senderId! });
  router.post('/uploads/:id/progress', access, rate, (req, res, next) => {
    if (!req.is('application/json')) { securityError(res, 415, 'INVALID_REQUEST'); return; }
    next();
  }, json({ limit: '16kb' }), (req, res) => {
    const id = uuidV4Schema.parse(req.params.id);
    const session = res.locals.auth as SessionIdentity;
    const upload = db.getUpload(id);
    if (!upload || upload.share_id !== session.shareId || !upload.sender_id || upload.sender_id !== session.senderId) {
      securityError(res, 404, 'NOT_FOUND'); return;
    }
    res.json(store.record(upload, req.body));
  });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (error instanceof ContractValidationError) { securityError(res, 400, 'INVALID_REQUEST'); return; }
    const type = (error as { type?: string } | null)?.type;
    if (type === 'entity.too.large' || type === 'entity.parse.failed') {
      securityError(res, type === 'entity.too.large' ? 413 : 400, 'INVALID_REQUEST'); return;
    }
    next(error);
  };
  router.use(errors);
  return router;
}

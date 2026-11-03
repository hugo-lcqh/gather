import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { AuthService, SHARE_COOKIE, hashPin, readCookie, setSessionCookie } from './auth.js';
import { DatabaseConflictError, UploaderDatabase } from './db.js';
import type { AdmissionLimits, ShareRecord, UploadRecord, UpdateShareInput } from './db.js';
import { GoogleDriveError } from './google.js';
import type { GoogleDriveAdapter, UploadMetadata } from './google.js';
import { createRateLimiter, originGuard } from './security.js';
import { SessionCipher, adminShareDto, adminUploadDto, shareDto, uploadDto } from './upload-store.js';
import { CHUNK_SIZE_BYTES, ContractValidationError, completeUploadRequestSchema, createShareRequestSchema,
  idempotencyKeySchema, memberUploadRequestSchema, unlockShareRequestSchema, updateShareRequestSchema } from '../shared/contracts.js';
import type { ErrorCode, UploadSessionResponse } from '../shared/contracts.js';

export type UploadDrive = Pick<GoogleDriveAdapter, 'checkFolderAccess' | 'generateFileId' | 'createResumableUploadSession' | 'verifyFile'>;
export class UploadError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryable = false) { super(code); }
}
export interface UploadServiceOptions {
  db: UploaderDatabase; drive: UploadDrive; cipher: SessionCipher; instanceId: string;
  clock?: () => Date; admission?: AdmissionLimits;
}
export class UploadService {
  readonly db: UploaderDatabase;
  readonly drive: UploadDrive;
  readonly cipher: SessionCipher;
  readonly instanceId: string;
  private readonly clock: () => Date;
  private readonly admission: AdmissionLimits;
  constructor(options: UploadServiceOptions) {
    if (!/^[A-Za-z0-9_-]{1,200}$/u.test(options.instanceId)) throw new TypeError('Invalid uploader instance ID');
    this.db = options.db; this.drive = options.drive; this.cipher = options.cipher;
    this.instanceId = options.instanceId; this.clock = options.clock ?? (() => new Date());
    this.admission = options.admission ?? {};
  }
  liveShare(slug: string): ShareRecord {
    const share = this.db.getShareBySlug(slug);
    if (!share) throw new UploadError(404, 'NOT_FOUND');
    if (!share.active) throw new UploadError(410, 'SHARE_INACTIVE');
    if (share.expires_at && share.expires_at <= this.clock().toISOString()) throw new UploadError(410, 'SHARE_EXPIRED');
    return share;
  }
  metadata(upload: UploadRecord): UploadMetadata {
    const share = upload.share_id ? this.db.getShare(upload.share_id) : undefined;
    if (!share || !upload.drive_file_id) throw new UploadError(409, 'CONFLICT');
    return { folderId: share.folder_id, fileId: upload.drive_file_id, name: upload.file_name,
      mimeType: upload.mime_type, sizeBytes: upload.file_size, uploadId: upload.id, instanceId: this.instanceId };
  }
  session(upload: UploadRecord): UploadSessionResponse {
    const share = upload.share_id ? this.db.getShare(upload.share_id) : undefined;
    if (!share) throw new UploadError(404, 'NOT_FOUND');
    this.liveShare(share.slug);
    if (upload.lease_expires_at <= this.clock().toISOString()) throw new UploadError(410, 'SESSION_EXPIRED');
    if (upload.status !== 'ready') throw new UploadError(409, 'CONFLICT');
    return { id: upload.id, state: 'ready', uploadUrl: this.cipher.decrypt(upload), chunkSizeBytes: CHUNK_SIZE_BYTES, leaseExpiresAt: upload.lease_expires_at };
  }
  async initiate(slug: string, body: unknown, key: unknown) {
    const share = this.liveShare(slug);
    const input = memberUploadRequestSchema.parse(body);
    const upload = this.db.createUpload({ share_id: share.id, idempotency_key: idempotencyKeySchema.parse(key),
      uploader_name: input.uploaderName, file_name: input.name, file_size: input.sizeBytes, mime_type: input.mimeType }, this.admission);
    if (upload.lease_expires_at <= this.clock().toISOString()) throw new UploadError(410, 'SESSION_EXPIRED');
    if (upload.status === 'ready') return this.session(upload);
    if (upload.status !== 'allocating') {
      if (['completed', 'cancelled', 'failed', 'expired', 'cancel_requested'].includes(upload.status)) throw new UploadError(409, 'CONFLICT');
      return { id: upload.id, state: upload.status, retryAfterMs: 2000 };
    }
    // Claim before the first await; duplicate requests must never allocate another session.
    let claimed = this.db.updateUpload(upload.id, 'allocating', 'initiating');
    if (!claimed) return { id: upload.id, state: 'initiating' as const, retryAfterMs: 2000 };
    try {
      const fileId = await this.drive.generateFileId();
      claimed = this.db.updateUpload(upload.id, 'initiating', 'initiating', { drive_file_id: fileId });
      if (!claimed) throw new UploadError(409, 'CONFLICT');
      const metadata = this.metadata(claimed);
      const session = await this.drive.createResumableUploadSession(metadata);
      if (session.fileId !== fileId) throw new UploadError(409, 'UPLOAD_MISMATCH');
      const ready = this.db.updateUpload(upload.id, 'initiating', 'ready', this.cipher.encrypt(claimed, session.uploadUrl));
      if (!ready) throw new UploadError(409, 'CONFLICT');
      return this.session(ready);
    } catch (error) {
      // An initiation timeout may have created a session. Never blindly create a second one.
      this.db.updateUpload(upload.id, 'initiating', 'retryable_error', { last_error_code: error instanceof GoogleDriveError && error.code === 'DRIVE_AUTH_UNAVAILABLE' ? 'DRIVE_AUTH_UNAVAILABLE' : 'DRIVE_UNAVAILABLE' });
      throw error;
    }
  }
  async complete(id: string) {
    const upload = this.db.getUpload(id);
    if (!upload) throw new UploadError(404, 'NOT_FOUND');
    if (upload.status === 'completed') return uploadDto(upload);
    if (upload.lease_expires_at <= this.clock().toISOString()) throw new UploadError(410, 'SESSION_EXPIRED');
    if (!['ready', 'retryable_error', 'initiating'].includes(upload.status)) {
      if (upload.status === 'verifying') return { id, state: 'verifying' as const, retryAfterMs: 2000 };
      throw new UploadError(409, 'CONFLICT');
    }
    const verifying = this.db.updateUpload(id, upload.status, 'verifying');
    if (!verifying) throw new UploadError(409, 'CONFLICT');
    try {
      await this.drive.verifyFile(this.metadata(verifying));
      const completed = this.db.updateUpload(id, 'verifying', 'completed');
      if (!completed) throw new UploadError(409, 'CONFLICT');
      return uploadDto(completed);
    } catch (error) {
      this.db.updateUpload(id, 'verifying', 'retryable_error', { last_error_code: error instanceof GoogleDriveError && error.code === 'UPLOAD_MISMATCH' ? 'UPLOAD_MISMATCH' : 'DRIVE_UNAVAILABLE' });
      throw error;
    }
  }
  cancel(id: string) {
    const upload = this.db.getUpload(id);
    if (!upload) throw new UploadError(404, 'NOT_FOUND');
    if (upload.status === 'cancelled' || upload.status === 'cancel_requested') return { id, state: upload.status, upstreamRevoked: false };
    if (['completed', 'expired', 'failed'].includes(upload.status)) throw new UploadError(409, 'CONFLICT');
    const cancelled = this.db.updateUpload(id, upload.status, 'cancel_requested');
    if (!cancelled) throw new UploadError(409, 'CONFLICT');
    return { id, state: 'cancel_requested' as const, upstreamRevoked: false };
  }
}

/** Mount at /api. All endpoints are metadata-only JSON, never multipart or media PUTs. */
export function createUploadsRouter(options: { service: UploadService; auth: AuthService; appOrigin: string }): Router {
  const { service, auth, appOrigin } = options;
  const db = service.db;
  const router = Router();
  router.use(originGuard(appOrigin));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.use((req, _res, next) => {
    if (['POST', 'PATCH', 'DELETE'].includes(req.method) && !req.is('application/json')) { next(new UploadError(415, 'INVALID_REQUEST')); return; }
    next();
  });
  const slug = (req: Request) => req.params.slug as string;
  const id = (req: Request) => req.params.id as string;
  const shareAccess = auth.requireShare((req) => service.liveShare(slug(req)).id);
  const uploadAccess: RequestHandler = (req, res, next) => {
    const upload = db.getUpload(id(req));
    if (!upload?.share_id) { next(new UploadError(404, 'NOT_FOUND')); return; }
    // Hide existence from other share sessions, including unauthenticated callers.
    if (!auth.authenticate(readCookie(req, SHARE_COOKIE), 'share', upload.share_id)) { next(new UploadError(404, 'NOT_FOUND')); return; }
    auth.requireShare(() => upload.share_id!)(req, res, next);
  };
  const admin = auth.requireAdmin();
  const unlockLimit = createRateLimiter({ limit: 5 });
  const issueLimit = createRateLimiter({ limit: 20, windowMs: 60 * 60_000, key: (req) => service.liveShare(slug(req)).id });
  router.get('/admin/shares', admin, (_req, res) => res.json({ shares: db.listShares().map(adminShareDto) }));
  router.post('/admin/shares', admin, async (req, res) => {
    const input = createShareRequestSchema.parse(req.body);
    await service.drive.checkFolderAccess(input.folderId);
    const share = db.createShare({ title: input.title, folder_id: input.folderId,
      passcode_hash: input.passcode === undefined ? null : await hashPin(input.passcode),
      ...(input.maxFileBytes === undefined ? {} : { max_file_bytes: input.maxFileBytes }),
      ...(input.expiresAt === undefined ? {} : { expires_at: input.expiresAt }) });
    res.status(201).json(adminShareDto(share));
  });
  router.patch('/admin/shares/:id', admin, async (req, res) => {
    const input = updateShareRequestSchema.parse(req.body);
    const patch: UpdateShareInput = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.active !== undefined) patch.active = input.active;
    if (input.maxFileBytes !== undefined) patch.max_file_bytes = input.maxFileBytes;
    if (input.expiresAt !== undefined) patch.expires_at = input.expiresAt;
    if (input.passcode !== undefined) patch.passcode_hash = input.passcode === null ? null : await hashPin(input.passcode);
    const share = db.updateShare(id(req), patch);
    if (!share) throw new UploadError(404, 'NOT_FOUND');
    res.json(adminShareDto(share));
  });
  router.delete('/admin/shares/:id', admin, (req, res) => {
    completeUploadRequestSchema.parse(req.body);
    if (!db.getShare(id(req))) throw new UploadError(404, 'NOT_FOUND');
    // FK restriction preserves upload provenance. Deactivation remains available instead.
    if (db.listUploads(id(req), 1).length) throw new UploadError(409, 'CONFLICT');
    db.deleteShare(id(req)); res.status(204).end();
  });
  router.get('/admin/shares/:id/uploads', admin, (req, res) => {
    if (!db.getShare(id(req))) throw new UploadError(404, 'NOT_FOUND');
    res.json({ uploads: db.listUploads(id(req)).map(adminUploadDto) });
  });
  router.get('/shares/:slug', (req, res) => res.json(shareDto(service.liveShare(slug(req)))));
  router.post('/shares/:slug/unlock', unlockLimit, async (req, res) => {
    // A PIN-less share still receives an opaque, CSRF-bound session.
    const share = service.liveShare(slug(req));
    let passcode = '';
    if (share.passcode_hash === null) completeUploadRequestSchema.parse(req.body);
    else passcode = unlockShareRequestSchema.parse(req.body).passcode;
    const session = await auth.unlockShare(slug(req), passcode);
    if (!session) throw new UploadError(401, 'AUTH_REQUIRED');
    auth.revoke(readCookie(req, SHARE_COOKIE));
    setSessionCookie(res, SHARE_COOKIE, session);
    res.json({ csrfToken: session.csrfToken });
  });
  router.post('/shares/:slug/uploads', shareAccess, issueLimit, async (req, res) => {
    const result = await service.initiate(slug(req), req.body, req.headers['idempotency-key']);
    res.status(result.state === 'ready' ? 201 : 202).json(result);
  });
  router.get('/uploads/:id', uploadAccess, (req, res) => res.json(uploadDto(db.getUpload(id(req))!)));
  router.post('/uploads/:id/session', uploadAccess, (req, res) => {
    completeUploadRequestSchema.parse(req.body); res.json(service.session(db.getUpload(id(req))!));
  });
  router.post('/uploads/:id/complete', uploadAccess, async (req, res) => {
    completeUploadRequestSchema.parse(req.body);
    const result = await service.complete(id(req)); res.status(result.state === 'verifying' ? 202 : 200).json(result);
  });
  router.delete('/uploads/:id', uploadAccess, (req, res) => {
    completeUploadRequestSchema.parse(req.body);
    const result = service.cancel(id(req)); res.status(result.state === 'cancelled' ? 200 : 202).json(result);
  });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    let mapped = new UploadError(503, 'DRIVE_UNAVAILABLE', true);
    if (error instanceof UploadError) mapped = error;
    else if (error instanceof ContractValidationError || error instanceof RangeError) mapped = new UploadError(400, 'INVALID_REQUEST');
    else if (error instanceof DatabaseConflictError) mapped = new UploadError(error.code === 'CAPACITY_EXCEEDED' ? 429 : error.code === 'NOT_FOUND' ? 404 : 409, error.code === 'CONFLICT' ? 'CONFLICT' : error.code);
    else if (error instanceof GoogleDriveError) {
      const code: ErrorCode = ['INVALID_FOLDER', 'INVALID_UPLOAD_URL'].includes(error.code) ? 'DRIVE_UNAVAILABLE' : error.code as ErrorCode;
      mapped = new UploadError(error.code === 'UPLOAD_MISMATCH' ? 409 : error.code === 'INVALID_FOLDER' ? 400 : 503, code, error.retryable);
    }
    if (mapped.retryable || mapped.status === 429) res.setHeader('Retry-After', '2');
    res.status(mapped.status).json({ error: { code: mapped.code, message: 'Request rejected', retryable: mapped.retryable,
      requestId: randomUUID(), ...(mapped.retryable ? { retryAfterMs: 2000 } : {}) } });
  };
  router.use(errors);
  return router;
}

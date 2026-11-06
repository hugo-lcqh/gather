import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { AuthService, SHARE_COOKIE, hashPin, readCookie, setSessionCookie } from './auth.js';
import { DatabaseConflictError, UploaderDatabase } from './db.js';
import type { AdmissionLimits, ShareRecord, UploadRecord, UpdateShareInput } from './db.js';
import { GoogleDriveError } from './google.js';
import type { GoogleDriveAdapter, UploadMetadata } from './google.js';
import { createRateLimiter, originGuard } from './security.js';
import { ShareCreationError } from './share-creation.js';
import type { ShareCreationService } from './share-creation.js';
import { ShareAccountChangeError } from './share-account-change.js';
import type { ShareAccountChangeService } from './share-account-change.js';
import type { DriveOperation } from './drive-registry.js';
import { SessionCipher, adminShareDto, adminUploadDto, shareDto, uploadDto } from './upload-store.js';
import { CHUNK_SIZE_BYTES, ContractValidationError, completeUploadRequestSchema, createShareRequestSchema,
  changeShareAccountRequestSchema, idempotencyKeySchema, memberUploadRequestSchema, unlockShareRequestSchema, updateShareRequestSchema, uuidV4Schema } from '../shared/contracts.js';
import type { ErrorCode, UploadSessionResponse } from '../shared/contracts.js';

export type UploadDrive = Pick<GoogleDriveAdapter, 'checkFolderAccess' | 'generateFileId' | 'createResumableUploadSession' | 'verifyFile'>;
export class UploadError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryable = false, readonly retryAfterMs = 2000) { super(code); }
}
interface RateBucket { count: number; expires: number }
/** Bounded fixed windows; checking does not spend a token until the DB commit succeeds. */
class AllocationRateLimit {
  private readonly buckets = new Map<string, RateBucket>();
  constructor(private readonly limit: number, private readonly windowMs: number) {}
  check(key: string, now: number): RateBucket {
    for (const [id, bucket] of this.buckets) if (bucket.expires <= now) this.buckets.delete(id);
    const bucket = this.buckets.get(key);
    if ((bucket && bucket.count >= this.limit) || (!bucket && this.buckets.size >= 10_000)) {
      throw new UploadError(429, 'RATE_LIMITED', true, bucket ? bucket.expires - now : this.windowMs);
    }
    return bucket ?? { count: 0, expires: now + this.windowMs };
  }
  consume(key: string, bucket: RateBucket): void {
    bucket.count++;
    this.buckets.set(key, bucket);
  }
}
export interface UploadServiceOptions {
  db: UploaderDatabase; drive?: UploadDrive; cipher: SessionCipher; instanceId: string;
  driveRegistry?: { forAccount(accountId: string | null, operation?: DriveOperation): UploadDrive };
  clock?: () => Date; admission?: AdmissionLimits;
}
export class UploadService {
  readonly db: UploaderDatabase;
  private readonly driveRegistry: { forAccount(accountId: string | null, operation?: DriveOperation): UploadDrive };
  readonly cipher: SessionCipher;
  readonly instanceId: string;
  private readonly clock: () => Date;
  private readonly admission: AdmissionLimits;
  private readonly senderAllocations = new AllocationRateLimit(200, 60 * 60_000);
  private readonly shareAllocations = new AllocationRateLimit(1000, 60 * 60_000);
  private readonly createRequests = new AllocationRateLimit(300, 60_000);
  constructor(options: UploadServiceOptions) {
    if (!/^[A-Za-z0-9_-]{1,200}$/u.test(options.instanceId)) throw new TypeError('Invalid uploader instance ID');
    const envDrive = options.drive;
    if (!options.driveRegistry && !envDrive) throw new TypeError('Missing Drive provider');
    // Legacy constructor injection is env-only, never a fallback for a saved DB account.
    this.driveRegistry = options.driveRegistry ?? { forAccount(accountId) {
      if (accountId !== null) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
      return envDrive!;
    } };
    this.db = options.db; this.cipher = options.cipher;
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
  /** Compatibility for env-only manual share creation; upload operations use their saved identity. */
  get drive(): UploadDrive { return this.driveRegistry.forAccount(null); }
  driveForUpload(upload: UploadRecord): UploadDrive {
    // Legacy member-only rows have no trustworthy destination. Do not infer one from env/share.
    if (!upload.folder_id) throw new UploadError(409, 'CONFLICT');
    // Registry's default is verify (including disabled accounts); preserve the
    // one-argument resolver contract used by existing reconciliation providers.
    return this.driveRegistry.forAccount(upload.account_id);
  }
  metadata(upload: UploadRecord): UploadMetadata {
    if (!upload.folder_id || !upload.drive_file_id) throw new UploadError(409, 'CONFLICT');
    return { folderId: upload.folder_id, fileId: upload.drive_file_id, name: upload.file_name,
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
  async initiate(slug: string, body: unknown, key: unknown, senderId?: string) {
    const share = this.liveShare(slug);
    const sender = senderId === undefined ? null : uuidV4Schema.parse(senderId);
    const now = this.clock().getTime();
    if (sender) this.createRequests.consume(sender, this.createRequests.check(sender, now));
    const input = memberUploadRequestSchema.parse(body);
    const allocationId = randomUUID();
    let senderBucket: RateBucket | undefined;
    let shareBucket: RateBucket | undefined;
    // No awaits between admission, quota checks and commit/consume. A rejected transaction spends nothing.
    const upload = this.db.transaction(() => {
      const record = this.db.createUpload({ id: allocationId, share_id: share.id, sender_id: sender,
        idempotency_key: idempotencyKeySchema.parse(key), uploader_name: input.uploaderName,
        file_name: input.name, file_size: input.sizeBytes, mime_type: input.mimeType }, this.admission);
      // Check the saved destination under admission's write lock. Ready replays only
      // return an existing capability, so disabling an account must not block them.
      if (record.status === 'allocating') this.driveRegistry.forAccount(record.account_id, 'create');
      if (record.id === allocationId && sender) {
        senderBucket = this.senderAllocations.check(sender, now);
        shareBucket = this.shareAllocations.check(share.id, now);
      }
      return record;
    });
    if (senderBucket && shareBucket && sender) {
      this.senderAllocations.consume(sender, senderBucket);
      this.shareAllocations.consume(share.id, shareBucket);
    }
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
      const drive = this.driveRegistry.forAccount(claimed.account_id, 'create');
      const fileId = await drive.generateFileId();
      claimed = this.db.updateUpload(upload.id, 'initiating', 'initiating', { drive_file_id: fileId });
      if (!claimed) throw new UploadError(409, 'CONFLICT');
      const metadata = this.metadata(claimed);
      const session = await drive.createResumableUploadSession(metadata);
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
      await this.driveForUpload(verifying).verifyFile(this.metadata(verifying));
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
export function createUploadsRouter(options: {
  service: UploadService; auth: AuthService; appOrigin: string; shareCreation?: Pick<ShareCreationService, 'create'>;
  shareAccountChange?: Pick<ShareAccountChangeService, 'change'>;
  driveRegistry?: { forAccount(accountId: string | null, operation?: DriveOperation): Pick<UploadDrive, 'checkFolderAccess'> };
}): Router {
  const { service, auth, appOrigin, shareCreation, shareAccountChange, driveRegistry } = options;
  const db = service.db;
  const adminDto = (share: ShareRecord) => {
    const account = share.account_id ? db.connection.prepare('SELECT email FROM google_accounts WHERE id = ?')
      .get(share.account_id) as { email: string } | undefined : undefined;
    return adminShareDto(share, account?.email ?? null);
  };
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
  const shareCreateLimit = createRateLimiter({ limit: 5, windowMs: 60_000 });
  router.get('/admin/shares', admin, (_req, res) => res.json({ shares: db.listShares().map(adminDto) }));
  router.post('/admin/shares', admin, shareCreateLimit, async (req, res) => {
    const input = createShareRequestSchema.parse(req.body);
    // Inspect raw headers as Node may combine duplicate header values into one string.
    const keyHeaders = req.rawHeaders.filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'idempotency-key');
    if (keyHeaders.length > 1) throw new UploadError(400, 'INVALID_REQUEST');
    const header = req.headers['idempotency-key'];
    const key = header === undefined && input.folderMode !== 'auto' ? undefined : idempotencyKeySchema.parse(header);
    if (input.folderMode === 'auto' || key !== undefined) {
      if (!shareCreation) throw new UploadError(503, 'DRIVE_UNAVAILABLE', true);
      const share = await shareCreation.create(input, key!);
      res.status(201).json(adminDto(share));
      return;
    }
    // Legacy manual clients without a key retain their env-only workflow, even
    // when a DB account is default. Manual folder IDs are never accepted for DB accounts.
    if (input.accountId !== undefined && input.accountId !== 'env') throw new UploadError(400, 'INVALID_REQUEST');
    const drive = driveRegistry ? driveRegistry.forAccount(null, 'create') : service.drive;
    await drive.checkFolderAccess(input.folderId);
    const share = db.createShare({ title: input.title, folder_id: input.folderId,
      passcode_hash: input.passcode === undefined ? null : await hashPin(input.passcode),
      ...(input.maxFileBytes === undefined ? {} : { max_file_bytes: input.maxFileBytes }),
      ...(input.expiresAt === undefined ? {} : { expires_at: input.expiresAt }) });
    res.status(201).json(adminDto(share));
  });
  router.post('/admin/shares/:id/account', admin, async (req, res) => {
    const input = changeShareAccountRequestSchema.parse(req.body);
    if (!shareAccountChange) throw new UploadError(503, 'DRIVE_UNAVAILABLE', true);
    const share = await shareAccountChange.change(uuidV4Schema.parse(id(req)), input);
    res.json(adminDto(share));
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
    res.json(adminDto(share));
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
  router.post('/shares/:slug/uploads', shareAccess, async (req, res) => {
    const senderId = res.locals.auth.senderId as string | undefined;
    if (!senderId) throw new UploadError(401, 'AUTH_REQUIRED');
    const result = await service.initiate(slug(req), req.body, req.headers['idempotency-key'], senderId);
    res.status(result.state === 'ready' ? 201 : 202).json(result);
  });
  router.get('/uploads/:id', uploadAccess, (req, res) => res.json(uploadDto(db.getUpload(id(req))!)));
  router.post('/uploads/:id/session', uploadAccess, (req, res) => {
    completeUploadRequestSchema.parse(req.body);
    const upload = db.getUpload(id(req))!;
    if (!upload.sender_id || upload.sender_id !== res.locals.auth.senderId) throw new UploadError(404, 'NOT_FOUND');
    res.json(service.session(upload));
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
    if (error instanceof UploadError || error instanceof ShareCreationError) mapped = error;
    else if (error instanceof ShareAccountChangeError) mapped = new UploadError(error.status, error.code);
    else if (error instanceof ContractValidationError || error instanceof RangeError) mapped = new UploadError(400, 'INVALID_REQUEST');
    else if (error instanceof DatabaseConflictError) mapped = new UploadError(error.code === 'CAPACITY_EXCEEDED' ? 429 : error.code === 'NOT_FOUND' ? 404 : 409, error.code, error.code === 'CAPACITY_EXCEEDED');
    else if (error instanceof GoogleDriveError) {
      const code: ErrorCode = error.code === 'FOLDER_MISMATCH' ? 'CONFLICT'
        : ['INVALID_FOLDER', 'INVALID_UPLOAD_URL'].includes(error.code) ? 'DRIVE_UNAVAILABLE' : error.code as ErrorCode;
      mapped = new UploadError(['UPLOAD_MISMATCH', 'FOLDER_MISMATCH'].includes(error.code) ? 409 : error.code === 'INVALID_FOLDER' ? 400 : 503, code, error.retryable);
    }
    const retryable = mapped.retryable || mapped.status === 429;
    if (retryable) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(mapped.retryAfterMs / 1000))));
    res.status(mapped.status).json({ error: { code: mapped.code, message: 'Request rejected', retryable,
      requestId: randomUUID(), ...(retryable ? { retryAfterMs: mapped.retryAfterMs } : {}) } });
  };
  router.use(errors);
  return router;
}

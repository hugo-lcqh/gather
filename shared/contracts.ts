// Shared wire contracts only: no database records, hashes, or Google credentials.
export const MAX_FILE_BYTES = 10 * 1024 ** 3;
export const CHUNK_SIZE_BYTES = 8 * 1024 ** 2;
export const ALLOWED_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
  'image/heic', 'image/heif', 'video/mp4', 'video/quicktime', 'video/webm',
  'video/x-matroska',
] as const;
export type AllowedMimeType = typeof ALLOWED_MIME_TYPES[number];
export const UPLOAD_STATUSES = [
  'allocating', 'initiating', 'ready', 'verifying', 'completed',
  'retryable_error', 'expired', 'cancel_requested', 'cancelled', 'failed',
] as const;
export type UploadStatus = typeof UPLOAD_STATUSES[number];
export const ERROR_CODES = [
  'INVALID_REQUEST', 'INVALID_FILE', 'AUTH_REQUIRED', 'FORBIDDEN_ORIGIN',
  'RATE_LIMITED', 'CAPACITY_EXCEEDED', 'DRIVE_QUOTA_EXCEEDED',
  'DRIVE_AUTH_UNAVAILABLE', 'DRIVE_UNAVAILABLE', 'SESSION_EXPIRED',
  'UPLOAD_MISMATCH', 'NOT_FOUND', 'CONFLICT', 'SHARE_EXPIRED', 'SHARE_INACTIVE',
] as const;
export type ErrorCode = typeof ERROR_CODES[number];
export interface ApiErrorResponse {
  error: { code: ErrorCode; message: string; retryable: boolean; requestId: string; retryAfterMs?: number };
}
export interface MemberDto { id: string; username: string; displayName: string }
export interface LegacyMemberLoginRequest { username: string; password: string }
export interface LoginRequest { password: string }
export interface AuthResponse { role: 'admin'; csrfToken: string }
export type SessionResponse = AuthResponse;
export type LogoutResponse = void;

// Only admins choose manual or auto provisioning; member requests never choose a folder.
export type CreateShareRequest = {
  title: string;
  passcode?: string;
  maxFileBytes?: number;
  expiresAt?: string | null;
} & (
  | { folderMode: 'auto'; folderId?: never }
  | { folderMode?: 'manual'; folderId: string }
);
export interface UpdateShareRequest {
  title?: string;
  passcode?: string | null;
  maxFileBytes?: number;
  expiresAt?: string | null;
  active?: boolean;
}
export interface ShareDto {
  id: string;
  slug: string;
  title: string;
  maxFileBytes: number;
  expiresAt: string | null;
  createdAt: string;
  active: boolean;
  requiresPasscode: boolean;
}
export interface AdminShareDto extends ShareDto { folderId: string }
export type CreateShareResponse = AdminShareDto;
export type UpdateShareResponse = AdminShareDto;
export interface ListSharesResponse { shares: AdminShareDto[] }
export type DeleteShareResponse = void;
export type GetShareResponse = ShareDto;
export interface UnlockShareRequest { passcode: string }
export interface UnlockShareResponse { csrfToken: string }
export interface CreateUploadRequest { name: string; mimeType: AllowedMimeType; sizeBytes: number }
export interface MemberUploadRequest extends CreateUploadRequest { uploaderName: string }
export interface UploadDto {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  state: UploadStatus;
  googleOffset: number;
  createdAt: string;
  completedAt: string | null;
  lastErrorCode: ErrorCode | null;
}
export interface AdminUploadDto extends UploadDto {
  shareId: string | null;
  uploaderName: string;
  driveFileId: string | null;
}
export interface ListUploadsResponse { uploads: AdminUploadDto[] }
export interface UploadSessionResponse {
  id: string;
  state: 'ready';
  uploadUrl: string;
  chunkSizeBytes: number;
  leaseExpiresAt: string;
}
export interface UploadPendingResponse {
  id: string;
  state: 'allocating' | 'initiating' | 'verifying' | 'retryable_error';
  retryAfterMs: number;
}
export type CreateUploadResponse = UploadSessionResponse | UploadPendingResponse;
export type GetUploadResponse = UploadDto;
export type ReissueSessionResponse = UploadSessionResponse | UploadPendingResponse;
export type CompleteUploadRequest = Record<string, never>;
export type CompleteUploadResponse = UploadDto | UploadPendingResponse;
export interface CancelUploadResponse {
  id: string;
  state: 'cancel_requested' | 'cancelled';
  upstreamRevoked: boolean;
}
export interface HealthResponse { status: 'ok' | 'unavailable' }

export const OBSERVED_UPLOAD_PHASES = ['preparing', 'uploading', 'paused', 'retrying', 'verifying', 'failed', 'cancelled'] as const;
export type ObservedUploadPhase = typeof OBSERVED_UPLOAD_PHASES[number];
export interface UploadProgressRequest { sequence: number; observedBytes: number; phase: ObservedUploadPhase }
export interface UploadProgressResponse { accepted: boolean; receivedAt: string | null }
export interface AnalyticsQuery { shareId?: string; from?: string; to?: string }
export interface UploadersQuery extends AnalyticsQuery { limit: number; cursor?: string }
export type AdminUploadState = 'active' | 'terminal' | 'all';
export interface AdminUploadsQuery { shareId?: string; state: AdminUploadState; limit: number; cursor?: string }
export interface DriveStatusQuery { shareId?: string }
export interface MediaKindCounts { image: number; video: number; other: number }
export interface AnalyticsResponse {
  generatedAt: string;
  scope: { shareId: string | null; from: string | null; to: string | null };
  completed: { files: number; bytes: number; byKind: MediaKindCounts; senderGroups: number };
  current: { active: number; failed: number; expired: number; cancelled: number };
}
export interface UploaderSummary {
  uploaderKey: string;
  identityKind: 'session' | 'member' | 'legacy_name';
  displayName: string;
  nameVariantCount: number;
  completedFiles: number;
  completedBytes: number;
  byKind: MediaKindCounts;
  activeFiles: number;
  failedFiles: number;
  lastActivityAt: string;
}
export interface UploadersResponse { generatedAt: string; uploaders: UploaderSummary[]; nextCursor: string | null }
export interface ObservedUploadDto { bytes: number; phase: ObservedUploadPhase; receivedAt: string; freshness: 'live' | 'stale' }
// Deliberately does not extend AdminUploadDto: monitoring never exposes Drive identifiers/capabilities.
export interface AdminMonitoredUploadDto extends UploadDto {
  shareId: string | null;
  uploaderKey: string;
  uploaderName: string;
  observed: ObservedUploadDto | null;
}
export interface AdminUploadsResponse { generatedAt: string; uploads: AdminMonitoredUploadDto[]; nextCursor: string | null }
export const DRIVE_CONNECTION_STATES = ['unknown', 'connected', 'auth_error', 'permission_error', 'quota_exceeded', 'unavailable'] as const;
export type DriveConnectionState = typeof DRIVE_CONNECTION_STATES[number];
export interface DriveStatusResponse {
  generatedAt: string;
  scope: 'default' | 'share';
  shareId: string | null;
  state: DriveConnectionState;
  checkedAt: string | null;
  lastSuccessAt: string | null;
  stale: boolean;
  errorCode: ErrorCode | null;
}

export class ContractValidationError extends Error {
  readonly code = 'INVALID_REQUEST';
  constructor(readonly field: string) {
    super(`Invalid request field: ${field}`);
    this.name = 'ContractValidationError';
  }
}
export interface Contract<T> {
  parse(value: unknown): T;
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: ContractValidationError };
}
function contract<T>(parse: (value: unknown) => T): Contract<T> {
  return {
    parse,
    safeParse(value) {
      try { return { success: true, data: parse(value) }; }
      catch (error) {
        if (!(error instanceof ContractValidationError)) throw error;
        return { success: false, error };
      }
    },
  };
}
function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ContractValidationError('body');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new ContractValidationError('body');
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) throw new ContractValidationError(String(key));
  }
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, max: number, min = 1): string {
  if (typeof value !== 'string' || value.length < min || value.length > max || [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    throw new ContractValidationError(field);
  }
  return value;
}
export function parseByteSize(value: unknown, field = 'sizeBytes', max = MAX_FILE_BYTES): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > max) throw new ContractValidationError(field);
  return value;
}
export function normalizeFileName(value: unknown): string {
  const raw = text(value, 'name', 4096).normalize('NFC');
  const name = raw.split(/[\\/]/u).pop() ?? '';
  if (name === '.' || name === '..' || !name.trim() || [...name].length > 255) throw new ContractValidationError('name');
  return name;
}
// Auto folder names are titles, not paths: preserve Unicode and never strip segments.
export function normalizeFolderName(value: unknown): string {
  const name = text(value, 'title', 200).trim().normalize('NFC');
  text(name, 'title', 200);
  if (name === '.' || name === '..' || /[\\/]/u.test(name)) throw new ContractValidationError('title');
  return name;
}
function requiredTimestamp(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) throw new ContractValidationError(field);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) throw new ContractValidationError(field);
  return value;
}
function timestamp(value: unknown, field = 'expiresAt'): string | null {
  return value === null ? null : requiredTimestamp(value, field);
}
function integer(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new ContractValidationError(field);
  return value;
}
function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new ContractValidationError(field);
  return value;
}
function enumValue<T extends string>(value: unknown, values: readonly T[], field: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) throw new ContractValidationError(field);
  return value as T;
}
function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)) throw new ContractValidationError(field);
  return value;
}
export const uuidV4Schema = contract<string>((value) => uuid(value, 'id'));
function uploadFields(body: Record<string, unknown>): CreateUploadRequest {
  if (!ALLOWED_MIME_TYPES.includes(body.mimeType as AllowedMimeType)) throw new ContractValidationError('mimeType');
  return { name: normalizeFileName(body.name), mimeType: body.mimeType as AllowedMimeType, sizeBytes: parseByteSize(body.sizeBytes) };
}
export const createUploadRequestSchema = contract<CreateUploadRequest>((value) => uploadFields(object(value, ['name', 'mimeType', 'sizeBytes'])));
export const memberUploadRequestSchema = contract<MemberUploadRequest>((value) => {
  const body = object(value, ['name', 'mimeType', 'sizeBytes', 'uploaderName']);
  const uploaderName = text(body.uploaderName, 'uploaderName', 120).trim();
  if (!uploaderName) throw new ContractValidationError('uploaderName');
  return { ...uploadFields(body), uploaderName };
});
export const loginRequestSchema = contract<LoginRequest>((value) => {
  const body = object(value, ['password']);
  // Match runtime validSecret: UTF-8 byte limit; do not trim or rewrite credentials.
  if (typeof body.password !== 'string' || !body.password.length || new TextEncoder().encode(body.password).length > 1024) throw new ContractValidationError('password');
  return { password: body.password };
});
export const authResponseSchema = contract<AuthResponse>((value) => {
  const body = object(value, ['role', 'csrfToken']);
  return { role: enumValue(body.role, ['admin'], 'role'), csrfToken: text(body.csrfToken, 'csrfToken', 256) };
});
export const sessionResponseSchema = authResponseSchema;
// Historical member credentials are not accepted by /api/auth.
export const legacyMemberLoginRequestSchema = contract<LegacyMemberLoginRequest>((value) => {
  const body = object(value, ['username', 'password']);
  const username = text(body.username, 'username', 64).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(username)) throw new ContractValidationError('username');
  // Login must accept existing credentials, not enforce provisioning's minimum length.
  return { username, password: text(body.password, 'password', 1024) };
});
export const createShareRequestSchema = contract<CreateShareRequest>((value) => {
  const body = object(value, ['title', 'folderMode', 'folderId', 'passcode', 'maxFileBytes', 'expiresAt']);
  const folderMode = 'folderMode' in body ? enumValue(body.folderMode, ['auto', 'manual'], 'folderMode') : 'manual';
  let result: CreateShareRequest;
  if (folderMode === 'auto') {
    if ('folderId' in body) throw new ContractValidationError('folderId');
    result = { title: normalizeFolderName(body.title), folderMode };
  } else {
    const title = text(body.title, 'title', 200).trim();
    if (!title) throw new ContractValidationError('title');
    const folderId = text(body.folderId, 'folderId', 200);
    if (!/^[A-Za-z0-9_-]+$/u.test(folderId)) throw new ContractValidationError('folderId');
    result = { title, folderId, ...('folderMode' in body ? { folderMode } : {}) };
  }
  if ('passcode' in body) result.passcode = text(body.passcode, 'passcode', 256, 4);
  if ('maxFileBytes' in body) result.maxFileBytes = parseByteSize(body.maxFileBytes, 'maxFileBytes');
  if ('expiresAt' in body) result.expiresAt = timestamp(body.expiresAt);
  return result;
});
export const updateShareRequestSchema = contract<UpdateShareRequest>((value) => {
  const body = object(value, ['title', 'passcode', 'maxFileBytes', 'expiresAt', 'active']);
  if (Object.keys(body).length === 0) throw new ContractValidationError('body');
  const result: UpdateShareRequest = {};
  if ('title' in body) {
    result.title = text(body.title, 'title', 200).trim();
    if (!result.title) throw new ContractValidationError('title');
  }
  if ('passcode' in body) result.passcode = body.passcode === null ? null : text(body.passcode, 'passcode', 256, 4);
  if ('maxFileBytes' in body) result.maxFileBytes = parseByteSize(body.maxFileBytes, 'maxFileBytes');
  if ('expiresAt' in body) result.expiresAt = timestamp(body.expiresAt);
  if ('active' in body) {
    if (typeof body.active !== 'boolean') throw new ContractValidationError('active');
    result.active = body.active;
  }
  return result;
});
export const unlockShareRequestSchema = contract<UnlockShareRequest>((value) => {
  const body = object(value, ['passcode']);
  return { passcode: text(body.passcode, 'passcode', 256, 4) };
});
export const emptyRequestSchema = contract<CompleteUploadRequest>((value) => {
  object(value, []);
  return {};
});
export const completeUploadRequestSchema = emptyRequestSchema;
export const idempotencyKeySchema = contract<string>((value) => {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new ContractValidationError('Idempotency-Key');
  }
  return value.toLowerCase();
});

export const uploadProgressRequestSchema = contract<UploadProgressRequest>((value) => {
  const body = object(value, ['sequence', 'observedBytes', 'phase']);
  // The route must additionally bound observedBytes by the owned upload's file size.
  return {
    sequence: integer(body.sequence, 'sequence'),
    observedBytes: integer(body.observedBytes, 'observedBytes', 0, MAX_FILE_BYTES),
    phase: enumValue(body.phase, OBSERVED_UPLOAD_PHASES, 'phase'),
  };
});
export const uploadProgressResponseSchema = contract<UploadProgressResponse>((value) => {
  const body = object(value, ['accepted', 'receivedAt']);
  const accepted = boolean(body.accepted, 'accepted');
  const receivedAt = timestamp(body.receivedAt, 'receivedAt');
  if (accepted && receivedAt === null) throw new ContractValidationError('receivedAt');
  return { accepted, receivedAt };
});

// Accept URLSearchParams (including duplicate detection) or Express's flat query object.
// Never coerce arrays/objects or silently select one of several query values.
function query(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!(value instanceof URLSearchParams)) return object(value, keys);
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of value) {
    if (!keys.includes(key) || Object.hasOwn(result, key)) throw new ContractValidationError(key);
    result[key] = entry;
  }
  return result;
}
function analyticsFilters(body: Record<string, unknown>): AnalyticsQuery {
  const result: AnalyticsQuery = {};
  if ('shareId' in body) result.shareId = uuid(body.shareId, 'shareId');
  if ('from' in body || 'to' in body) {
    result.from = requiredTimestamp(body.from, 'from');
    result.to = requiredTimestamp(body.to, 'to');
    if (result.from >= result.to) throw new ContractValidationError('to');
  }
  return result;
}
function queryLimit(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,2}$/u.test(value)) throw new ContractValidationError('limit');
  return integer(Number(value), 'limit', 1, 100);
}
function cursor(value: unknown): string {
  // Cursor contents/version/filter binding are validated by the store which issues it.
  const result = text(value, 'cursor', 1024);
  if (!/^[A-Za-z0-9_-]+$/u.test(result) || result.length % 4 === 1) throw new ContractValidationError('cursor');
  return result;
}
export const analyticsQuerySchema = contract<AnalyticsQuery>((value) => analyticsFilters(query(value, ['shareId', 'from', 'to'])));
export const uploadersQuerySchema = contract<UploadersQuery>((value) => {
  const body = query(value, ['shareId', 'from', 'to', 'limit', 'cursor']);
  return { ...analyticsFilters(body), limit: 'limit' in body ? queryLimit(body.limit) : 50, ...('cursor' in body ? { cursor: cursor(body.cursor) } : {}) };
});
export const adminUploadsQuerySchema = contract<AdminUploadsQuery>((value) => {
  const body = query(value, ['shareId', 'state', 'limit', 'cursor']);
  return {
    ...('shareId' in body ? { shareId: uuid(body.shareId, 'shareId') } : {}),
    state: 'state' in body ? enumValue(body.state, ['active', 'terminal', 'all'], 'state') : 'active',
    limit: 'limit' in body ? queryLimit(body.limit) : 50,
    ...('cursor' in body ? { cursor: cursor(body.cursor) } : {}),
  };
});
export const driveStatusQuerySchema = contract<DriveStatusQuery>((value) => {
  const body = query(value, ['shareId']);
  return 'shareId' in body ? { shareId: uuid(body.shareId, 'shareId') } : {};
});
function byKind(value: unknown): MediaKindCounts {
  const body = object(value, ['image', 'video', 'other']);
  return { image: integer(body.image, 'image'), video: integer(body.video, 'video'), other: integer(body.other, 'other') };
}
function errorCode(value: unknown): ErrorCode | null {
  return value === null ? null : enumValue(value, ERROR_CODES, 'errorCode');
}
export const apiErrorResponseSchema = contract<ApiErrorResponse>((value) => {
  const body = object(value, ['error']);
  const error = object(body.error, ['code', 'message', 'retryable', 'requestId', 'retryAfterMs']);
  return { error: {
    code: enumValue(error.code, ERROR_CODES, 'code'), message: text(error.message, 'message', 1024),
    retryable: boolean(error.retryable, 'retryable'), requestId: text(error.requestId, 'requestId', 128),
    ...('retryAfterMs' in error ? { retryAfterMs: integer(error.retryAfterMs, 'retryAfterMs') } : {}),
  } };
});
function nextCursor(value: unknown): string | null { return value === null ? null : cursor(value); }
function list<T>(value: unknown, field: string, parse: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > 100) throw new ContractValidationError(field);
  return value.map(parse);
}
export const analyticsResponseSchema = contract<AnalyticsResponse>((value) => {
  const body = object(value, ['generatedAt', 'scope', 'completed', 'current']);
  const scope = object(body.scope, ['shareId', 'from', 'to']);
  const filters = analyticsFilters({
    ...(scope.shareId !== null ? { shareId: scope.shareId } : {}),
    ...(scope.from !== null || scope.to !== null ? { from: scope.from, to: scope.to } : {}),
  });
  const completed = object(body.completed, ['files', 'bytes', 'byKind', 'senderGroups']);
  const current = object(body.current, ['active', 'failed', 'expired', 'cancelled']);
  return {
    generatedAt: requiredTimestamp(body.generatedAt, 'generatedAt'),
    scope: { shareId: filters.shareId ?? null, from: filters.from ?? null, to: filters.to ?? null },
    completed: { files: integer(completed.files, 'files'), bytes: integer(completed.bytes, 'bytes'), byKind: byKind(completed.byKind), senderGroups: integer(completed.senderGroups, 'senderGroups') },
    current: { active: integer(current.active, 'active'), failed: integer(current.failed, 'failed'), expired: integer(current.expired, 'expired'), cancelled: integer(current.cancelled, 'cancelled') },
  };
});
export const uploaderSummarySchema = contract<UploaderSummary>((value) => {
  const body = object(value, ['uploaderKey', 'identityKind', 'displayName', 'nameVariantCount', 'completedFiles', 'completedBytes', 'byKind', 'activeFiles', 'failedFiles', 'lastActivityAt']);
  return {
    uploaderKey: text(body.uploaderKey, 'uploaderKey', 1024),
    identityKind: enumValue(body.identityKind, ['session', 'member', 'legacy_name'], 'identityKind'),
    displayName: text(body.displayName, 'displayName', 120),
    nameVariantCount: integer(body.nameVariantCount, 'nameVariantCount', 1),
    completedFiles: integer(body.completedFiles, 'completedFiles'), completedBytes: integer(body.completedBytes, 'completedBytes'),
    byKind: byKind(body.byKind), activeFiles: integer(body.activeFiles, 'activeFiles'), failedFiles: integer(body.failedFiles, 'failedFiles'),
    lastActivityAt: requiredTimestamp(body.lastActivityAt, 'lastActivityAt'),
  };
});
export const uploadersResponseSchema = contract<UploadersResponse>((value) => {
  const body = object(value, ['generatedAt', 'uploaders', 'nextCursor']);
  return { generatedAt: requiredTimestamp(body.generatedAt, 'generatedAt'), uploaders: list(body.uploaders, 'uploaders', uploaderSummarySchema.parse), nextCursor: nextCursor(body.nextCursor) };
});
export const observedUploadDtoSchema = contract<ObservedUploadDto>((value) => {
  const body = object(value, ['bytes', 'phase', 'receivedAt', 'freshness']);
  return {
    bytes: integer(body.bytes, 'bytes', 0, MAX_FILE_BYTES), phase: enumValue(body.phase, OBSERVED_UPLOAD_PHASES, 'phase'),
    receivedAt: requiredTimestamp(body.receivedAt, 'receivedAt'), freshness: enumValue(body.freshness, ['live', 'stale'], 'freshness'),
  };
});
export const adminMonitoredUploadDtoSchema = contract<AdminMonitoredUploadDto>((value) => {
  const body = object(value, ['id', 'shareId', 'uploaderKey', 'uploaderName', 'name', 'mimeType', 'sizeBytes', 'state', 'googleOffset', 'createdAt', 'completedAt', 'lastErrorCode', 'observed']);
  const sizeBytes = parseByteSize(body.sizeBytes);
  const observed = body.observed === null ? null : observedUploadDtoSchema.parse(body.observed);
  if (observed && observed.bytes > sizeBytes) throw new ContractValidationError('observed.bytes');
  return {
    id: uuid(body.id, 'id'), shareId: body.shareId === null ? null : uuid(body.shareId, 'shareId'),
    uploaderKey: text(body.uploaderKey, 'uploaderKey', 1024), uploaderName: text(body.uploaderName, 'uploaderName', 120),
    name: text(body.name, 'name', 510), mimeType: enumValue(body.mimeType, ALLOWED_MIME_TYPES, 'mimeType'), sizeBytes,
    state: enumValue(body.state, UPLOAD_STATUSES, 'state'), googleOffset: integer(body.googleOffset, 'googleOffset', 0, sizeBytes),
    createdAt: requiredTimestamp(body.createdAt, 'createdAt'), completedAt: timestamp(body.completedAt, 'completedAt'),
    lastErrorCode: errorCode(body.lastErrorCode), observed,
  };
});
export const adminUploadsResponseSchema = contract<AdminUploadsResponse>((value) => {
  const body = object(value, ['generatedAt', 'uploads', 'nextCursor']);
  return { generatedAt: requiredTimestamp(body.generatedAt, 'generatedAt'), uploads: list(body.uploads, 'uploads', adminMonitoredUploadDtoSchema.parse), nextCursor: nextCursor(body.nextCursor) };
});
export const driveStatusResponseSchema = contract<DriveStatusResponse>((value) => {
  const body = object(value, ['generatedAt', 'scope', 'shareId', 'state', 'checkedAt', 'lastSuccessAt', 'stale', 'errorCode']);
  const scope = enumValue(body.scope, ['default', 'share'], 'scope');
  const shareId = body.shareId === null ? null : uuid(body.shareId, 'shareId');
  if ((scope === 'default') !== (shareId === null)) throw new ContractValidationError('shareId');
  return {
    generatedAt: requiredTimestamp(body.generatedAt, 'generatedAt'), scope, shareId,
    state: enumValue(body.state, DRIVE_CONNECTION_STATES, 'state'), checkedAt: timestamp(body.checkedAt, 'checkedAt'),
    lastSuccessAt: timestamp(body.lastSuccessAt, 'lastSuccessAt'), stale: boolean(body.stale, 'stale'), errorCode: errorCode(body.errorCode),
  };
});

// Route map is a compile-time API contract; authorization remains server-side.
export interface ApiContracts {
  'POST /api/auth/login': { request: LoginRequest; response: AuthResponse };
  'GET /api/auth/session': { request: void; response: SessionResponse };
  'POST /api/auth/logout': { request: CompleteUploadRequest; response: LogoutResponse };
  'POST /api/auth/shares/:slug/unlock': { request: UnlockShareRequest; response: UnlockShareResponse };
  'POST /api/uploads/:id/progress': { request: UploadProgressRequest; response: UploadProgressResponse };
  'GET /api/admin/analytics': { request: AnalyticsQuery; response: AnalyticsResponse };
  'GET /api/admin/uploaders': { request: UploadersQuery; response: UploadersResponse };
  'GET /api/admin/uploads': { request: AdminUploadsQuery; response: AdminUploadsResponse };
  'GET /api/admin/drive-status': { request: DriveStatusQuery; response: DriveStatusResponse };
  'GET /api/admin/shares': { request: void; response: ListSharesResponse };
  'POST /api/admin/shares': { request: CreateShareRequest; response: CreateShareResponse };
  'PATCH /api/admin/shares/:id': { request: UpdateShareRequest; response: UpdateShareResponse };
  'DELETE /api/admin/shares/:id': { request: CompleteUploadRequest; response: DeleteShareResponse };
  'GET /api/admin/shares/:id/uploads': { request: void; response: ListUploadsResponse };
  'GET /api/shares/:slug': { request: void; response: GetShareResponse };
  'POST /api/shares/:slug/unlock': { request: UnlockShareRequest; response: UnlockShareResponse };
  'POST /api/shares/:slug/uploads': { request: MemberUploadRequest; response: CreateUploadResponse };
  'POST /api/uploads': { request: CreateUploadRequest; response: CreateUploadResponse };
  'GET /api/uploads/:id': { request: void; response: GetUploadResponse };
  'POST /api/uploads/:id/session': { request: CompleteUploadRequest; response: ReissueSessionResponse };
  'POST /api/uploads/:id/complete': { request: CompleteUploadRequest; response: CompleteUploadResponse };
  'DELETE /api/uploads/:id': { request: CompleteUploadRequest; response: CancelUploadResponse };
}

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
export interface LoginRequest { username: string; password: string }
export interface AuthResponse { member: MemberDto; csrfToken: string }
export type SessionResponse = AuthResponse;
export type LogoutResponse = void;

// Admin chooses a folder when creating a share; member requests never choose it.
export interface CreateShareRequest {
  title: string;
  folderId: string;
  passcode?: string;
  maxFileBytes?: number;
  expiresAt?: string | null;
}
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
function timestamp(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) throw new ContractValidationError('expiresAt');
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) throw new ContractValidationError('expiresAt');
  return value;
}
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
  const body = object(value, ['username', 'password']);
  const username = text(body.username, 'username', 64).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]*$/u.test(username)) throw new ContractValidationError('username');
  // Login must accept existing credentials, not enforce provisioning's minimum length.
  return { username, password: text(body.password, 'password', 1024) };
});
export const createShareRequestSchema = contract<CreateShareRequest>((value) => {
  const body = object(value, ['title', 'folderId', 'passcode', 'maxFileBytes', 'expiresAt']);
  const title = text(body.title, 'title', 200).trim();
  const folderId = text(body.folderId, 'folderId', 256);
  if (!title || !/^[a-zA-Z0-9_-]+$/u.test(folderId)) throw new ContractValidationError(!title ? 'title' : 'folderId');
  const result: CreateShareRequest = { title, folderId };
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

// Route map is a compile-time API contract; authorization remains server-side.
export interface ApiContracts {
  'POST /api/auth/login': { request: LoginRequest; response: AuthResponse };
  'GET /api/auth/session': { request: void; response: SessionResponse };
  'POST /api/auth/logout': { request: CompleteUploadRequest; response: LogoutResponse };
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

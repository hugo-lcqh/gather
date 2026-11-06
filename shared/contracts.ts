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
  'OAUTH_CLIENT_NOT_WEB', 'OAUTH_CLIENT_FROM_ENV', 'OAUTH_CLIENT_NOT_CONFIGURED',
  'OAUTH_CALLBACK_INVALID', 'OAUTH_STATE_INVALID', 'OAUTH_DENIED', 'OAUTH_TOKEN_INVALID',
  'SCOPE_NOT_GRANTED', 'ACCOUNT_LIMIT_REACHED', 'ACCOUNT_IN_USE', 'SHARE_ACCOUNT_CHANGED',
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
  accountId?: GoogleAccountId;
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
export interface AdminShareDto extends ShareDto {
  folderId: string;
  // Optional while legacy env-only producers upgrade; never present on ShareDto.
  accountId?: GoogleAccountId;
  accountEmail?: string | null;
}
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

// Admin Google contracts. Credentials occur only in the PUT request, never in DTOs.
export type GoogleAccountId = string; // Runtime: literal "env" or canonical UUID v4.
export const GOOGLE_ACCOUNT_STATUSES = ['provisioning', 'active', 'needs_reauth', 'disabled'] as const;
export type GoogleAccountStatus = typeof GOOGLE_ACCOUNT_STATUSES[number];
export const GOOGLE_WARNING_CODES = ['REDIRECT_URI_MISSING'] as const;
export type GoogleWarningCode = typeof GOOGLE_WARNING_CODES[number];
export const GOOGLE_CALLBACK_ERROR_CODES = [
  'OAUTH_CLIENT_NOT_CONFIGURED', 'OAUTH_CALLBACK_INVALID', 'OAUTH_STATE_INVALID',
  'OAUTH_DENIED', 'OAUTH_TOKEN_INVALID', 'SCOPE_NOT_GRANTED', 'ACCOUNT_LIMIT_REACHED',
  'DRIVE_AUTH_UNAVAILABLE', 'DRIVE_UNAVAILABLE',
] as const satisfies readonly ErrorCode[];
export type GoogleCallbackErrorCode = typeof GOOGLE_CALLBACK_ERROR_CODES[number];
export const MAX_GOOGLE_CLIENT_JSON_BYTES = 16 * 1024;
export interface GoogleQuotaDto { limit: string | null; usage: string | null }
export const GOOGLE_ACCOUNT_HEALTH_ERROR_CODES = ['DRIVE_AUTH_UNAVAILABLE', 'DRIVE_QUOTA_EXCEEDED', 'DRIVE_UNAVAILABLE'] as const;
export interface GoogleAccountHealthDto {
  state: 'connected' | 'error' | 'unknown';
  errorCode?: typeof GOOGLE_ACCOUNT_HEALTH_ERROR_CODES[number];
}
export interface GoogleAccountDto {
  id: GoogleAccountId;
  /** Null only for the virtual env account before its identity is cached. */
  email: string | null;
  displayName: string;
  status: GoogleAccountStatus;
  isDefault: boolean;
  rootFolderId: string | null;
  shareCount: number;
  quota: GoogleQuotaDto | null;
  /** Absent only on legacy/internal projections; the accounts API always supplies cached health. */
  health?: GoogleAccountHealthDto;
}
export interface GoogleClientResponse {
  configured: boolean;
  source: 'env' | 'db' | null;
  clientIdHint: string | null;
  redirectUri: string;
}
export type PutGoogleClientRequest = { currentPassword: string } & (
  | { clientId: string; clientSecret: string; json?: never }
  | { json: string; clientId?: never; clientSecret?: never }
);
// Parsed input only, not a response contract.
export interface GoogleWebClientInput { clientId: string; clientSecret: string; redirectUris?: string[] }
export interface PutGoogleClientResponse extends GoogleClientResponse { warnings: GoogleWarningCode[] }
export interface ListGoogleAccountsResponse { accounts: GoogleAccountDto[] }
export interface ConnectGoogleAccountResponse { authUrl: string }
export interface UpdateGoogleAccountRequest { disabled?: boolean; isDefault?: true }
export type CheckGoogleAccountResponse = GoogleAccountDto;
export type UpdateGoogleAccountResponse = GoogleAccountDto;
export interface DeleteGoogleAccountResponse { revoked: boolean }
export interface ChangeShareAccountRequest { accountId: GoogleAccountId; expectedAccountId: GoogleAccountId }
export type ChangeShareAccountResponse = AdminShareDto;

export class ContractValidationError extends Error {
  constructor(readonly field: string, readonly code: ErrorCode = 'INVALID_REQUEST') {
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
function googleAccountId(value: unknown, field: string): GoogleAccountId {
  return value === 'env' ? value : uuid(value, field);
}
export const googleAccountIdSchema = contract<GoogleAccountId>((value) => googleAccountId(value, 'accountId'));
export const googleWarningCodeSchema = contract<GoogleWarningCode>((value) => enumValue(value, GOOGLE_WARNING_CODES, 'warning'));
export const googleCallbackErrorCodeSchema = contract<GoogleCallbackErrorCode>((value) => enumValue(value, GOOGLE_CALLBACK_ERROR_CODES, 'code'));
// Never reflect untrusted JSON keys (which may themselves contain credentials) in errors.
function googleObject(value: unknown, keys: readonly string[], field = 'body'): Record<string, unknown> {
  try { return object(value, keys); }
  catch (error) {
    if (!(error instanceof ContractValidationError)) throw error;
    throw new ContractValidationError(field);
  }
}
function httpUrl(value: unknown, field: string): string {
  const result = text(value, field, 2048);
  let url: URL;
  try { url = new URL(result); }
  catch { throw new ContractValidationError(field); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new ContractValidationError(field);
  return result;
}
function clientCredential(value: unknown, field: string): string {
  const result = text(value, field, field === 'clientId' ? 256 : 1024);
  if (/\s/u.test(result)) throw new ContractValidationError(field);
  return result;
}
export const googleWebClientJsonSchema = contract<GoogleWebClientInput>((value) => {
  if (typeof value !== 'string' || !value.length || new TextEncoder().encode(value).length > MAX_GOOGLE_CLIENT_JSON_BYTES) throw new ContractValidationError('json');
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new ContractValidationError('json'); }
  const root = googleObject(parsed, ['web', 'installed'], 'json');
  if ('installed' in root) throw new ContractValidationError('json', 'OAUTH_CLIENT_NOT_WEB');
  const web = googleObject(root.web, ['client_id', 'client_secret', 'redirect_uris', 'project_id', 'auth_uri', 'token_uri', 'auth_provider_x509_cert_url', 'javascript_origins'], 'json');
  let redirectUris: string[] | undefined;
  if ('redirect_uris' in web) {
    if (!Array.isArray(web.redirect_uris) || web.redirect_uris.length > 100) throw new ContractValidationError('redirect_uris');
    redirectUris = web.redirect_uris.map((uri) => httpUrl(uri, 'redirect_uris'));
  }
  return {
    clientId: clientCredential(web.client_id, 'clientId'), clientSecret: clientCredential(web.client_secret, 'clientSecret'),
    ...(redirectUris !== undefined ? { redirectUris } : {}),
  };
});
export const putGoogleClientRequestSchema = contract<PutGoogleClientRequest>((value) => {
  const body = googleObject(value, ['currentPassword', 'clientId', 'clientSecret', 'json']);
  // Match login's UTF-8 limit and preserve the password verbatim for verify-only auth.
  if (typeof body.currentPassword !== 'string' || !body.currentPassword.length || new TextEncoder().encode(body.currentPassword).length > 1024) throw new ContractValidationError('currentPassword');
  if ('json' in body) {
    if ('clientId' in body || 'clientSecret' in body) throw new ContractValidationError('body');
    googleWebClientJsonSchema.parse(body.json);
    return { currentPassword: body.currentPassword, json: body.json as string };
  }
  return { currentPassword: body.currentPassword, clientId: clientCredential(body.clientId, 'clientId'), clientSecret: clientCredential(body.clientSecret, 'clientSecret') };
});
export const updateGoogleAccountRequestSchema = contract<UpdateGoogleAccountRequest>((value) => {
  const body = googleObject(value, ['disabled', 'isDefault']);
  if (Object.keys(body).length === 0) throw new ContractValidationError('body');
  if ('isDefault' in body && body.isDefault !== true) throw new ContractValidationError('isDefault');
  const result: UpdateGoogleAccountRequest = {
    ...('disabled' in body ? { disabled: boolean(body.disabled, 'disabled') } : {}),
    ...('isDefault' in body ? { isDefault: true as const } : {}),
  };
  if (result.disabled && result.isDefault) throw new ContractValidationError('isDefault');
  return result;
});
export const changeShareAccountRequestSchema = contract<ChangeShareAccountRequest>((value) => {
  const body = googleObject(value, ['accountId', 'expectedAccountId']);
  return { accountId: googleAccountId(body.accountId, 'accountId'), expectedAccountId: googleAccountId(body.expectedAccountId, 'expectedAccountId') };
});
function quotaBytes(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/u.test(value)) throw new ContractValidationError(field);
  return value;
}
export const googleQuotaDtoSchema = contract<GoogleQuotaDto>((value) => {
  const body = googleObject(value, ['limit', 'usage']);
  return { limit: quotaBytes(body.limit, 'limit'), usage: quotaBytes(body.usage, 'usage') };
});
export const googleAccountHealthDtoSchema = contract<GoogleAccountHealthDto>((value) => {
  const body = googleObject(value, ['state', 'errorCode']);
  const state = enumValue(body.state, ['connected', 'error', 'unknown'], 'state');
  if ('errorCode' in body) {
    if (state !== 'error') throw new ContractValidationError('errorCode');
    return { state, errorCode: enumValue(body.errorCode, GOOGLE_ACCOUNT_HEALTH_ERROR_CODES, 'errorCode') };
  }
  return { state };
});
export const googleAccountDtoSchema = contract<GoogleAccountDto>((value) => {
  const body = googleObject(value, ['id', 'email', 'displayName', 'status', 'isDefault', 'rootFolderId', 'shareCount', 'quota', 'health']);
  const rootFolderId = body.rootFolderId === null ? null : text(body.rootFolderId, 'rootFolderId', 200);
  if (rootFolderId !== null && !/^[A-Za-z0-9_-]+$/u.test(rootFolderId)) throw new ContractValidationError('rootFolderId');
  const status = enumValue(body.status, GOOGLE_ACCOUNT_STATUSES, 'status');
  const isDefault = boolean(body.isDefault, 'isDefault');
  if (isDefault && status !== 'active') throw new ContractValidationError('isDefault');
  const id = googleAccountId(body.id, 'id');
  return {
    id, email: id === 'env' && body.email === null ? null : text(body.email, 'email', 320), displayName: text(body.displayName, 'displayName', 200, 0),
    status, isDefault, rootFolderId, shareCount: integer(body.shareCount, 'shareCount'),
    quota: body.quota === null ? null : googleQuotaDtoSchema.parse(body.quota),
    ...('health' in body ? { health: googleAccountHealthDtoSchema.parse(body.health) } : {}),
  };
});
export const listGoogleAccountsResponseSchema = contract<ListGoogleAccountsResponse>((value) => {
  const body = googleObject(value, ['accounts']);
  if (!Array.isArray(body.accounts) || body.accounts.length > 11) throw new ContractValidationError('accounts');
  const accounts = body.accounts.map(googleAccountDtoSchema.parse);
  if (accounts.filter(({ id }) => id !== 'env').length > 10 || new Set(accounts.map(({ id }) => id)).size !== accounts.length || accounts.filter(({ isDefault }) => isDefault).length > 1) throw new ContractValidationError('accounts');
  return { accounts };
});
function googleClientFields(body: Record<string, unknown>): GoogleClientResponse {
  const configured = boolean(body.configured, 'configured');
  const source = body.source === null ? null : enumValue(body.source, ['env', 'db'], 'source');
  const clientIdHint = body.clientIdHint === null ? null : text(body.clientIdHint, 'clientIdHint', 32);
  if (configured !== (source !== null) || configured !== (clientIdHint !== null)) throw new ContractValidationError('configured');
  return { configured, source, clientIdHint, redirectUri: httpUrl(body.redirectUri, 'redirectUri') };
}
export const googleClientResponseSchema = contract<GoogleClientResponse>((value) => googleClientFields(googleObject(value, ['configured', 'source', 'clientIdHint', 'redirectUri'])));
export const putGoogleClientResponseSchema = contract<PutGoogleClientResponse>((value) => {
  const body = googleObject(value, ['configured', 'source', 'clientIdHint', 'redirectUri', 'warnings']);
  if (!Array.isArray(body.warnings) || body.warnings.length > GOOGLE_WARNING_CODES.length) throw new ContractValidationError('warnings');
  return { ...googleClientFields(body), warnings: body.warnings.map(googleWarningCodeSchema.parse) };
});
export const connectGoogleAccountResponseSchema = contract<ConnectGoogleAccountResponse>((value) => {
  const body = googleObject(value, ['authUrl']);
  const authUrl = httpUrl(body.authUrl, 'authUrl');
  const url = new URL(authUrl);
  if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth') throw new ContractValidationError('authUrl');
  return { authUrl };
});
export const checkGoogleAccountResponseSchema = googleAccountDtoSchema;
export const updateGoogleAccountResponseSchema = googleAccountDtoSchema;
export const deleteGoogleAccountResponseSchema = contract<DeleteGoogleAccountResponse>((value) => {
  const body = googleObject(value, ['revoked']);
  return { revoked: boolean(body.revoked, 'revoked') };
});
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
  const body = object(value, ['title', 'folderMode', 'folderId', 'passcode', 'maxFileBytes', 'expiresAt', 'accountId']);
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
  if ('accountId' in body) result.accountId = googleAccountId(body.accountId, 'accountId');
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

export const changeShareAccountResponseSchema = contract<ChangeShareAccountResponse>((value) => {
  const body = googleObject(value, ['id', 'slug', 'title', 'maxFileBytes', 'expiresAt', 'createdAt', 'active', 'requiresPasscode', 'folderId', 'accountId', 'accountEmail']);
  const folderId = text(body.folderId, 'folderId', 200);
  if (!/^[A-Za-z0-9_-]+$/u.test(folderId)) throw new ContractValidationError('folderId');
  return {
    id: uuid(body.id, 'id'), slug: text(body.slug, 'slug', 200), title: text(body.title, 'title', 200),
    maxFileBytes: parseByteSize(body.maxFileBytes, 'maxFileBytes'), expiresAt: timestamp(body.expiresAt),
    createdAt: requiredTimestamp(body.createdAt, 'createdAt'), active: boolean(body.active, 'active'),
    requiresPasscode: boolean(body.requiresPasscode, 'requiresPasscode'), folderId,
    accountId: googleAccountId(body.accountId, 'accountId'), accountEmail: body.accountEmail === null ? null : text(body.accountEmail, 'accountEmail', 320),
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
  'GET /api/admin/google/client': { request: void; response: GoogleClientResponse };
  'PUT /api/admin/google/client': { request: PutGoogleClientRequest; response: PutGoogleClientResponse };
  'GET /api/admin/google/accounts': { request: void; response: ListGoogleAccountsResponse };
  'POST /api/admin/google/connect': { request: CompleteUploadRequest; response: ConnectGoogleAccountResponse };
  'POST /api/admin/google/accounts/:id/check': { request: CompleteUploadRequest; response: CheckGoogleAccountResponse };
  'PATCH /api/admin/google/accounts/:id': { request: UpdateGoogleAccountRequest; response: UpdateGoogleAccountResponse };
  'DELETE /api/admin/google/accounts/:id': { request: CompleteUploadRequest; response: DeleteGoogleAccountResponse };
  'POST /api/admin/shares/:id/account': { request: ChangeShareAccountRequest; response: ChangeShareAccountResponse };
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

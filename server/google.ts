import { createSign } from 'node:crypto';
import { normalizeFolderName } from '../shared/contracts.js';
import { validateOrigin } from './security.js';

const API = 'https://www.googleapis.com/drive/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

export type GoogleCredentials =
  | { type: 'oauth'; clientId: string; clientSecret: string; refreshToken: string }
  | { type: 'service_account'; clientEmail: string; privateKey: string };

export type GoogleErrorCode = 'DRIVE_AUTH_UNAVAILABLE' | 'DRIVE_UNAVAILABLE' | 'DRIVE_QUOTA_EXCEEDED'
  | 'INVALID_FILE' | 'INVALID_FOLDER' | 'FOLDER_MISMATCH' | 'UPLOAD_MISMATCH' | 'INVALID_UPLOAD_URL';

/** Safe to map to an API error. Never includes upstream payloads, credentials or capability URLs. */
export class GoogleDriveError extends Error {
  constructor(public readonly code: GoogleErrorCode, public readonly retryable = false, public readonly httpStatus?: number) {
    super(code);
    this.name = 'GoogleDriveError';
  }
}

export interface UploadMetadata {
  /** Must come from trusted admin configuration, never a member DTO. */
  folderId: string;
  /** Preallocated and persisted by the backend before initiation. */
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  uploadId: string;
  instanceId: string;
}

/** Snapshot loaded from the durable creation request; folderId must already be persisted. */
export interface DriveFolderExpectation {
  folderId: string;
  parentFolderId: string;
  name: string;
  requestId: string;
  instanceId: string;
}

/** Root IDs and markers are allocated/persisted before any Google POST. */
export interface DriveAppRootExpectation {
  folderId: string;
  requestId: string;
  instanceId: string;
}

export interface GoogleAboutUser {
  user: { permissionId: string; emailAddress: string; displayName: string };
  storageQuota: { limit: string | null; usage: string | null };
}

/** Internal machine reasons only; never pass upstream descriptions or responses to hooks. */
export type GoogleAuthFailureReason = 'invalid_grant' | 'invalid_client' | 'unauthorized_client';

export interface DriveFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  size: string;
  parents: string[];
  owners: { permissionId: string }[];
  trashed: boolean;
  appProperties: { uploaderUploadId: string; uploaderInstanceId: string };
}

type Json = Record<string, unknown>;
function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new GoogleDriveError('DRIVE_UNAVAILABLE');
  return value as Json;
}
function hasProperty(value: unknown, key: string, expected: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (value as Json)[key] === expected;
}
function validId(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
}
function validateMetadata(input: UploadMetadata): void {
  if (![input.folderId, input.fileId, input.uploadId, input.instanceId].every(validId)
    || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0
    || typeof input.name !== 'string' || !input.name.trim() || Array.from(input.name).length > 255
    || /[/\\]/u.test(input.name)
    || Array.from(input.name).some(char => char.codePointAt(0)! < 32 || char.codePointAt(0) === 127)
    || typeof input.mimeType !== 'string' || !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(input.mimeType)) {
    throw new GoogleDriveError('INVALID_FILE');
  }
}

/** A resumable URL is a bearer capability: do not log or persist it in the browser. */
export function validateUploadUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'www.googleapis.com' || url.port
      || url.username || url.password || url.hash || url.pathname !== '/upload/drive/v3/files'
      || url.searchParams.get('uploadType') !== 'resumable' || !url.searchParams.get('upload_id')) {
      throw new Error();
    }
    return url.href;
  } catch {
    throw new GoogleDriveError('INVALID_UPLOAD_URL');
  }
}

export class GoogleDriveAdapter {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly appOrigin?: string;
  private token?: { value: string; expiresAt: number };
  private refreshing?: Promise<string>;
  private authInvalid = false;
  private readonly onAuthFailure?: (reason: GoogleAuthFailureReason) => void | Promise<void>;

  constructor(private readonly credentials: GoogleCredentials, options: {
    fetch?: typeof fetch;
    now?: () => number;
    appOrigin?: string;
    onAuthFailure?: (reason: GoogleAuthFailureReason) => void | Promise<void>;
  } = {}) {
    this.onAuthFailure = options.onAuthFailure;
    this.fetcher = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    if (options.appOrigin) {
      try {
        this.appOrigin = validateOrigin(options.appOrigin);
      } catch { throw new GoogleDriveError('INVALID_UPLOAD_URL'); }
    }
    const values = credentials.type === 'oauth'
      ? [credentials.clientId, credentials.clientSecret, credentials.refreshToken]
      : [credentials.clientEmail, credentials.privateKey];
    if (values.some(value => typeof value !== 'string' || !value.trim())) {
      throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    }
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    } catch { throw new GoogleDriveError('DRIVE_UNAVAILABLE', true); }
  }

  private async json(response: Response): Promise<Json> {
    try { return object(await response.json()); }
    catch { throw new GoogleDriveError('DRIVE_UNAVAILABLE'); }
  }

  private async refresh(): Promise<string> {
    const body = new URLSearchParams();
    if (this.credentials.type === 'oauth') {
      body.set('grant_type', 'refresh_token');
      body.set('client_id', this.credentials.clientId);
      body.set('client_secret', this.credentials.clientSecret);
      body.set('refresh_token', this.credentials.refreshToken);
    } else {
      const issuedAt = Math.floor(this.now() / 1000);
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
        iss: this.credentials.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: issuedAt, exp: issuedAt + 3600,
      })}`;
      try {
        const signature = createSign('RSA-SHA256').update(unsigned).sign(this.credentials.privateKey, 'base64url');
        body.set('grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer');
        body.set('assertion', `${unsigned}.${signature}`);
      } catch { throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE'); }
    }
    const response = await this.send(TOKEN_URL, { method: 'POST', body });
    if (!response.ok) {
      if (response.status === 400 || response.status === 401) {
        this.authInvalid = true;
        // Preserve the local fail-closed latch for all 400/401s, but persist reauth
        // only for recognized credential failures, never arbitrary upstream text.
        let reason: unknown;
        try { reason = (await this.json(response)).error; } catch { /* Safe error below. */ }
        if (reason === 'invalid_grant' || reason === 'invalid_client' || reason === 'unauthorized_client') {
          try { await this.onAuthFailure?.(reason); } catch { /* A hook must not leak its error or replace the auth failure. */ }
        }
        throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
      }
      throw new GoogleDriveError('DRIVE_UNAVAILABLE', response.status === 429 || response.status >= 500);
    }
    const data = await this.json(response);
    if (typeof data.access_token !== 'string' || !/^[\x21-\x7e]+$/.test(data.access_token)
      || typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 60) {
      throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    }
    this.token = { value: data.access_token, expiresAt: this.now() + (data.expires_in - 60) * 1000 };
    return this.token.value;
  }

  private async accessToken(): Promise<string> {
    if (this.authInvalid) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    if (this.token && this.token.expiresAt > this.now()) return this.token.value;
    if (!this.refreshing) this.refreshing = this.refresh().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${await this.accessToken()}`);
    const response = await this.send(url, { ...init, headers });
    if (!response.ok) {
      if (response.status === 401) {
        this.token = undefined;
        throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE', false, response.status);
      }
      // Inspect only known machine codes; never expose the Google response.
      if (response.status === 403) {
        let reasons: unknown[] = [];
        try {
          const error = object((await this.json(response)).error);
          if (Array.isArray(error.errors)) reasons = error.errors.map(item => object(item).reason);
        } catch { /* Fail closed below. */ }
        if (reasons.includes('storageQuotaExceeded')) throw new GoogleDriveError('DRIVE_QUOTA_EXCEEDED', false, response.status);
        throw new GoogleDriveError('DRIVE_UNAVAILABLE', reasons.includes('rateLimitExceeded') || reasons.includes('userRateLimitExceeded'), response.status);
      }
      throw new GoogleDriveError('DRIVE_UNAVAILABLE', response.status === 429 || response.status >= 500, response.status);
    }
    return response;
  }

  private async get(path: string, fields: string): Promise<Json> {
    return this.json(await this.request(`${API}/${path}?${new URLSearchParams({ fields })}`));
  }

  /** Reject shared drives and folders merely shared with this identity (editor != owner). */
  async checkFolderAccess(folderId: string): Promise<{ folderId: string; ownerPermissionId: string; storageQuota: Json }> {
    if (!validId(folderId)) throw new GoogleDriveError('INVALID_FOLDER');
    const about = await this.get('about', 'user(permissionId),storageQuota');
    const owner = object(about.user).permissionId;
    const folder = await this.get(`files/${folderId}`, 'id,mimeType,trashed,owners(permissionId),driveId,capabilities(canAddChildren)');
    if (typeof owner !== 'string' || !owner || folder.id !== folderId || folder.mimeType !== FOLDER_MIME
      || folder.trashed !== false || folder.driveId !== undefined
      || object(folder.capabilities).canAddChildren !== true
      || !Array.isArray(folder.owners) || !folder.owners.some(item => object(item).permissionId === owner)) {
      throw new GoogleDriveError('INVALID_FOLDER');
    }
    return { folderId, ownerPermissionId: owner, storageQuota: object(about.storageQuota) };
  }

  /** Uses only drive.file; quota stays decimal text (missing/unlimited is not zero). */
  async getAboutUser(): Promise<GoogleAboutUser> {
    const about = await this.get('about', 'user(emailAddress,displayName,permissionId),storageQuota(limit,usage)');
    const user = object(about.user);
    const quota = about.storageQuota === undefined ? {} : object(about.storageQuota);
    if (typeof user.permissionId !== 'string' || !validId(user.permissionId)
      || typeof user.emailAddress !== 'string' || !user.emailAddress.trim() || user.emailAddress.length > 320
      || typeof user.displayName !== 'string' || user.displayName.length > 200) {
      throw new GoogleDriveError('DRIVE_UNAVAILABLE');
    }
    const bytes = (value: unknown): string | null => {
      if (value === undefined || value === null) return null;
      if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value)) throw new GoogleDriveError('DRIVE_UNAVAILABLE');
      return value;
    };
    return {
      user: { permissionId: user.permissionId, emailAddress: user.emailAddress, displayName: user.displayName },
      storageQuota: { limit: bytes(quota.limit), usage: bytes(quota.usage) },
    };
  }

  async generateFileId(): Promise<string> {
    const data = await this.json(await this.request(`${API}/files/generateIds?count=1&space=drive&type=files`));
    if (!Array.isArray(data.ids) || data.ids.length !== 1 || !validId(data.ids[0])) {
      throw new GoogleDriveError('DRIVE_UNAVAILABLE');
    }
    return data.ids[0] as string;
  }

  /** Recover/create only the saved ID. Never allocate IDs or grant permissions here. */
  async createFolder(expected: DriveFolderExpectation): Promise<{ folderId: string }> {
    try {
      if (!expected || ![expected.folderId, expected.parentFolderId, expected.requestId, expected.instanceId].every(validId)
        || expected.folderId === expected.parentFolderId || normalizeFolderName(expected.name) !== expected.name) {
        throw new Error();
      }
    } catch { throw new GoogleDriveError('INVALID_FOLDER'); }

    const { ownerPermissionId } = await this.checkFolderAccess(expected.parentFolderId);
    const lookup = () => this.get(`files/${expected.folderId}`,
      'id,name,mimeType,parents,trashed,owners(permissionId),driveId,capabilities(canAddChildren),appProperties');
    const verify = (folder: Json): { folderId: string } => {
      if (folder.id !== expected.folderId || folder.name !== expected.name || folder.mimeType !== FOLDER_MIME
        || folder.trashed !== false || folder.driveId !== undefined
        || !Array.isArray(folder.parents) || folder.parents.length !== 1 || folder.parents[0] !== expected.parentFolderId
        || !Array.isArray(folder.owners) || !folder.owners.some(owner => hasProperty(owner, 'permissionId', ownerPermissionId))
        || !hasProperty(folder.capabilities, 'canAddChildren', true)
        || !hasProperty(folder.appProperties, 'uploaderShareRequestId', expected.requestId)
        || !hasProperty(folder.appProperties, 'uploaderInstanceId', expected.instanceId)) {
        throw new GoogleDriveError('FOLDER_MISMATCH');
      }
      return { folderId: expected.folderId };
    };

    let existing: Json | undefined;
    try { existing = await lookup(); }
    catch (error) {
      // Only the exact child lookup may interpret 404 as permission to create.
      if (!(error instanceof GoogleDriveError) || error.httpStatus !== 404) throw error;
    }
    if (existing) return verify(existing);

    try {
      const response = await this.request(`${API}/files?fields=id`, {
        method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify({ id: expected.folderId, name: expected.name, mimeType: FOLDER_MIME,
          parents: [expected.parentFolderId], appProperties: {
            uploaderShareRequestId: expected.requestId, uploaderInstanceId: expected.instanceId,
          } }),
      });
      if ((await this.json(response)).id !== expected.folderId) throw new GoogleDriveError('DRIVE_UNAVAILABLE');
    } catch (error) {
      // A concurrent/replayed POST may conflict, but is not success until verified.
      if (!(error instanceof GoogleDriveError) || error.httpStatus !== 409) throw error;
    }
    return verify(await lookup());
  }

  /** Recover only the persisted root ID; never search by name or allocate a replacement. */
  async createAppRootFolder(expected: DriveAppRootExpectation): Promise<{ folderId: string }> {
    if (!expected || ![expected.folderId, expected.requestId, expected.instanceId].every(validId)) {
      throw new GoogleDriveError('INVALID_FOLDER');
    }
    const about = await this.get('about', 'user(permissionId)');
    const ownerPermissionId = object(about.user).permissionId;
    if (typeof ownerPermissionId !== 'string' || !validId(ownerPermissionId)) throw new GoogleDriveError('DRIVE_UNAVAILABLE');
    const lookup = () => this.get(`files/${expected.folderId}`,
      'id,name,mimeType,trashed,owners(permissionId),driveId,capabilities(canAddChildren),appProperties');
    const verify = (folder: Json): { folderId: string } => {
      if (folder.id !== expected.folderId || folder.name !== 'Gather Uploads' || folder.mimeType !== FOLDER_MIME
        || folder.trashed !== false || folder.driveId !== undefined
        || !Array.isArray(folder.owners) || !folder.owners.some(owner => hasProperty(owner, 'permissionId', ownerPermissionId))
        || !hasProperty(folder.capabilities, 'canAddChildren', true)
        || !hasProperty(folder.appProperties, 'uploaderRootRequestId', expected.requestId)
        || !hasProperty(folder.appProperties, 'uploaderInstanceId', expected.instanceId)) {
        throw new GoogleDriveError('FOLDER_MISMATCH');
      }
      return { folderId: expected.folderId };
    };
    let existing: Json | undefined;
    try { existing = await lookup(); }
    catch (error) {
      if (!(error instanceof GoogleDriveError) || error.httpStatus !== 404) throw error;
    }
    if (existing) return verify(existing);
    try {
      const response = await this.request(`${API}/files?fields=id`, {
        method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        // No explicit parent: Google places this folder in the identity's My Drive.
        body: JSON.stringify({ id: expected.folderId, name: 'Gather Uploads', mimeType: FOLDER_MIME,
          appProperties: { uploaderRootRequestId: expected.requestId, uploaderInstanceId: expected.instanceId } }),
      });
      if ((await this.json(response)).id !== expected.folderId) throw new GoogleDriveError('DRIVE_UNAVAILABLE');
    } catch (error) {
      if (!(error instanceof GoogleDriveError) || error.httpStatus !== 409) throw error;
    }
    return verify(await lookup());
  }

  /** Returns only the direct-browser capability, never an OAuth access token. Do not blindly retry initiation. */
  async createResumableUploadSession(input: UploadMetadata): Promise<{ uploadUrl: string; fileId: string }> {
    validateMetadata(input);
    await this.checkFolderAccess(input.folderId);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': input.mimeType,
      'X-Upload-Content-Length': String(input.sizeBytes),
    };
    if (this.appOrigin) headers.Origin = this.appOrigin;
    const response = await this.request(`${UPLOAD_URL}?uploadType=resumable`, {
      method: 'POST', headers,
      body: JSON.stringify({ id: input.fileId, name: input.name, mimeType: input.mimeType,
        parents: [input.folderId], appProperties: {
          uploaderUploadId: input.uploadId, uploaderInstanceId: input.instanceId,
        } }),
    });
    const location = response.headers.get('Location');
    if (!location) throw new GoogleDriveError('INVALID_UPLOAD_URL');
    return { uploadUrl: validateUploadUrl(location), fileId: input.fileId };
  }

  /** Expected values must be loaded from the server's saved upload, not supplied by the completing browser. */
  async verifyFile(expected: UploadMetadata): Promise<DriveFileMetadata> {
    validateMetadata(expected);
    const { ownerPermissionId } = await this.checkFolderAccess(expected.folderId);
    const file = await this.get(`files/${expected.fileId}`, 'id,name,size,mimeType,parents,owners(permissionId),trashed,driveId,appProperties');
    if (file.id !== expected.fileId || file.name !== expected.name || file.mimeType !== expected.mimeType
      || file.size !== String(expected.sizeBytes) || file.trashed !== false || file.driveId !== undefined
      || !Array.isArray(file.parents) || file.parents.length !== 1 || file.parents[0] !== expected.folderId
      || !Array.isArray(file.owners) || !file.owners.some(item => object(item).permissionId === ownerPermissionId)
      || object(file.appProperties).uploaderUploadId !== expected.uploadId
      || object(file.appProperties).uploaderInstanceId !== expected.instanceId) {
      throw new GoogleDriveError('UPLOAD_MISMATCH');
    }
    return file as unknown as DriveFileMetadata;
  }
}

export function googleCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): GoogleCredentials {
  const oauth = [env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_REFRESH_TOKEN];
  const service = [env.GOOGLE_SERVICE_ACCOUNT_EMAIL, env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY];
  if (oauth.some(Boolean) && service.some(Boolean)) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
  if (oauth.every(value => value?.trim())) return {
    type: 'oauth', clientId: oauth[0]!, clientSecret: oauth[1]!, refreshToken: oauth[2]!,
  };
  if (service.every(value => value?.trim())) return {
    type: 'service_account', clientEmail: service[0]!, privateKey: service[1]!.replace(/\\n/g, '\n'),
  };
  throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
}

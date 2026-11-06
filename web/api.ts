import type {
  CreateShareRequest, UpdateShareRequest,
  CreateShareResponse, UpdateShareResponse, ListSharesResponse, ListUploadsResponse,
  GetShareResponse, UnlockShareResponse, MemberUploadRequest, CreateUploadRequest,
  CreateUploadResponse, GetUploadResponse, ReissueSessionResponse,
  CompleteUploadResponse, CancelUploadResponse, ErrorCode,
  AnalyticsQuery, AnalyticsResponse, UploadersQuery, UploadersResponse,
  AdminUploadsQuery, AdminUploadsResponse, DriveStatusQuery, DriveStatusResponse,
  UploadProgressRequest, UploadProgressResponse,
  GoogleClientResponse, PutGoogleClientRequest, PutGoogleClientResponse,
  ListGoogleAccountsResponse, CheckGoogleAccountResponse, UpdateGoogleAccountRequest,
  UpdateGoogleAccountResponse, DeleteGoogleAccountResponse,
  ChangeShareAccountRequest, ChangeShareAccountResponse, Contract,
} from '../shared/contracts';
import {
  ERROR_CODES, googleClientResponseSchema, putGoogleClientResponseSchema,
  listGoogleAccountsResponseSchema, connectGoogleAccountResponseSchema,
  checkGoogleAccountResponseSchema, updateGoogleAccountResponseSchema,
  deleteGoogleAccountResponseSchema, changeShareAccountResponseSchema,
} from '../shared/contracts';

/** Safe, structured errors: never retain a response body, capability or fetch error. */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode, readonly status: number, readonly retryable: boolean,
    readonly retryAfterMs = 0,
  ) { super(code); this.name = 'ApiError'; }
}

// Runtime Admin auth is password-only (server/auth.ts), unlike the legacy member DTO.
export interface AdminSession { role: 'admin'; csrfToken: string }
export interface AdminLogin { password: string }

export interface UploadApi {
  create(input: CreateUploadRequest, key: string): Promise<CreateUploadResponse>;
  get(id: string, signal?: AbortSignal): Promise<GetUploadResponse>;
  session(id: string, signal?: AbortSignal): Promise<ReissueSessionResponse>;
  complete(id: string, signal?: AbortSignal): Promise<CompleteUploadResponse>;
  cancel(id: string): Promise<CancelUploadResponse>;
}
const segment = (value: string): string => {
  if (!value || value === '.' || value === '..') throw new ApiError('INVALID_REQUEST', 400, false);
  return encodeURIComponent(value);
};

const queryPath = (path: string, fields: Record<string, string | number | undefined>): string => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return query.size ? `${path}?${query}` : path;
};

/** Preserve rate-limit deadlines, including HTTP dates; never retry before either hint. */
const retryAfterMs = (header: string | null, bodyDelay: unknown): number => {
  let headerDelay = 0;
  if (header !== null) {
    const value = header.trim();
    if (/^\d+$/.test(value)) headerDelay = Number(value) * 1000;
    else if (/^[A-Za-z]{3},? /.test(value)) headerDelay = Date.parse(value) - Date.now();
  }
  const safeDelay = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  return Math.max(safeDelay(headerDelay), safeDelay(bodyDelay));
};

/** Same-origin JSON only. CSRF stays in this instance's memory; no media is accepted. */
export class ApiClient {
  private csrfToken: string | undefined;
  private shareCsrfToken: string | undefined;
  constructor(
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
    private readonly navigate: (url: string) => void = (url) => window.location.assign(url),
  ) {}

  clearCredentials(): void { this.csrfToken = undefined; this.shareCsrfToken = undefined; }

  private async request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, key?: string, schema?: Contract<T>): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const shareAuth = path.startsWith('/api/shares/') || path.startsWith('/api/uploads/');
    const csrf = shareAuth ? this.shareCsrfToken : this.csrfToken;
    if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = csrf;
    if (key) headers['Idempotency-Key'] = key;
    let response: Response;
    try {
      response = await this.fetcher(path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal,
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      });
    } catch {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      throw new ApiError('DRIVE_UNAVAILABLE', 0, true);
    }
    if (!response.ok) {
      if (response.status === 401) {
        if (shareAuth) this.shareCsrfToken = undefined;
        else this.csrfToken = undefined;
      }
      const payload = await response.json().catch(() => null);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const error = payload?.error;
      const code: ErrorCode = ERROR_CODES.includes(error?.code) ? error.code : 'INVALID_REQUEST';
      throw new ApiError(code, response.status, error?.retryable === true,
        retryAfterMs(response.headers.get('Retry-After'), error?.retryAfterMs));
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (response.status === 204 && !schema) return undefined as T;
    try {
      const payload: unknown = await response.json();
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return schema ? schema.parse(payload) : payload as T;
    }
    catch {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      throw new ApiError('INVALID_REQUEST', response.status, false);
    }
  }

  async login(input: AdminLogin): Promise<AdminSession> {
    const result = await this.request<AdminSession>('/api/auth/login', 'POST', { password: input.password });
    this.csrfToken = result.csrfToken;
    return result;
  }
  async authSession(signal?: AbortSignal): Promise<AdminSession> {
    const result = await this.request<AdminSession>('/api/auth/session', 'GET', undefined, signal);
    this.csrfToken = result.csrfToken;
    return result;
  }
  async logout(): Promise<void> {
    try { await this.request('/api/auth/logout', 'POST', {}); }
    finally { this.csrfToken = undefined; }
  }
  getGoogleClient(signal?: AbortSignal): Promise<GoogleClientResponse> {
    return this.request('/api/admin/google/client', 'GET', undefined, signal, undefined, googleClientResponseSchema);
  }
  putGoogleClient(input: PutGoogleClientRequest, signal?: AbortSignal): Promise<PutGoogleClientResponse> {
    // Never cache/replay this request: it contains the client secret and reauthentication password.
    const body = input.json !== undefined
      ? { json: input.json, currentPassword: input.currentPassword }
      : { clientId: input.clientId, clientSecret: input.clientSecret, currentPassword: input.currentPassword };
    return this.request('/api/admin/google/client', 'PUT', body, signal, undefined, putGoogleClientResponseSchema);
  }
  listGoogleAccounts(signal?: AbortSignal): Promise<ListGoogleAccountsResponse> {
    return this.request('/api/admin/google/accounts', 'GET', undefined, signal, undefined, listGoogleAccountsResponseSchema);
  }
  async connectGoogleAccount(signal?: AbortSignal): Promise<void> {
    const { authUrl } = await this.request('/api/admin/google/connect', 'POST', {}, signal, undefined, connectGoogleAccountResponseSchema);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    // OAuth nonce uses SameSite=Lax: a top-level navigation, never a fetch or popup flow.
    this.navigate(authUrl);
  }
  checkGoogleAccount(id: string, signal?: AbortSignal): Promise<CheckGoogleAccountResponse> {
    return this.request(`/api/admin/google/accounts/${segment(id)}/check`, 'POST', {}, signal, undefined, checkGoogleAccountResponseSchema);
  }
  updateGoogleAccount(id: string, input: UpdateGoogleAccountRequest, signal?: AbortSignal): Promise<UpdateGoogleAccountResponse> {
    const { disabled, isDefault } = input;
    return this.request(`/api/admin/google/accounts/${segment(id)}`, 'PATCH', { disabled, isDefault }, signal, undefined, updateGoogleAccountResponseSchema);
  }
  setDefaultGoogleAccount(id: string, signal?: AbortSignal): Promise<UpdateGoogleAccountResponse> {
    return this.updateGoogleAccount(id, { isDefault: true }, signal);
  }
  setGoogleAccountDisabled(id: string, disabled: boolean, signal?: AbortSignal): Promise<UpdateGoogleAccountResponse> {
    return this.updateGoogleAccount(id, { disabled }, signal);
  }
  deleteGoogleAccount(id: string, signal?: AbortSignal): Promise<DeleteGoogleAccountResponse> {
    return this.request(`/api/admin/google/accounts/${segment(id)}`, 'DELETE', {}, signal, undefined, deleteGoogleAccountResponseSchema);
  }
  changeShareAccount(id: string, input: ChangeShareAccountRequest, signal?: AbortSignal): Promise<ChangeShareAccountResponse> {
    const { accountId, expectedAccountId } = input;
    return this.request(`/api/admin/shares/${segment(id)}/account`, 'POST', { accountId, expectedAccountId }, signal, undefined, changeShareAccountResponseSchema);
  }
  listShares(signal?: AbortSignal): Promise<ListSharesResponse> { return this.request('/api/admin/shares', 'GET', undefined, signal); }
  createShare(input: CreateShareRequest, key?: string): Promise<CreateShareResponse> { return this.request('/api/admin/shares', 'POST', input, undefined, key); }
  updateShare(id: string, input: UpdateShareRequest): Promise<UpdateShareResponse> { return this.request(`/api/admin/shares/${segment(id)}`, 'PATCH', input); }
  deleteShare(id: string): Promise<void> { return this.request(`/api/admin/shares/${segment(id)}`, 'DELETE', {}); }
  listShareUploads(id: string, signal?: AbortSignal): Promise<ListUploadsResponse> { return this.request(`/api/admin/shares/${segment(id)}/uploads`, 'GET', undefined, signal); }
  getAnalytics(query: AnalyticsQuery = {}, signal?: AbortSignal): Promise<AnalyticsResponse> {
    const { shareId, from, to } = query;
    return this.request(queryPath('/api/admin/analytics', { shareId, from, to }), 'GET', undefined, signal);
  }
  listUploaders(query: Partial<UploadersQuery> = {}, signal?: AbortSignal): Promise<UploadersResponse> {
    const { shareId, from, to, limit, cursor } = query;
    return this.request(queryPath('/api/admin/uploaders', { shareId, from, to, limit, cursor }), 'GET', undefined, signal);
  }
  listAdminUploads(query: Partial<AdminUploadsQuery> = {}, signal?: AbortSignal): Promise<AdminUploadsResponse> {
    const { shareId, state, limit, cursor } = query;
    return this.request(queryPath('/api/admin/uploads', { shareId, state, limit, cursor }), 'GET', undefined, signal);
  }
  getDriveStatus(query: DriveStatusQuery = {}, signal?: AbortSignal): Promise<DriveStatusResponse> {
    return this.request(queryPath('/api/admin/drive-status', { shareId: query.shareId }), 'GET', undefined, signal);
  }
  reportUploadProgress(id: string, input: UploadProgressRequest, signal?: AbortSignal): Promise<UploadProgressResponse> {
    const { sequence, observedBytes, phase } = input;
    return this.request(`/api/uploads/${segment(id)}/progress`, 'POST', { sequence, observedBytes, phase }, signal);
  }
  getShare(slug: string, signal?: AbortSignal): Promise<GetShareResponse> { return this.request(`/api/shares/${segment(slug)}`, 'GET', undefined, signal); }
  async unlockShare(slug: string, passcode: string): Promise<UnlockShareResponse> {
    const result = await this.request<UnlockShareResponse>(`/api/shares/${segment(slug)}/unlock`, 'POST', passcode === '' ? {} : { passcode });
    this.shareCsrfToken = result.csrfToken;
    return result;
  }
  createMemberUpload(slug: string, input: MemberUploadRequest, key: string): Promise<CreateUploadResponse> {
    return this.request(`/api/shares/${segment(slug)}/uploads`, 'POST', input, undefined, key);
  }
  getUpload(id: string, signal?: AbortSignal): Promise<GetUploadResponse> { return this.request(`/api/uploads/${segment(id)}`, 'GET', undefined, signal); }
  reissueSession(id: string, signal?: AbortSignal): Promise<ReissueSessionResponse> { return this.request(`/api/uploads/${segment(id)}/session`, 'POST', {}, signal); }
  completeUpload(id: string, signal?: AbortSignal): Promise<CompleteUploadResponse> { return this.request(`/api/uploads/${segment(id)}/complete`, 'POST', {}, signal); }
  cancelUpload(id: string): Promise<CancelUploadResponse> { return this.request(`/api/uploads/${segment(id)}`, 'DELETE', {}); }

  /** Bind a queue to a single share, never to a client-selected Drive folder. */
  forShare(slug: string, uploaderName: string): UploadApi {
    return {
      create: (input, key) => this.createMemberUpload(slug, { ...input, uploaderName }, key),
      get: (id, signal) => this.getUpload(id, signal),
      session: (id, signal) => this.reissueSession(id, signal),
      complete: (id, signal) => this.completeUpload(id, signal),
      cancel: (id) => this.cancelUpload(id),
    };
  }
}

import type {
  CreateShareRequest, UpdateShareRequest,
  CreateShareResponse, UpdateShareResponse, ListSharesResponse, ListUploadsResponse,
  GetShareResponse, UnlockShareResponse, MemberUploadRequest, CreateUploadRequest,
  CreateUploadResponse, GetUploadResponse, ReissueSessionResponse,
  CompleteUploadResponse, CancelUploadResponse, ErrorCode,
} from '../shared/contracts';
import { ERROR_CODES } from '../shared/contracts';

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

/** Same-origin JSON only. CSRF stays in this instance's memory; no media is accepted. */
export class ApiClient {
  private csrfToken: string | undefined;
  private shareCsrfToken: string | undefined;
  constructor(private readonly fetcher: typeof fetch = (...args) => fetch(...args)) {}

  clearCredentials(): void { this.csrfToken = undefined; this.shareCsrfToken = undefined; }

  private async request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, key?: string): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const csrf = path.startsWith('/api/shares/') || path.startsWith('/api/uploads/') ? this.shareCsrfToken : this.csrfToken;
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
      const payload = await response.json().catch(() => null);
      const error = payload?.error;
      const code: ErrorCode = ERROR_CODES.includes(error?.code) ? error.code : 'INVALID_REQUEST';
      if (response.status === 401) this.clearCredentials();
      const retryAfter = Number(response.headers.get('Retry-After')) * 1000;
      throw new ApiError(code, response.status, error?.retryable === true,
        Math.min(60_000, Math.max(0, Number.isFinite(error?.retryAfterMs) ? error.retryAfterMs : Number.isFinite(retryAfter) ? retryAfter : 0)));
    }
    if (response.status === 204) return undefined as T;
    try { return await response.json() as T; }
    catch { throw new ApiError('INVALID_REQUEST', response.status, false); }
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
    finally { this.clearCredentials(); }
  }
  listShares(signal?: AbortSignal): Promise<ListSharesResponse> { return this.request('/api/admin/shares', 'GET', undefined, signal); }
  createShare(input: CreateShareRequest): Promise<CreateShareResponse> { return this.request('/api/admin/shares', 'POST', input); }
  updateShare(id: string, input: UpdateShareRequest): Promise<UpdateShareResponse> { return this.request(`/api/admin/shares/${segment(id)}`, 'PATCH', input); }
  deleteShare(id: string): Promise<void> { return this.request(`/api/admin/shares/${segment(id)}`, 'DELETE', {}); }
  listShareUploads(id: string, signal?: AbortSignal): Promise<ListUploadsResponse> { return this.request(`/api/admin/shares/${segment(id)}/uploads`, 'GET', undefined, signal); }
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

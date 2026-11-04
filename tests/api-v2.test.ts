import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from '../web/api';

const sample = { sequence: 3, observedBytes: 1024, phase: 'uploading' as const };
const shareId = 'c0a80101-1234-4123-8123-123456789abc';
const from = '2026-11-01T00:00:00.000Z';
const to = '2026-11-04T00:00:00.000Z';
const requestCases = [
  { name: 'analytics', path: '/api/admin/analytics', call: (api: ApiClient, signal: AbortSignal) => api.getAnalytics({}, signal) },
  { name: 'uploaders', path: '/api/admin/uploaders', call: (api: ApiClient, signal: AbortSignal) => api.listUploaders({}, signal) },
  { name: 'uploads', path: '/api/admin/uploads', call: (api: ApiClient, signal: AbortSignal) => api.listAdminUploads({}, signal) },
  { name: 'Drive status', path: '/api/admin/drive-status', call: (api: ApiClient, signal: AbortSignal) => api.getDriveStatus({}, signal) },
  { name: 'progress', path: '/api/uploads/upload-id/progress', call: (api: ApiClient, signal: AbortSignal) => api.reportUploadProgress('upload-id', sample, signal) },
];
const errorResponse = (status = 429, delay?: unknown, header?: string): Response => Response.json({
  error: { code: 'RATE_LIMITED', retryable: true, retryAfterMs: delay },
}, { status, headers: header === undefined ? undefined : { 'Retry-After': header } });

function setup() {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}));
  return { fetcher, api: new ApiClient(fetcher) };
}
async function authenticate(api: ApiClient, fetcher: ReturnType<typeof setup>['fetcher']) {
  fetcher.mockResolvedValueOnce(Response.json({ role: 'admin', csrfToken: 'admin-csrf' }));
  await api.login({ password: 'password' });
  fetcher.mockResolvedValueOnce(Response.json({ csrfToken: 'share-csrf' }));
  await api.unlockShare('share-slug', '1234');
  fetcher.mockClear();
}
function csrf(init: RequestInit | undefined): string | null {
  return new Headers(init?.headers).get('X-CSRF-Token');
}

afterEach(() => vi.useRealTimers());

describe('v2 client requests', () => {
  it.each(requestCases)('$name uses abortable, same-origin, no-store JSON requests', async ({ call, path, name }) => {
    const { api, fetcher } = setup();
    const signal = new AbortController().signal;
    const response = { accepted: true, receivedAt: from };
    fetcher.mockResolvedValueOnce(Response.json(response));
    await expect(call(api, signal)).resolves.toEqual(response);
    expect(fetcher).toHaveBeenCalledWith(path, expect.objectContaining({
      method: name === 'progress' ? 'POST' : 'GET', signal, cache: 'no-store',
      credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    }));
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('Accept')).toBe('application/json');
  });

  it('encodes only allowed filters and opaque pagination cursors without altering them', async () => {
    const { api, fetcher } = setup();
    const cursor = 'opaque+cursor/=&? #雪';
    const signal = new AbortController().signal;
    const query = { shareId, from, to, limit: 50, cursor, csrfToken: 'not-a-query-field' };
    await api.getAnalytics(query, signal);
    await api.listUploaders(query, signal);
    await api.listAdminUploads({ ...query, state: 'terminal' }, signal);
    await api.getDriveStatus(query, signal);
    const queries = fetcher.mock.calls.map(([path]) => Object.fromEntries(new URL(String(path), 'https://app.test').searchParams));
    expect(queries).toEqual([
      { shareId, from, to },
      { shareId, from, to, limit: '50', cursor },
      { shareId, state: 'terminal', limit: '50', cursor },
      { shareId },
    ]);
    for (const [, init] of fetcher.mock.calls) {
      expect(init?.signal).toBe(signal);
      expect(init?.cache).toBe('no-store');
    }
  });

  it('omits unspecified filters and returns nextCursor unchanged', async () => {
    const { api, fetcher } = setup();
    const page = { generatedAt: from, uploaders: [], nextCursor: 'opaque-cursor' };
    fetcher.mockResolvedValueOnce(Response.json(page));
    await expect(api.listUploaders()).resolves.toEqual(page);
    await api.listUploaders({ cursor: page.nextCursor, limit: 1 });
    await api.listAdminUploads({ state: 'all', limit: 100 });
    await api.getAnalytics();
    await api.getDriveStatus();
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/admin/uploaders', '/api/admin/uploaders?limit=1&cursor=opaque-cursor',
      '/api/admin/uploads?state=all&limit=100', '/api/admin/analytics', '/api/admin/drive-status',
    ]);
  });

  it('sends metadata only and encodes upload IDs as a single path segment', async () => {
    const { api, fetcher } = setup();
    await api.reportUploadProgress('id/with?fragment#', { ...sample, uploadUrl: 'https://secret.test' } as typeof sample);
    expect(fetcher.mock.calls[0][0]).toBe('/api/uploads/id%2Fwith%3Ffragment%23/progress');
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).toEqual(sample);
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('Content-Type')).toBe('application/json');
    for (const id of ['', '.', '..']) expect(() => api.reportUploadProgress(id, sample)).toThrow(ApiError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(requestCases)('$name propagates an in-flight fetch abort', async ({ call }) => {
    const { api, fetcher } = setup();
    const controller = new AbortController();
    fetcher.mockImplementationOnce((_path, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('private fetch details')), { once: true });
    }));
    const pending = call(api, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each([200, 429])('preserves abort during response body reading (status %i)', async (status) => {
    const { api, fetcher } = setup();
    const controller = new AbortController();
    const response = Response.json({}, { status });
    vi.spyOn(response, 'json').mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });
    fetcher.mockResolvedValueOnce(response);
    await expect(api.getAnalytics({}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('sanitizes network and malformed JSON failures', async () => {
    const { api, fetcher } = setup();
    fetcher.mockRejectedValueOnce(new Error('secret capability'));
    await expect(api.getAnalytics()).rejects.toMatchObject({ message: 'DRIVE_UNAVAILABLE', status: 0, retryable: true });
    fetcher.mockResolvedValueOnce(new Response('private upstream text'));
    await expect(api.getDriveStatus()).rejects.toMatchObject({ message: 'INVALID_REQUEST', status: 200, retryable: false });
  });
});

describe('admin/share credential isolation', () => {
  it('uses the correct CSRF token for each mutation, never query strings or GET headers', async () => {
    const { api, fetcher } = setup();
    await authenticate(api, fetcher);
    await api.reportUploadProgress('upload-id', sample);
    await api.updateShare(shareId, { active: false });
    await api.listAdminUploads();
    await api.getShare('share-slug');
    expect(fetcher.mock.calls.map(([, init]) => csrf(init))).toEqual(['share-csrf', 'admin-csrf', null, null]);
    expect(fetcher.mock.calls.map(([path]) => path).join(' ')).not.toContain('csrf');
  });

  it.each(['admin', 'share'] as const)('a %s 401 clears only that credential', async (scope) => {
    const { api, fetcher } = setup();
    await authenticate(api, fetcher);
    fetcher.mockResolvedValueOnce(errorResponse(401));
    await expect(scope === 'admin' ? api.getAnalytics() : api.reportUploadProgress('upload-id', sample)).rejects.toMatchObject({ status: 401 });
    fetcher.mockClear();
    await api.reportUploadProgress('upload-id', sample);
    await api.updateShare(shareId, { active: false });
    expect(fetcher.mock.calls.map(([, init]) => csrf(init))).toEqual(scope === 'admin' ? ['share-csrf', null] : [null, 'admin-csrf']);
  });

  it('admin logout preserves share credentials; explicit clearing removes both', async () => {
    const { api, fetcher } = setup();
    await authenticate(api, fetcher);
    fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await api.logout();
    await api.reportUploadProgress('upload-id', sample);
    await api.updateShare(shareId, { active: false });
    api.clearCredentials();
    await api.reportUploadProgress('upload-id', sample);
    expect(fetcher.mock.calls.map(([, init]) => csrf(init))).toEqual(['admin-csrf', 'share-csrf', null, null]);
  });

  it('does not share tokens between client instances', async () => {
    const { api, fetcher } = setup();
    await authenticate(api, fetcher);
    const other = new ApiClient(fetcher);
    await other.reportUploadProgress('upload-id', sample);
    await other.updateShare(shareId, { active: false });
    expect(fetcher.mock.calls.map(([, init]) => csrf(init))).toEqual([null, null]);
  });
});

describe('Retry-After deadlines', () => {
  it.each([
    { header: '2400', body: undefined, expected: 2_400_000 },
    { header: undefined, body: 3_600_000, expected: 3_600_000 },
    { header: '3600', body: 60_000, expected: 3_600_000 },
    { header: '2', body: 120_000, expected: 120_000 },
    { header: '120', body: -1, expected: 120_000 },
    { header: '120', body: '1000', expected: 120_000 },
    { header: 'Wed, 04 Nov 2026 01:00:00 GMT', body: undefined, expected: 3_600_000 },
    { header: 'Wed, 04 Nov 2026 00:00:00 GMT', body: undefined, expected: 0 },
    { header: 'Tue, 03 Nov 2026 23:00:00 GMT', body: undefined, expected: 0 },
    { header: '-1', body: undefined, expected: 0 },
    { header: '1.5', body: undefined, expected: 0 },
    { header: 'Infinity', body: undefined, expected: 0 },
    { header: 'invalid', body: undefined, expected: 0 },
    { header: undefined, body: undefined, expected: 0 },
  ])('preserves valid hints and safely ignores invalid ones: $header / $body', async ({ header, body, expected }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T00:00:00Z'));
    const { api, fetcher } = setup();
    fetcher.mockResolvedValueOnce(errorResponse(429, body, header));
    await expect(api.reportUploadProgress('upload-id', sample)).rejects.toMatchObject({
      name: 'ApiError', status: 429, retryable: true, retryAfterMs: expected,
    });
  });

  it('honors a long Retry-After header even when the error body is not JSON', async () => {
    const { api, fetcher } = setup();
    fetcher.mockResolvedValueOnce(new Response('private upstream details', { status: 503, headers: { 'Retry-After': '3600' } }));
    await expect(api.getAnalytics()).rejects.toMatchObject({ message: 'INVALID_REQUEST', retryAfterMs: 3_600_000 });
  });
});

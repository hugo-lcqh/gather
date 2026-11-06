import { describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from '../web/api';
import type { GoogleAccountDto, PutGoogleClientRequest } from '../shared/contracts';

const accountId = '7bde3319-366f-4e9c-883b-f4b5733d7fad';
const account: GoogleAccountDto = {
  id: accountId, email: 'owner@example.com', displayName: 'Owner', status: 'active',
  isDefault: false, rootFolderId: 'root-1', shareCount: 0,
  quota: { limit: '16106127360', usage: '123' },
};
const client = {
  configured: true, source: 'db', clientIdHint: '123…',
  redirectUri: 'https://gather.example/api/admin/google/callback',
};
const share = {
  id: accountId, slug: 'event', title: 'Event', maxFileBytes: 100,
  expiresAt: null, createdAt: '2026-11-06T00:00:00.000Z', active: true,
  requiresPasscode: false, folderId: 'folder-2', accountId, accountEmail: account.email,
};
const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=opaque&code_challenge=challenge';
const secrets = { clientId: 'web-client', clientSecret: 'private-secret', currentPassword: 'private-password' };
const protection = {
  credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
};

async function authenticated(fetcher: ReturnType<typeof vi.fn<typeof fetch>>, navigate = vi.fn()) {
  fetcher.mockResolvedValueOnce(Response.json({ role: 'admin', csrfToken: 'admin-csrf' }));
  const api = new ApiClient(fetcher, navigate);
  await api.authSession();
  fetcher.mockClear();
  return api;
}

describe('Google accounts client', () => {
  it('reads typed client configuration and accounts with abort and same-origin protections', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(client))
      .mockResolvedValueOnce(Response.json({ accounts: [account] }));
    const api = new ApiClient(fetcher);
    const { signal } = new AbortController();
    expect(await api.getGoogleClient(signal)).toEqual(client);
    expect(await api.listGoogleAccounts(signal)).toEqual({ accounts: [account] });
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/admin/google/client', '/api/admin/google/accounts']);
    for (const [, options] of fetcher.mock.calls) {
      expect(options).toMatchObject({ ...protection, method: 'GET', signal });
      expect(options?.headers).not.toHaveProperty('X-CSRF-Token');
    }
  });

  it.each<PutGoogleClientRequest>([
    secrets,
    { json: '{"web":{"client_id":"web-client","client_secret":"private-secret"}}', currentPassword: secrets.currentPassword },
  ])('PUTs client input with admin CSRF and never retains credentials', async (input) => {
    const fetcher = vi.fn<typeof fetch>();
    const api = await authenticated(fetcher);
    const { signal } = new AbortController();
    fetcher.mockResolvedValueOnce(Response.json({ ...client, warnings: ['REDIRECT_URI_MISSING'] }));
    expect(await api.putGoogleClient(input, signal)).toEqual({ ...client, warnings: ['REDIRECT_URI_MISSING'] });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/admin/google/client', expect.objectContaining({
      ...protection, method: 'PUT', signal, body: JSON.stringify(input),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': 'admin-csrf' },
    }));
    expect(JSON.stringify(api)).not.toMatch(/private-secret|private-password|web-client/);
  });

  it('checks, sets default, disables, enables and deletes accounts using typed responses', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = await authenticated(fetcher);
    const { signal } = new AbortController();
    fetcher.mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ ...account, isDefault: true }))
      .mockResolvedValueOnce(Response.json({ ...account, status: 'disabled' }))
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ revoked: false }));
    expect(await api.checkGoogleAccount(accountId, signal)).toEqual(account);
    expect(await api.setDefaultGoogleAccount(accountId, signal)).toMatchObject({ isDefault: true });
    expect(await api.setGoogleAccountDisabled(accountId, true, signal)).toMatchObject({ status: 'disabled' });
    expect(await api.setGoogleAccountDisabled(accountId, false, signal)).toEqual(account);
    expect(await api.deleteGoogleAccount(accountId, signal)).toEqual({ revoked: false });
    expect(fetcher.mock.calls.map(([path, options]) => [path, options?.method, options?.body])).toEqual([
      [`/api/admin/google/accounts/${accountId}/check`, 'POST', '{}'],
      [`/api/admin/google/accounts/${accountId}`, 'PATCH', '{"isDefault":true}'],
      [`/api/admin/google/accounts/${accountId}`, 'PATCH', '{"disabled":true}'],
      [`/api/admin/google/accounts/${accountId}`, 'PATCH', '{"disabled":false}'],
      [`/api/admin/google/accounts/${accountId}`, 'DELETE', '{}'],
    ]);
    for (const [, options] of fetcher.mock.calls) {
      expect(options).toMatchObject({ ...protection, signal, headers: expect.objectContaining({ 'X-CSRF-Token': 'admin-csrf' }) });
      expect(options?.headers).not.toHaveProperty('Idempotency-Key');
    }
  });

  it('starts OAuth with CSRF then navigates at the top level, without fetching Google', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const navigate = vi.fn();
    const api = await authenticated(fetcher, navigate);
    const { signal } = new AbortController();
    fetcher.mockResolvedValueOnce(Response.json({ authUrl }));
    expect(await api.connectGoogleAccount(signal)).toBeUndefined();
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/admin/google/connect', expect.objectContaining({
      ...protection, method: 'POST', body: '{}', signal,
      headers: expect.objectContaining({ 'X-CSRF-Token': 'admin-csrf' }),
    }));
    expect(navigate).toHaveBeenCalledExactlyOnceWith(authUrl);
    expect(JSON.stringify(api)).not.toContain('opaque');
  });

  it('uses location.assign as the default OAuth navigation', async () => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { assign } });
    try {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ authUrl }));
      await new ApiClient(fetcher).connectGoogleAccount();
      expect(assign).toHaveBeenCalledExactlyOnceWith(authUrl);
      expect(fetcher).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['https://attacker.example/auth', 'javascript:alert(1)', 'https://accounts.google.com/other'])('rejects an unsafe OAuth URL: %s', async (unsafeUrl) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ authUrl: unsafeUrl }));
    const navigate = vi.fn();
    await expect(new ApiClient(fetcher, navigate).connectGoogleAccount()).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 200 });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('switches a share with expectedAccountId CAS, not a requestId or implicit retry', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = await authenticated(fetcher);
    const { signal } = new AbortController();
    fetcher.mockResolvedValueOnce(Response.json(share));
    expect(await api.changeShareAccount('share/one', { accountId, expectedAccountId: 'env' }, signal)).toEqual(share);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('/api/admin/shares/share%2Fone/account', expect.objectContaining({
      ...protection, method: 'POST', signal, body: JSON.stringify({ accountId, expectedAccountId: 'env' }),
      headers: expect.objectContaining({ 'X-CSRF-Token': 'admin-csrf' }),
    }));
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'SHARE_ACCOUNT_CHANGED', retryable: false } }, { status: 409 }));
    await expect(api.changeShareAccount(share.id, { accountId: 'env', expectedAccountId: accountId })).rejects.toMatchObject({ code: 'SHARE_ACCOUNT_CHANGED', status: 409 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['OAUTH_CLIENT_FROM_ENV', 'OAUTH_CLIENT_NOT_WEB', 'ACCOUNT_IN_USE', 'ACCOUNT_LIMIT_REACHED'] as const)('preserves allowlisted %s without upstream details', async (code) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      error: { code, retryable: false, message: 'private-secret', currentPassword: 'private-password' },
    }, { status: 409 }));
    const api = new ApiClient(fetcher);
    const error: unknown = await api.putGoogleClient(secrets).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code, status: 409, retryable: false });
    expect(String(error) + JSON.stringify(error) + JSON.stringify(api)).not.toMatch(/private-secret|private-password/);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('sanitizes unknown response codes and fetch failures without retries or retained secrets', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'private-secret', retryable: false } }, { status: 400 }))
      .mockRejectedValueOnce(new Error('private-password'));
    const api = new ApiClient(fetcher);
    await expect(api.putGoogleClient(secrets)).rejects.toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
    const error: unknown = await api.putGoogleClient(secrets).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: 'DRIVE_UNAVAILABLE', status: 0, retryable: true });
    expect(String(error) + JSON.stringify(error) + JSON.stringify(api)).not.toMatch(/private-secret|private-password/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('clears expired admin CSRF after PUT returns 401', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = await authenticated(fetcher);
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: 'UNAUTHORIZED' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ revoked: true }));
    await expect(api.putGoogleClient(secrets)).rejects.toBeInstanceOf(ApiError);
    await api.deleteGoogleAccount(accountId);
    expect(fetcher.mock.calls[1][1]?.headers).not.toHaveProperty('X-CSRF-Token');
  });

  it('honors aborts on PUT and prevents OAuth navigation when aborted after fetch', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      controller.abort('private-secret');
      throw new Error('private-password');
    });
    await expect(new ApiClient(fetcher).putGoogleClient(secrets, controller.signal)).rejects.toMatchObject({ name: 'AbortError', message: 'Aborted' });
    expect(fetcher.mock.calls[0][1]?.signal).toBe(controller.signal);
    const oauthController = new AbortController();
    const navigate = vi.fn();
    fetcher.mockImplementationOnce(async () => {
      oauthController.abort();
      return Response.json({ authUrl });
    });
    await expect(new ApiClient(fetcher, navigate).connectGoogleAccount(oauthController.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not return secret-bearing or malformed success DTOs', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...client, warnings: [], clientSecret: 'private-secret' }))
      .mockResolvedValueOnce(Response.json({ accounts: [{ ...account, refreshToken: 'private-secret' }] }))
      .mockResolvedValueOnce(new Response('not-json-private-secret'));
    const api = new ApiClient(fetcher);
    for (const call of [() => api.putGoogleClient(secrets), () => api.listGoogleAccounts(), () => api.getGoogleClient()]) {
      const error: unknown = await call().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ code: 'INVALID_REQUEST', status: 200 });
      expect(String(error) + JSON.stringify(error)).not.toContain('private-secret');
    }
  });

  it('rejects traversal-like empty and dot segments before sending a request', () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = new ApiClient(fetcher);
    for (const id of ['', '.', '..']) {
      expect(() => api.checkGoogleAccount(id)).toThrow(ApiError);
      expect(() => api.changeShareAccount(id, { accountId, expectedAccountId: 'env' })).toThrow(ApiError);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});

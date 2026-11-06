import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { GoogleDriveAdapter, googleCredentialsFromEnv, validateUploadUrl } from '../server/google.js';
import type { GoogleCredentials, UploadMetadata } from '../server/google.js';

const credentials: GoogleCredentials = { type: 'oauth', clientId: 'client', clientSecret: 'secret', refreshToken: 'refresh' };
const metadata: UploadMetadata = {
  folderId: 'folder', fileId: 'allocated', name: 'Ảnh.png', mimeType: 'image/png', sizeBytes: 12,
  uploadId: 'logical', instanceId: 'instance',
};
const location = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=capability';
const about = { user: { permissionId: 'owner' }, storageQuota: { limit: '1000', usage: '5' } };
const folder = {
  id: 'folder', mimeType: 'application/vnd.google-apps.folder', trashed: false,
  owners: [{ permissionId: 'owner' }], capabilities: { canAddChildren: true },
};
const file = {
  id: 'allocated', name: metadata.name, mimeType: metadata.mimeType, size: '12', parents: ['folder'],
  owners: [{ permissionId: 'owner' }], trashed: false,
  appProperties: { uploaderUploadId: 'logical', uploaderInstanceId: 'instance' },
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function setup(overrides: { folder?: unknown; file?: unknown; location?: string; token?: Response } = {}, auth = credentials, appOrigin = 'https://app.example.com') {
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com')) return overrides.token ?? json({ access_token: 'access', expires_in: 3600 });
    if (url.includes('/about?')) return json(about);
    if (url.includes('/files/folder?')) return json(overrides.folder ?? folder);
    if (url.includes('/files/allocated?')) return json(overrides.file ?? file);
    if (url.includes('/generateIds?')) return json({ ids: ['allocated'] });
    if (url.includes('/upload/')) return new Response(null, { status: 200, headers: { Location: overrides.location ?? location } });
    throw new Error('Unexpected URL');
  });
  return { fetcher, adapter: new GoogleDriveAdapter(auth, { fetch: fetcher, appOrigin }) };
}

describe('Google Drive adapter', () => {
  it.each([
    'http://127.0.0.1:5173', 'http://127.0.0.1:3000', 'http://localhost:5173', 'http://[::1]:5173',
    'https://app.example.com', 'https://app.example.com:8443',
  ])('accepts exact runtime origin %s and forwards it unchanged to Google', async (appOrigin) => {
    const { adapter, fetcher } = setup({}, credentials, appOrigin);
    await adapter.createResumableUploadSession(metadata);
    const initiation = fetcher.mock.calls.find(([url]) => String(url).includes('/upload/'))!;
    expect(new Headers(initiation[1]?.headers).get('Origin')).toBe(appOrigin);
  });

  it.each([
    'http://app.example.com', 'http://localhost.evil.test:5173', 'http://127.0.0.2:5173',
    'https://app.example.com/path', 'https://app.example.com/', 'http://127.0.0.1:5173/',
    'https://user:password@app.example.com', 'http://user@localhost:5173',
    'https://app.example.com?query=1', 'https://app.example.com#fragment',
    'https://APP.example.com', 'https://app.example.com:443', 'ftp://app.example.com', 'not an origin',
  ])('rejects invalid app origin %s before any upstream call', (appOrigin) => {
    const fetcher = vi.fn<typeof fetch>();
    expect(() => new GoogleDriveAdapter(credentials, { fetch: fetcher, appOrigin })).toThrow('INVALID_UPLOAD_URL');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('single-flights OAuth refresh, allocates an ID and initiates direct browser capability with admin parent', async () => {
    const { adapter, fetcher } = setup();
    await Promise.all([adapter.checkFolderAccess('folder'), adapter.checkFolderAccess('folder')]);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('oauth2.'))).toHaveLength(1);
    const tokenBody = fetcher.mock.calls[0][1]?.body as URLSearchParams;
    expect(tokenBody.get('grant_type')).toBe('refresh_token');
    expect(tokenBody.get('refresh_token')).toBe('refresh');
    expect(await adapter.generateFileId()).toBe('allocated');
    expect(await adapter.createResumableUploadSession(metadata)).toEqual({ fileId: 'allocated', uploadUrl: location });
    const initiation = fetcher.mock.calls.find(([url]) => String(url).includes('/upload/'))!;
    const headers = new Headers(initiation[1]?.headers);
    expect(headers.get('Authorization')).toBe('Bearer access');
    expect(headers.get('Origin')).toBe('https://app.example.com');
    expect(headers.get('X-Upload-Content-Length')).toBe('12');
    expect(headers.get('X-Upload-Content-Type')).toBe('image/png');
    expect(JSON.parse(String(initiation[1]?.body))).toEqual({
      id: 'allocated', name: metadata.name, mimeType: 'image/png', parents: ['folder'], appProperties: file.appProperties,
    });
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
  });

  it.each([
    { ...folder, trashed: true }, { ...folder, mimeType: 'image/png' },
    { ...folder, capabilities: { canAddChildren: false } },
    { ...folder, owners: [{ permissionId: 'someone_else' }] }, { ...folder, driveId: 'shared_drive' },
  ])('fails closed for an unsuitable or non-owned folder', async (badFolder) => {
    const { adapter, fetcher } = setup({ folder: badFolder });
    await expect(adapter.createResumableUploadSession(metadata)).rejects.toMatchObject({ code: 'INVALID_FOLDER' });
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('/upload/'))).toBe(false);
  });

  it('verifies server-stored identity, parent, owner and integrity metadata', async () => {
    const { adapter } = setup();
    expect(await adapter.verifyFile(metadata)).toEqual(file);
  });

  it.each([
    { ...file, size: '13' }, { ...file, name: 'other.png' }, { ...file, mimeType: 'image/jpeg' },
    { ...file, parents: ['other'] }, { ...file, parents: ['folder', 'other'] },
    { ...file, owners: [{ permissionId: 'other' }] }, { ...file, trashed: true },
    { ...file, appProperties: { ...file.appProperties, uploaderUploadId: 'other' } },
    { ...file, appProperties: { ...file.appProperties, uploaderInstanceId: 'other' } },
    { ...file, driveId: 'shared_drive' }, { ...file, id: 'untrusted' },
  ])('rejects a metadata mismatch', async (badFile) => {
    await expect(setup({ file: badFile }).adapter.verifyFile(metadata)).rejects.toMatchObject({ code: 'UPLOAD_MISMATCH' });
  });

  it.each([
    'http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=x',
    'https://www.googleapis.com.evil.test/upload/drive/v3/files?uploadType=resumable&upload_id=x',
    'https://evil.test/', 'https://user@www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=x',
    `${location}#secret`, 'https://www.googleapis.com:444/upload/drive/v3/files?uploadType=resumable&upload_id=x',
    'https://www.googleapis.com/other?uploadType=resumable&upload_id=x',
  ])('rejects unsafe capability URL without exposing it', async (url) => {
    expect(() => validateUploadUrl(url)).toThrow('INVALID_UPLOAD_URL');
    await expect(setup({ location: url }).adapter.createResumableUploadSession(metadata)).rejects.toMatchObject({ message: 'INVALID_UPLOAD_URL' });
  });

  it.each([
    { ...metadata, sizeBytes: 0 }, { ...metadata, sizeBytes: 1.5 }, { ...metadata, sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
    { ...metadata, name: '../secret' }, { ...metadata, name: 'bad\nname' },
    { ...metadata, mimeType: 'image/png\r\nX: y' }, { ...metadata, folderId: 'folder?inject' },
  ])('validates metadata before any upstream call', async (badInput) => {
    const { adapter, fetcher } = setup();
    await expect(adapter.createResumableUploadSession(badInput)).rejects.toMatchObject({ code: 'INVALID_FILE' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('stops granting sessions after invalid_grant and never exposes upstream secrets', async () => {
    const { adapter, fetcher } = setup({ token: json({ error: 'invalid_grant', error_description: 'refresh secret' }, 400) });
    await expect(adapter.createResumableUploadSession(metadata)).rejects.toMatchObject({ message: 'DRIVE_AUTH_UNAVAILABLE' });
    await expect(adapter.createResumableUploadSession(metadata)).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['invalid_grant', 'invalid_client', 'unauthorized_client'])('notifies auth failure once with only allowlisted reason %s', async reason => {
    const onAuthFailure = vi.fn(async () => {});
    const fetcher = vi.fn<typeof fetch>(async () => json({ error: reason, error_description: 'refresh secret', access_token: 'secret' }, 400));
    const adapter = new GoogleDriveAdapter(credentials, { fetch: fetcher, onAuthFailure });
    const results = await Promise.allSettled([adapter.generateFileId(), adapter.generateFileId()]);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect(result.reason).toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE', message: 'DRIVE_AUTH_UNAVAILABLE' });
        expect(JSON.stringify(result.reason)).not.toContain('secret');
      }
    }
    expect(onAuthFailure.mock.calls).toEqual([[reason]]);
    await expect(adapter.generateFileId()).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 400, body: { error: 'unknown secret' } },
    { status: 401, body: { error: { reason: 'invalid_grant' } } },
    { status: 400, body: { error_description: 'invalid_grant' } },
    { status: 400, body: ['invalid_grant'] },
    { status: 429, body: { error: 'invalid_grant' } },
    { status: 503, body: { error: 'invalid_client' } },
  ])('does not notify auth hook for unknown/malformed/transient token failure $status/$body', async ({ status, body }) => {
    const onAuthFailure = vi.fn();
    const adapter = new GoogleDriveAdapter(credentials, { fetch: vi.fn(async () => json(body, status)), onAuthFailure });
    await expect(adapter.generateFileId()).rejects.toThrow(status < 429 ? 'DRIVE_AUTH_UNAVAILABLE' : 'DRIVE_UNAVAILABLE');
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('keeps malformed token JSON fail-closed without leaking it to the hook', async () => {
    const onAuthFailure = vi.fn();
    const fetcher = vi.fn(async () => new Response('refresh secret', { status: 401 }));
    const adapter = new GoogleDriveAdapter(credentials, { fetch: fetcher, onAuthFailure });
    await expect(adapter.generateFileId()).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    await expect(adapter.generateFileId()).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it.each([false, true])('contains synchronous/asynchronous hook failures (async=%s)', async asynchronous => {
    const onAuthFailure = vi.fn(() => {
      if (asynchronous) return Promise.reject(new Error('database secret'));
      throw new Error('database secret');
    });
    const adapter = new GoogleDriveAdapter(credentials, {
      fetch: vi.fn(async () => json({ error: 'invalid_client', error_description: 'refresh secret' }, 401)), onAuthFailure,
    });
    await expect(adapter.generateFileId()).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE', message: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(onAuthFailure.mock.calls).toEqual([['invalid_client']]);
  });

  it.each([401, 403])('does not persist reauth for Drive HTTP %s and preserves request/session behavior', async status => {
    const onAuthFailure = vi.fn();
    const fetcher = vi.fn<typeof fetch>(async input => String(input).includes('oauth2.')
      ? json({ access_token: 'access', expires_in: 3600 })
      : json({ error: { errors: [{ reason: 'storageQuotaExceeded' }], message: 'refresh secret' } }, status));
    const adapter = new GoogleDriveAdapter(credentials, { fetch: fetcher, onAuthFailure });
    const code = status === 401 ? 'DRIVE_AUTH_UNAVAILABLE' : 'DRIVE_QUOTA_EXCEEDED';
    await expect(adapter.generateFileId()).rejects.toMatchObject({ code });
    await expect(adapter.generateFileId()).rejects.toMatchObject({ code });
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('oauth2.'))).toHaveLength(status === 401 ? 2 : 1);
    expect(onAuthFailure).not.toHaveBeenCalled();
  });

  it('signs a service-account assertion with drive.file scope, not delegated identity', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { adapter, fetcher } = setup({}, {
      type: 'service_account', clientEmail: 'service@example.iam.gserviceaccount.com',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });
    await adapter.checkFolderAccess('folder');
    const body = fetcher.mock.calls[0][1]?.body as URLSearchParams;
    const assertion = body.get('assertion')!;
    const [header, claims, signature] = assertion.split('.');
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    const payload = JSON.parse(Buffer.from(claims, 'base64url').toString());
    expect(payload.scope).toBe('https://www.googleapis.com/auth/drive.file');
    expect(payload.sub).toBeUndefined();
    expect(payload.exp - payload.iat).toBe(3600);
  });

  it('maps transient network failures without retaining raw error text', async () => {
    const adapter = new GoogleDriveAdapter(credentials, { fetch: vi.fn().mockRejectedValue(new Error(location)) });
    await expect(adapter.generateFileId()).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', retryable: true, message: 'DRIVE_UNAVAILABLE' });
  });

  it.each([
    { status: 403, reason: 'storageQuotaExceeded', code: 'DRIVE_QUOTA_EXCEEDED', retryable: false },
    { status: 403, reason: 'rateLimitExceeded', code: 'DRIVE_UNAVAILABLE', retryable: true },
    { status: 429, reason: '', code: 'DRIVE_UNAVAILABLE', retryable: true },
    { status: 503, reason: '', code: 'DRIVE_UNAVAILABLE', retryable: true },
    { status: 401, reason: '', code: 'DRIVE_AUTH_UNAVAILABLE', retryable: false },
  ])('maps upstream $status/$reason to a safe error', async ({ status, reason, code, retryable }) => {
    const fetcher = vi.fn<typeof fetch>(async (input) => String(input).includes('oauth2.')
      ? json({ access_token: 'access', expires_in: 3600 })
      : json({ error: { errors: [{ reason }], message: location } }, status));
    const adapter = new GoogleDriveAdapter(credentials, { fetch: fetcher });
    await expect(adapter.generateFileId()).rejects.toMatchObject({ code, retryable, message: code });
  });

  it('does not follow initiation redirects or leak their URLs in errors', async () => {
    const { fetcher } = setup();
    const adapter = new GoogleDriveAdapter(credentials, {
      fetch: async (input, init) => String(input).includes('/upload/')
        ? new Response(null, { status: 302, headers: { Location: 'https://evil.test/' } })
        : fetcher(input, init),
    });
    await expect(adapter.createResumableUploadSession(metadata)).rejects.toMatchObject({ message: 'DRIVE_UNAVAILABLE' });
  });

  it('rejects missing Location and malformed allocated IDs', async () => {
    const { fetcher } = setup();
    const adapter = new GoogleDriveAdapter(credentials, {
      fetch: async (input, init) => String(input).includes('/upload/')
        ? new Response(null, { status: 200 })
        : String(input).includes('/generateIds?') ? json({ ids: ['bad/id'] }) : fetcher(input, init),
    });
    await expect(adapter.createResumableUploadSession(metadata)).rejects.toMatchObject({ code: 'INVALID_UPLOAD_URL' });
    await expect(adapter.generateFileId()).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
  });

  it('renews cached tokens before expiry', async () => {
    const { fetcher } = setup();
    let now = 0;
    const adapter = new GoogleDriveAdapter(credentials, { fetch: fetcher, now: () => now });
    await adapter.generateFileId();
    now = 3540_000;
    await adapter.generateFileId();
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('oauth2.'))).toHaveLength(2);
  });

  it('loads only one complete credential source from runtime environment', () => {
    expect(googleCredentialsFromEnv({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REFRESH_TOKEN: 'refresh' })).toEqual({
      type: 'oauth', clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh',
    });
    expect(googleCredentialsFromEnv({ GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa', GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: 'line1\\nline2' })).toEqual({
      type: 'service_account', clientEmail: 'sa', privateKey: 'line1\nline2',
    });
    expect(() => googleCredentialsFromEnv({})).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(() => googleCredentialsFromEnv({ GOOGLE_CLIENT_ID: 'partial' })).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(() => googleCredentialsFromEnv({ GOOGLE_CLIENT_ID: 'partial', GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sa', GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: 'key' })).toThrow('DRIVE_AUTH_UNAVAILABLE');
  });
});

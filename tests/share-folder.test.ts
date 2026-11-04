import { describe, expect, it, vi } from 'vitest';
import { GoogleDriveAdapter } from '../server/google.js';
import type { DriveFolderExpectation } from '../server/google.js';

const API = 'https://www.googleapis.com/drive/v3';
const TOKEN = 'https://oauth2.googleapis.com/token';
const mimeType = 'application/vnd.google-apps.folder';
const expected: DriveFolderExpectation = {
  folderId: 'persisted-child', parentFolderId: 'saved-parent', name: 'Ngày hội 👨‍👩‍👧 “2026”',
  requestId: 'request-id', instanceId: 'instance-id',
};
const about = { user: { permissionId: 'owner' }, storageQuota: { limit: '1000', usage: '5' } };
const parent = {
  id: expected.parentFolderId, mimeType, trashed: false,
  owners: [{ permissionId: 'owner' }], capabilities: { canAddChildren: true },
};
const child = {
  ...parent, id: expected.folderId, name: expected.name, parents: [expected.parentFolderId],
  appProperties: { uploaderShareRequestId: expected.requestId, uploaderInstanceId: expected.instanceId },
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const missing = () => json({ error: { message: 'upstream secret' } }, 404);

type Options = {
  about?: () => Response;
  parent?: () => Response;
  lookup?: (attempt: number) => Response;
  post?: () => Response;
};
function setup(options: Options = {}) {
  let lookups = 0;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.href === TOKEN) return json({ access_token: 'access', expires_in: 3600 });
    if (url.origin !== 'https://www.googleapis.com') throw new Error('Unexpected origin');
    if (url.pathname === '/drive/v3/about') return options.about?.() ?? json(about);
    if (url.pathname === `/drive/v3/files/${expected.parentFolderId}`) return options.parent?.() ?? json(parent);
    if (url.pathname === `/drive/v3/files/${expected.folderId}`) {
      lookups++;
      return options.lookup?.(lookups) ?? (lookups === 1 ? missing() : json(child));
    }
    if (url.href === `${API}/files?fields=id` && init?.method === 'POST') {
      return options.post?.() ?? json({ id: expected.folderId });
    }
    throw new Error('Unexpected endpoint');
  });
  return {
    fetcher,
    adapter: new GoogleDriveAdapter({ type: 'oauth', clientId: 'client', clientSecret: 'secret', refreshToken: 'refresh' }, { fetch: fetcher }),
    posts: () => fetcher.mock.calls.filter(([url, init]) => String(url) === `${API}/files?fields=id` && init?.method === 'POST'),
    lookups: () => lookups,
  };
}

describe('fixed-ID share folder creation', () => {
  it('validates saved parent, creates the exact ID with private app markers, then GET verifies the child', async () => {
    const { adapter, fetcher, posts, lookups } = setup();
    await expect(adapter.createFolder(expected)).resolves.toEqual({ folderId: expected.folderId });
    expect(posts()).toHaveLength(1);
    const [, init] = posts()[0];
    expect(JSON.parse(String(init?.body))).toEqual({
      id: expected.folderId, name: expected.name, mimeType, parents: [expected.parentFolderId], appProperties: child.appProperties,
    });
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json; charset=UTF-8');
    expect(lookups()).toBe(2);
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/token', '/drive/v3/about', `/drive/v3/files/${expected.parentFolderId}`,
      `/drive/v3/files/${expected.folderId}`, '/drive/v3/files', `/drive/v3/files/${expected.folderId}`,
    ]);
    for (const [url, request] of fetcher.mock.calls) {
      expect(request?.redirect).toBe('error');
      expect(request?.signal).toBeInstanceOf(AbortSignal);
      if (String(url) !== TOKEN) expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer access');
    }
    const lookup = fetcher.mock.calls.find(([url]) => new URL(String(url)).pathname === `/drive/v3/files/${expected.folderId}`)!;
    expect(new URL(String(lookup[0])).searchParams.get('fields')).toBe(
      'id,name,mimeType,parents,trashed,owners(permissionId),driveId,capabilities(canAddChildren),appProperties',
    );
  });

  it('recovers an existing saved ID only after parent and child verification, without a POST', async () => {
    const { adapter, posts, lookups } = setup({ lookup: () => json(child) });
    await expect(adapter.createFolder(expected)).resolves.toEqual({ folderId: expected.folderId });
    expect(posts()).toHaveLength(0);
    expect(lookups()).toBe(1);
  });

  it.each([
    { id: 'unrelated' }, { name: 'other' }, { mimeType: 'image/png' }, { trashed: true },
    { parents: ['other'] }, { parents: [] }, { parents: [expected.parentFolderId, 'other'] }, { parents: undefined },
    { owners: [{ permissionId: 'other' }] }, { owners: undefined }, { owners: [null] },
    { driveId: 'shared-drive' }, { driveId: null }, { capabilities: { canAddChildren: false } }, { capabilities: null },
    { appProperties: { ...child.appProperties, uploaderShareRequestId: 'other' } },
    { appProperties: { ...child.appProperties, uploaderInstanceId: 'other' } }, { appProperties: null },
  ])('rejects mismatched child metadata %j in existing, created and POST-409 recovery paths', async (patch) => {
    for (const mode of ['existing', 'created', 'conflict']) {
      const { adapter, posts } = setup({
        lookup: attempt => mode !== 'existing' && attempt === 1 ? missing() : json({ ...child, ...patch }),
        post: () => mode === 'conflict' ? json({ error: 'secret' }, 409) : json({ id: expected.folderId }),
      });
      await expect(adapter.createFolder(expected)).rejects.toMatchObject({ code: 'FOLDER_MISMATCH', message: 'FOLDER_MISMATCH', retryable: false });
      expect(posts()).toHaveLength(mode === 'existing' ? 0 : 1);
    }
  });

  it('accepts POST 409 only after a complete exact-ID GET verification', async () => {
    const { adapter, posts, lookups } = setup({ post: () => json({ error: { message: 'secret' } }, 409) });
    await expect(adapter.createFolder(expected)).resolves.toEqual({ folderId: expected.folderId });
    expect(posts()).toHaveLength(1);
    expect(lookups()).toBe(2);
  });

  it.each([
    { folderId: 'bad/id' }, { parentFolderId: 'parent?fields=secret' }, { requestId: 'bad\r\nmarker' },
    { instanceId: '' }, { folderId: expected.parentFolderId }, { name: '' }, { name: ' ' }, { name: '.' }, { name: '..' },
    { name: 'a/b' }, { name: 'a\\b' }, { name: 'bad\nname' }, { name: 'bad\u007fname' }, { name: 'a'.repeat(201) },
    { name: ' title ' }, { name: 'Ngày' },
  ])('rejects invalid or unnormalized expectations before any upstream call: %j', async (patch) => {
    const { adapter, fetcher } = setup();
    await expect(adapter.createFolder({ ...expected, ...patch })).rejects.toMatchObject({ code: 'INVALID_FOLDER' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { owners: [{ permissionId: 'editor-only' }] }, { trashed: true }, { driveId: 'shared-drive' },
    { capabilities: { canAddChildren: false } }, { mimeType: 'image/png' },
  ])('does not look up or create a child under an unsuitable parent: %j', async (patch) => {
    const { adapter, posts, lookups } = setup({ parent: () => json({ ...parent, ...patch }) });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({ code: 'INVALID_FOLDER' });
    expect(posts()).toHaveLength(0);
    expect(lookups()).toBe(0);
  });

  it.each(['about', 'parent'] as const)('never treats a 404 from %s as a missing child', async (stage) => {
    const { adapter, posts, lookups } = setup({ [stage]: missing });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', httpStatus: 404 });
    expect(posts()).toHaveLength(0);
    expect(lookups()).toBe(0);
  });

  it.each([401, 403, 409, 429, 503])('does not create after child lookup HTTP %s', async (status) => {
    const { adapter, posts } = setup({ lookup: () => json({ error: { message: 'upstream secret' } }, status) });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({
      message: status === 401 ? 'DRIVE_AUTH_UNAVAILABLE' : 'DRIVE_UNAVAILABLE', httpStatus: status,
    });
    expect(posts()).toHaveLength(0);
  });

  it.each([200, 409])('does not recreate when verification after POST %s returns 404', async (status) => {
    const { adapter, posts, lookups } = setup({ lookup: missing, post: () => json({ id: expected.folderId }, status) });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', httpStatus: 404 });
    expect(posts()).toHaveLength(1);
    expect(lookups()).toBe(2);
  });

  it('returns a sanitized timeout and recovers the same saved ID on explicit retry without allocating another', async () => {
    const { adapter, posts, fetcher } = setup({
      lookup: attempt => attempt === 1 ? missing() : json(child),
      post: () => { throw new DOMException('secret token and upstream payload', 'TimeoutError'); },
    });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({
      code: 'DRIVE_UNAVAILABLE', message: 'DRIVE_UNAVAILABLE', retryable: true,
    });
    await expect(adapter.createFolder(expected)).resolves.toEqual({ folderId: expected.folderId });
    expect(posts()).toHaveLength(1);
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('generateIds'))).toBe(false);
  });

  it.each([
    { status: 403, reason: 'storageQuotaExceeded', code: 'DRIVE_QUOTA_EXCEEDED', retryable: false },
    { status: 403, reason: 'insufficientPermissions', code: 'DRIVE_UNAVAILABLE', retryable: false },
    { status: 403, reason: 'rateLimitExceeded', code: 'DRIVE_UNAVAILABLE', retryable: true },
    { status: 401, reason: '', code: 'DRIVE_AUTH_UNAVAILABLE', retryable: false },
    { status: 404, reason: '', code: 'DRIVE_UNAVAILABLE', retryable: false },
    { status: 429, reason: '', code: 'DRIVE_UNAVAILABLE', retryable: true },
    { status: 503, reason: '', code: 'DRIVE_UNAVAILABLE', retryable: true },
    { status: 302, reason: '', code: 'DRIVE_UNAVAILABLE', retryable: false },
  ])('sanitizes POST HTTP $status/$reason without blind retries', async ({ status, reason, code, retryable }) => {
    const { adapter, posts, lookups } = setup({
      post: () => json({ error: { errors: [{ reason }], message: 'secret token' } }, status),
    });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({ code, message: code, retryable });
    expect(posts()).toHaveLength(1);
    expect(lookups()).toBe(1);
  });

  it.each([{}, { id: 'unrelated' }, null, [], 'secret payload'])('rejects malformed POST responses %j', async (response) => {
    const { adapter, posts } = setup({ post: () => json(response) });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({ message: 'DRIVE_UNAVAILABLE' });
    expect(posts()).toHaveLength(1);
  });

  it('rejects malformed JSON without leaking the upstream response', async () => {
    const { adapter, posts } = setup({ lookup: () => new Response('secret invalid JSON') });
    await expect(adapter.createFolder(expected)).rejects.toMatchObject({ message: 'DRIVE_UNAVAILABLE' });
    expect(posts()).toHaveLength(0);
  });
});

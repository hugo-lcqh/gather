import { describe, expect, it, vi } from 'vitest';
import { GoogleDriveAdapter } from '../server/google.js';
import type { DriveAppRootExpectation } from '../server/google.js';

const credentials = { type: 'oauth' as const, clientId: 'client', clientSecret: 'secret', refreshToken: 'refresh' };
const expected: DriveAppRootExpectation = { folderId: 'saved-root', requestId: 'request-id', instanceId: 'instance-id' };
const about = {
  user: { permissionId: 'owner', emailAddress: 'owner@example.com', displayName: 'Chủ Drive' },
  storageQuota: { limit: '18446744073709551615', usage: '9007199254740993' },
};
const root = {
  id: expected.folderId, name: 'Gather Uploads', mimeType: 'application/vnd.google-apps.folder', trashed: false,
  owners: [{ permissionId: 'owner' }], capabilities: { canAddChildren: true },
  appProperties: { uploaderRootRequestId: expected.requestId, uploaderInstanceId: expected.instanceId },
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const missing = () => json({ error: { message: 'upstream secret' } }, 404);
function setup(options: { about?: () => Response; lookup?: (attempt: number) => Response; post?: () => Response } = {}) {
  let lookups = 0;
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.href === 'https://oauth2.googleapis.com/token') return json({ access_token: 'access', expires_in: 3600 });
    if (url.origin !== 'https://www.googleapis.com') throw new Error('Unexpected origin');
    if (url.pathname === '/drive/v3/about') return options.about?.() ?? json(about);
    if (url.pathname === `/drive/v3/files/${expected.folderId}`) {
      lookups++;
      return options.lookup?.(lookups) ?? (lookups === 1 ? missing() : json(root));
    }
    if (url.pathname === '/drive/v3/files' && init?.method === 'POST') return options.post?.() ?? json({ id: expected.folderId });
    throw new Error('Unexpected endpoint');
  });
  return {
    fetcher, adapter: new GoogleDriveAdapter(credentials, { fetch: fetcher }),
    posts: () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST' && typeof init.body === 'string'),
    lookups: () => lookups,
  };
}

describe('account adapter about', () => {
  it('projects only user/quota fields and preserves decimal byte precision using drive.file about', async () => {
    const { adapter, fetcher } = setup({ about: () => json({ ...about, secret: 'hidden', user: { ...about.user, secret: 'hidden' } }) });
    await expect(adapter.getAboutUser()).resolves.toEqual(about);
    const call = fetcher.mock.calls.find(([url]) => String(url).includes('/about?'))!;
    expect(new URL(String(call[0])).searchParams.get('fields')).toBe('user(emailAddress,displayName,permissionId),storageQuota(limit,usage)');
    expect(new Headers(call[1]?.headers).get('Authorization')).toBe('Bearer access');
  });

  it.each([undefined, {}, { limit: null, usage: null }, { usage: '0' }])('normalizes missing/unlimited quota without inventing a zero limit: %j', async (quota) => {
    const { adapter } = setup({ about: () => json({ ...about, storageQuota: quota }) });
    await expect(adapter.getAboutUser()).resolves.toMatchObject({ storageQuota: { limit: null, usage: quota?.usage ?? null } });
  });

  it.each([
    { user: null }, { user: { ...about.user, permissionId: '' } }, { user: { ...about.user, emailAddress: '' } },
    { user: { ...about.user, displayName: 4 } }, { storageQuota: null }, { storageQuota: { usage: 9007199254740992 } },
    { storageQuota: { limit: '-1' } }, { storageQuota: { usage: '1.2' } }, { storageQuota: { usage: '01' } },
    { storageQuota: { limit: '1'.repeat(21) } },
  ])('rejects malformed about data without returning upstream fields: %j', async patch => {
    const { adapter } = setup({ about: () => json({ ...about, ...patch, secret: 'refresh' }) });
    await expect(adapter.getAboutUser()).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', message: 'DRIVE_UNAVAILABLE' });
  });
});

describe('fixed-ID account root creation', () => {
  it('creates the persisted ID, fixed name and private markers without a parent, then verifies', async () => {
    const { adapter, fetcher, posts, lookups } = setup();
    await expect(adapter.createAppRootFolder(expected)).resolves.toEqual({ folderId: expected.folderId });
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({
      id: expected.folderId, name: root.name, mimeType: root.mimeType, appProperties: root.appProperties,
    });
    expect(lookups()).toBe(2);
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/token', '/drive/v3/about', '/drive/v3/files/saved-root', '/drive/v3/files', '/drive/v3/files/saved-root',
    ]);
    expect(fetcher.mock.calls.every(([, init]) => init?.redirect === 'error' && init.signal instanceof AbortSignal)).toBe(true);
  });

  it('recovers an existing exact ID without POST, search or generating another ID', async () => {
    const { adapter, posts, lookups } = setup({ lookup: () => json(root) });
    await expect(adapter.createAppRootFolder(expected)).resolves.toEqual({ folderId: expected.folderId });
    expect(posts()).toHaveLength(0);
    expect(lookups()).toBe(1);
  });

  it('verifies after POST 409 rather than treating conflict as success', async () => {
    const { adapter, posts, lookups } = setup({ post: () => json({ secret: 'refresh' }, 409) });
    await expect(adapter.createAppRootFolder(expected)).resolves.toEqual({ folderId: expected.folderId });
    expect(posts()).toHaveLength(1);
    expect(lookups()).toBe(2);
  });

  it.each([
    { id: 'other' }, { name: 'other' }, { mimeType: 'text/plain' }, { trashed: true }, { driveId: 'shared-drive' },
    { owners: [{ permissionId: 'other' }] }, { owners: [null] }, { owners: undefined },
    { capabilities: null }, { capabilities: { canAddChildren: false } }, { appProperties: null },
    { appProperties: { ...root.appProperties, uploaderRootRequestId: 'other' } },
    { appProperties: { ...root.appProperties, uploaderInstanceId: 'other' } },
  ])('checks root identity/ownership/integrity on existing, created and conflict recovery: %j', async patch => {
    for (const mode of ['existing', 'created', 'conflict']) {
      const { adapter, posts } = setup({
        lookup: attempt => mode !== 'existing' && attempt === 1 ? missing() : json({ ...root, ...patch }),
        post: () => mode === 'conflict' ? json({ secret: 'refresh' }, 409) : json({ id: expected.folderId }),
      });
      await expect(adapter.createAppRootFolder(expected)).rejects.toMatchObject({ code: 'FOLDER_MISMATCH', message: 'FOLDER_MISMATCH' });
      expect(posts()).toHaveLength(mode === 'existing' ? 0 : 1);
    }
  });

  it.each([{ folderId: 'bad/id' }, { requestId: '' }, { instanceId: 'bad\nmarker' }])('validates expectations before calling Google: %j', async patch => {
    const { adapter, fetcher } = setup();
    await expect(adapter.createAppRootFolder({ ...expected, ...patch })).rejects.toMatchObject({ code: 'INVALID_FOLDER' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not treat an about 404 as a missing root', async () => {
    const { adapter, posts, lookups } = setup({ about: missing });
    await expect(adapter.createAppRootFolder(expected)).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', httpStatus: 404 });
    expect(posts()).toHaveLength(0);
    expect(lookups()).toBe(0);
  });

  it.each([401, 403, 409, 429, 503])('does not create after root lookup HTTP %s', async status => {
    const { adapter, posts } = setup({ lookup: () => json({ secret: 'refresh' }, status) });
    await expect(adapter.createAppRootFolder(expected)).rejects.toMatchObject({
      code: status === 401 ? 'DRIVE_AUTH_UNAVAILABLE' : 'DRIVE_UNAVAILABLE', httpStatus: status,
    });
    expect(posts()).toHaveLength(0);
  });

  it.each([200, 409])('does not recreate if verification after POST %s returns 404', async status => {
    const { adapter, posts, lookups } = setup({ lookup: missing, post: () => json({ id: expected.folderId }, status) });
    await expect(adapter.createAppRootFolder(expected)).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', httpStatus: 404 });
    expect(posts()).toHaveLength(1);
    expect(lookups()).toBe(2);
  });

  it('rejects an unexpected POST ID without trusting or following it', async () => {
    const { adapter, posts, lookups } = setup({ post: () => json({ id: 'other' }) });
    await expect(adapter.createAppRootFolder(expected)).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
    expect(posts()).toHaveLength(1);
    expect(lookups()).toBe(1);
  });
});

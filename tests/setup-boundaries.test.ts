import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { AuthService } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveAdapter } from '../server/google.js';
import { validateOrigin } from '../server/security.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';
import type { UploadDrive } from '../server/uploads.js';
import { connectGoogle } from '../tools/google-connect.js';
import type { CallbackReply, CallbackRequest, OAuthOptions } from '../tools/google-connect.js';
import { ApiClient } from '../web/api';
import type { UploadApi } from '../web/api';
import { CHUNK_ALIGNMENT, XhrDriveTransport } from '../web/drive-transport';
import { UploadMachine } from '../web/upload-machine';

// All identifiers, keys and tokens in this file are offline fixtures, not operator credentials.
const root = resolve('.');
const directories: string[] = [];
const databases: UploaderDatabase[] = [];
const machines: UploadMachine[] = [];
const scope = 'https://www.googleapis.com/auth/drive.file';
const client = { client_id: 'qa-desktop.apps.googleusercontent.com', client_secret: 'qa-client-secret' };
const credentials = { type: 'oauth' as const, clientId: client.client_id, clientSecret: client.client_secret, refreshToken: 'qa-refresh' };
const folder = { id: 'qa-folder', mimeType: 'application/vnd.google-apps.folder', trashed: false,
  owners: [{ permissionId: 'qa-owner' }], capabilities: { canAddChildren: true } };
const capability = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=qa-only';
const key = Buffer.alloc(32, 19);
const password = 'qa-only-admin-password';
const pepper = 'qa-only-pepper-for-offline-tests-32-bytes';
const now = new Date('2026-11-03T00:00:00.000Z');
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function directory() {
  const path = mkdtempSync(join(root, '.setup-boundaries-test-'));
  directories.push(path);
  return path;
}
function database(path: string) {
  const db = new UploaderDatabase(path, () => now);
  databases.push(db);
  return db;
}
function auth(db: UploaderDatabase) {
  return new AuthService({ shares: db, adminPassword: password, sessionPepper: pepper, clock: () => now.getTime() });
}
function service(db: UploaderDatabase, encryptionKey = key) {
  const drive: UploadDrive = {
    checkFolderAccess: vi.fn(async () => ({ folderId: folder.id, ownerPermissionId: 'qa-owner', storageQuota: {} })),
    generateFileId: vi.fn(async () => 'qa-file'),
    createResumableUploadSession: vi.fn(async metadata => ({ fileId: metadata.fileId, uploadUrl: capability })),
    verifyFile: vi.fn(async metadata => ({ id: metadata.fileId, name: metadata.name, mimeType: metadata.mimeType,
      size: String(metadata.sizeBytes), parents: [metadata.folderId], owners: [{ permissionId: 'qa-owner' }],
      trashed: false, appProperties: { uploaderUploadId: metadata.uploadId, uploaderInstanceId: metadata.instanceId } })),
  };
  return new UploadService({ db, drive, cipher: new SessionCipher(new Map([[1, encryptionKey]]), 1),
    instanceId: 'qa-stable-instance', clock: () => now });
}
const upload = { name: 'qa-large-video.mp4', mimeType: 'video/mp4', sizeBytes: 2 * 1024 ** 3 + 7, uploaderName: 'QA fixture' };
async function readyFixture(db: UploaderDatabase) {
  const share = db.createShare({ slug: 'qa-share', title: 'Offline fixture', folder_id: folder.id });
  const uploads = service(db);
  const session = await uploads.initiate(share.slug, upload, '12345678-1234-4123-8123-123456789abc');
  expect(session.state).toBe('ready');
  db.updateUpload(session.id, 'ready', 'ready', { google_offset: CHUNK_ALIGNMENT });
  return { share, uploads, id: session.id };
}
function consent(fetcher: typeof fetch): OAuthOptions {
  let callback!: (request: CallbackRequest, reply: CallbackReply) => void;
  return {
    fetch: fetcher,
    listen: async handler => {
      callback = handler;
      return { redirectUri: 'http://127.0.0.1:43219/oauth2callback', close: vi.fn() };
    },
    openBrowser: async url => callback({ method: 'GET',
      url: `/oauth2callback?state=${new URL(url).searchParams.get('state')}&code=qa-code` }, vi.fn()),
  };
}
function setupFetcher(folderResponse: unknown = folder, creation?: () => Promise<Response>) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.href === 'https://oauth2.googleapis.com/token') return json({ access_token: 'qa-access',
      refresh_token: credentials.refreshToken, expires_in: 3600, token_type: 'Bearer', scope });
    if (url.pathname === '/drive/v3/about') return json({ user: { permissionId: 'qa-owner' }, storageQuota: {} });
    if (url.pathname === '/drive/v3/files' && init?.method === 'POST' && creation) return creation();
    if (url.pathname === `/drive/v3/files/${folder.id}`) return json(folderResponse);
    throw new Error('Unexpected fixture request');
  });
}
function clientFile(path: string) {
  const file = join(path, 'desktop.json');
  writeFileSync(file, JSON.stringify({ installed: client }), { mode: 0o600 });
  return file;
}

afterEach(() => {
  machines.splice(0).forEach(machine => machine.dispose());
  databases.splice(0).forEach(db => { if (db.connection.open) db.close(); });
  directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('setup-to-runtime boundaries (injected Google responses only)', () => {
  it.each([
    'http://127.0.0.1:5173', 'http://127.0.0.1:3000', 'http://localhost:5173', 'http://[::1]:5173',
    'https://qa.example.com',
  ])('keeps the shared runtime and Google adapter exact-origin contract for %s', origin => {
    const fetcher = vi.fn<typeof fetch>();
    expect(validateOrigin(origin)).toBe(origin);
    expect(() => new GoogleDriveAdapter(credentials, { appOrigin: origin, fetch: fetcher })).not.toThrow();
    for (const invalid of [`${origin}/`, `${origin}/admin`, `${origin}?x=1`, `${origin}#fragment`,
      'http://qa.example.com', 'http://localhost.evil.example:5173']) {
      expect(() => validateOrigin(invalid)).toThrow();
      expect(() => new GoogleDriveAdapter(credentials, { appOrigin: invalid, fetch: fetcher })).toThrow('INVALID_UPLOAD_URL');
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'Editor, not owner', value: { ...folder, owners: [{ permissionId: 'qa-other-owner' }] } },
    { label: 'Shared Drive', value: { ...folder, driveId: 'qa-shared-drive' } },
    { label: 'missing write capability', value: { ...folder, capabilities: {} } },
    { label: 'trashed folder', value: { ...folder, trashed: true } },
    { label: 'different returned ID', value: { ...folder, id: 'qa-other-folder' } },
  ])('does not save credentials or mutate Drive for $label', async ({ value }) => {
    const path = directory();
    const fetcher = setupFetcher(value);
    const unexpectedNetwork = vi.fn<typeof fetch>().mockRejectedValue(new Error('Real network forbidden'));
    vi.stubGlobal('fetch', unexpectedNetwork);
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    await expect(connectGoogle({ clientJsonPath: clientFile(path), target: { folderId: folder.id } },
      { ...consent(fetcher), repoRoot: path })).rejects.toMatchObject({ code: 'GOOGLE_REQUEST_FAILED', message: 'GOOGLE_REQUEST_FAILED' });
    expect(readdirSync(path)).toEqual(['desktop.json']);
    expect(fetcher.mock.calls.some(([url]) => String(url).includes(`/files/${folder.id}?`))).toBe(true);
    expect(fetcher.mock.calls.filter(([url, init]) => String(url).includes('/drive/') && init?.method === 'POST')).toEqual([]);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(unexpectedNetwork).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'lost network response', creation: async (): Promise<Response> => { throw new Error('qa-access qa-code secret upstream URL'); } },
    { label: 'timeout', creation: async (): Promise<Response> => { throw new DOMException('qa-access upstream', 'TimeoutError'); } },
    { label: '429', creation: async () => json({ error: 'qa-access upstream' }, 429) },
    { label: 'malformed response', creation: async () => new Response('qa-access invalid JSON', { status: 200 }) },
  ])('requires operator review after an uncertain create: $label', async ({ creation }) => {
    const path = directory();
    const fetcher = setupFetcher(folder, creation);
    await expect(connectGoogle({ clientJsonPath: clientFile(path), target: { name: 'QA folder', confirmed: true } },
      { ...consent(fetcher), repoRoot: path })).rejects.toMatchObject({
      code: 'SETUP_CREATE_OUTCOME_REQUIRES_REVIEW', message: 'SETUP_CREATE_OUTCOME_REQUIRES_REVIEW',
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2); // token exchange + one create
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PATCH' || init?.method === 'DELETE')).toBe(false);
    expect(readdirSync(path)).toEqual(['desktop.json']);
  });

  it.each(['', '{', JSON.stringify({ web: client }), JSON.stringify({ installed: { ...client, client_secret: 'x'.repeat(8193) } })])(
    'rejects empty, corrupt, wrong-client or oversized credential data before consent', async contents => {
      const path = directory();
      const file = join(path, 'desktop.json');
      writeFileSync(file, contents, { mode: 0o600 });
      const fetcher = vi.fn<typeof fetch>();
      const options = consent(fetcher);
      const browser = vi.fn(options.openBrowser);
      const listen = vi.fn(options.listen);
      await expect(connectGoogle({ clientJsonPath: file, target: { folderId: folder.id } },
        { ...options, openBrowser: browser, listen, repoRoot: path })).rejects.toThrow('INVALID_CLIENT');
      expect(fetcher).not.toHaveBeenCalled();
      expect(browser).not.toHaveBeenCalled();
      expect(listen).not.toHaveBeenCalled();
      expect(readdirSync(path)).toEqual(['desktop.json']);
    });
});

describe('no-PIN client/server contract', () => {
  it('allows a sender to unlock a no-PIN share through the production ApiClient (QA-01)', async () => {
    const db = database(join(directory(), 'no-pin.sqlite'));
    const uploads = service(db);
    const share = db.createShare({ slug: 'qa-no-pin', title: 'No-PIN fixture', folder_id: folder.id });
    const origin = 'https://qa.example.com';
    const app = createApp({ appOrigin: origin, auth: auth(db), uploads });
    const validServerBody = await request(app).post(`/api/shares/${share.slug}/unlock`).set('Origin', origin).send({});
    expect(validServerBody.status).toBe(200);
    expect(validServerBody.body.csrfToken).toEqual(expect.any(String));
    const fetcher: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({});
      const response = await request(app).post(String(input)).set('Origin', origin)
        .set('Content-Type', 'application/json').send(body);
      return json(response.body, response.status);
    };
    const result = await new ApiClient(fetcher).unlockShare(share.slug, '');
    expect(result.csrfToken).toEqual(expect.any(String));
    expect(uploads.drive.createResumableUploadSession).not.toHaveBeenCalled();
  });
});

describe('persistent setup recovery (real SQLite and cipher, fake Drive)', () => {
  it('retains share, large-file reservation, ID, offset and capability across restart but not login sessions', async () => {
    const path = join(directory(), 'uploader.sqlite');
    const before = database(path);
    const fixture = await readyFixture(before);
    const firstAuth = auth(before);
    const admin = (await firstAuth.loginAdmin(password))!;
    const member = (await firstAuth.unlockShare(fixture.share.slug, ''))!;
    expect(firstAuth.authenticate(admin.token, 'admin')).toBeDefined();
    expect(firstAuth.authenticate(member.token, 'share', fixture.share.id)).toBeDefined();
    const saved = before.getUpload(fixture.id)!;
    expect(JSON.stringify(saved)).not.toContain(capability);
    before.close();

    const reopened = database(path);
    const secondAuth = auth(reopened);
    expect(secondAuth.authenticate(admin.token, 'admin')).toBeUndefined();
    expect(secondAuth.authenticate(member.token, 'share', fixture.share.id)).toBeUndefined();
    expect(await secondAuth.loginAdmin(password)).toBeDefined();
    expect(await secondAuth.unlockShare(fixture.share.slug, '')).toBeDefined();
    expect(reopened.getShare(fixture.share.id)).toEqual(fixture.share);
    expect(reopened.getUpload(fixture.id)).toEqual(saved);
    expect(reopened.reservedBytes()).toBe(upload.sizeBytes);
    const restarted = service(reopened);
    expect(restarted.session(reopened.getUpload(fixture.id)!)).toMatchObject({ id: fixture.id, state: 'ready', uploadUrl: capability });
    expect(await restarted.initiate(fixture.share.slug, upload, '12345678-1234-4123-8123-123456789abc')).toMatchObject({ id: fixture.id, uploadUrl: capability });
    expect(restarted.drive.generateFileId).not.toHaveBeenCalled();
    expect(restarted.drive.createResumableUploadSession).not.toHaveBeenCalled();
    expect(await restarted.complete(fixture.id)).toMatchObject({ id: fixture.id, state: 'completed', googleOffset: upload.sizeBytes });
    expect(restarted.drive.verifyFile).toHaveBeenCalledWith({ folderId: folder.id, fileId: 'qa-file', name: upload.name,
      mimeType: upload.mimeType, sizeBytes: upload.sizeBytes, uploadId: fixture.id, instanceId: 'qa-stable-instance' });
    expect(reopened.reservedBytes()).toBe(0);
    expect(reopened.getUpload(fixture.id)?.session_ciphertext).toBeNull();
  });

  it('restores a WAL-safe snapshot including encrypted capability and requires the original key', async () => {
    const path = directory();
    const db = database(join(path, 'source.sqlite'));
    db.connection.pragma('wal_autocheckpoint = 0');
    const fixture = await readyFixture(db);
    const saved = db.getUpload(fixture.id)!;
    const snapshot = join(path, 'snapshot.sqlite');
    await db.connection.backup(snapshot);
    expect(readFileSync(snapshot).includes(Buffer.from(capability))).toBe(false);
    // This write is after the recovery point and must not appear in the restore.
    db.updateShare(fixture.share.id, { title: 'After snapshot' });
    const restored = database(snapshot);
    expect(restored.connection.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    expect(restored.connection.pragma('foreign_key_check')).toEqual([]);
    expect(restored.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
    expect(restored.getShare(fixture.share.id)).toEqual(fixture.share);
    expect(restored.getUpload(fixture.id)).toEqual(saved);
    expect(restored.reservedBytes()).toBe(upload.sizeBytes);
    expect(() => service(restored, Buffer.alloc(32, 20)).session(saved)).toThrow('Capability unavailable');
    expect(service(restored).session(saved)).toMatchObject({ id: fixture.id, uploadUrl: capability });
    expect(restored.getUpload(fixture.id)?.status).toBe('ready');
  });
});

class FixtureXhr {
  method = ''; url = ''; withCredentials = true; timeout = 0; status = 0; responseURL = '';
  headers: Record<string, string> = {};
  responseHeaders: Record<string, string> = {};
  body: Blob | null = null;
  upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  getResponseHeader(name: string) { return this.responseHeaders[name] ?? null; }
  send(body: Blob | null) { this.body = body; }
  abort() { this.onabort?.(); }
  respond(status: number, range?: string) {
    this.status = status;
    if (range) this.responseHeaders.Range = range;
    this.onload?.();
  }
}

describe('chunk recovery across queue/transport boundary (no browser or Google network)', () => {
  it('probes after timeout, resumes at 308/Range offset, and waits for backend verification before 100%', async () => {
    const total = CHUNK_ALIGNMENT + 7;
    const session = { id: 'qa-logical-upload', state: 'ready' as const, uploadUrl: capability,
      chunkSizeBytes: CHUNK_ALIGNMENT, leaseExpiresAt: '2099-01-01T00:00:00.000Z' };
    const completed = { id: session.id, state: 'completed' as const, name: 'qa.mp4', mimeType: 'video/mp4',
      sizeBytes: total, googleOffset: total, createdAt: '', completedAt: '', lastErrorCode: null };
    let verify!: () => void;
    const verification = new Promise<typeof completed>(resolveResult => { verify = () => resolveResult(completed); });
    const api: UploadApi = { create: vi.fn(async () => session), session: vi.fn(async () => session),
      get: vi.fn(async () => completed), complete: vi.fn(() => verification),
      cancel: vi.fn(async () => ({ id: session.id, state: 'cancelled' as const, upstreamRevoked: false })) };
    const requests: FixtureXhr[] = [];
    const transport = new XhrDriveTransport(() => {
      const xhr = new FixtureXhr();
      requests.push(xhr);
      return xhr as unknown as XMLHttpRequest;
    });
    const machine = new UploadMachine({ api, transport, wait: async () => {}, random: () => 0, createId: () => 'qa-queue-key' });
    machines.push(machine);
    const file = new File([new Uint8Array(total)], 'qa.mp4', { type: 'video/mp4' });
    const wholeFileRead = vi.spyOn(file, 'arrayBuffer');
    machine.enqueue([file]);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    requests[0].upload.onprogress?.({ loaded: CHUNK_ALIGNMENT });
    requests[0].ontimeout?.(); // Google may have committed the chunk even though the response was lost.
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(machine.getSnapshot()[0].confirmedBytes).toBe(0);
    expect(requests[1].headers).toEqual({ 'Content-Range': `bytes */${total}` });
    expect(requests[1].body).toBeNull();
    requests[1].respond(308, `bytes=0-${CHUNK_ALIGNMENT - 1}`);
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2].headers['Content-Range']).toBe(`bytes ${CHUNK_ALIGNMENT}-${total - 1}/${total}`);
    expect(requests[2].body?.size).toBe(7);
    requests[2].respond(200);
    await vi.waitFor(() => expect(api.complete).toHaveBeenCalledOnce());
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'verifying', percent: 99 });
    expect(JSON.stringify(machine.getSnapshot())).not.toContain('upload_id');
    verify();
    await vi.waitFor(() => expect(machine.getSnapshot()[0]).toMatchObject({ state: 'succeeded', percent: 100 }));
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.complete).toHaveBeenCalledWith(session.id, expect.any(AbortSignal));
    expect(wholeFileRead).not.toHaveBeenCalled();
    for (const xhr of requests) {
      expect(xhr.method).toBe('PUT');
      expect(xhr.url).toBe(capability);
      expect(xhr.withCredentials).toBe(false);
      expect(xhr.headers).not.toHaveProperty('Authorization');
      expect(xhr.onload).toBeNull();
    }
    machine.dispose();
    const reloaded = new UploadMachine({ api, transport });
    machines.push(reloaded);
    expect(reloaded.getSnapshot()).toEqual([]); // DB persistence is not browser queue/reload persistence.
    expect(api.create).toHaveBeenCalledOnce();
  });
});

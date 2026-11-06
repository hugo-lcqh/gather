import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { ADMIN_COOKIE, AuthService, SHARE_COOKIE } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { GoogleDriveError } from '../server/google.js';
import type { DriveFolderExpectation } from '../server/google.js';
import { ShareCreationStore } from '../server/share-creation-store.js';
import { ShareCreationService } from '../server/share-creation.js';
import { SessionCipher } from '../server/upload-store.js';
import { UploadService } from '../server/uploads.js';

const origin = 'https://uploader.example.test';
const path = '/api/admin/shares';
let db: UploaderDatabase;
let app: ReturnType<typeof createApp>;
let auth: AuthService;
let uploads: UploadService;
let store: ShareCreationStore;
let creation: ShareCreationService;
let cookie: string;
let csrf: string;
const drive = {
  checkFolderAccess: vi.fn(async (folderId: string) => ({ folderId, ownerPermissionId: 'owner', storageQuota: {} })),
  generateFileId: vi.fn(async () => 'allocated-child'),
  createFolder: vi.fn(async (input: DriveFolderExpectation) => ({ folderId: input.folderId })),
  createResumableUploadSession: vi.fn(),
  verifyFile: vi.fn(),
};

beforeEach(async () => {
  vi.resetAllMocks();
  drive.checkFolderAccess.mockImplementation(async folderId => ({ folderId, ownerPermissionId: 'owner', storageQuota: {} }));
  drive.generateFileId.mockResolvedValue('allocated-child');
  drive.createFolder.mockImplementation(async input => ({ folderId: input.folderId }));
  db = new UploaderDatabase();
  auth = new AuthService({ shares: db, adminPassword: 'test-password-only', sessionPepper: 'p'.repeat(32) });
  uploads = new UploadService({ db, drive, instanceId: 'test-instance',
    cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1) });
  store = new ShareCreationStore(db);
  creation = new ShareCreationService({ store, drive, rootFolderId: 'configured-root', instanceId: 'test-instance' });
  app = createApp({ appOrigin: origin, auth, uploads, shareCreation: creation });
  const session = (await auth.loginAdmin('test-password-only'))!;
  cookie = `${ADMIN_COOKIE}=${session.token}`;
  csrf = session.csrfToken;
});
afterEach(() => db.close());

function post(body: object, key?: string | string[]) {
  const call = request(app).post(path).set('Origin', origin).set('Cookie', cookie).set('X-CSRF-Token', csrf);
  if (key !== undefined) call.set({ 'Idempotency-Key': key });
  return call.send(body);
}
function expectNoEffects() {
  expect(db.listShares()).toEqual([]);
  expect(db.connection.prepare('SELECT COUNT(*) AS count FROM share_creation_requests').get()).toEqual({ count: 0 });
  expect(drive.checkFolderAccess).not.toHaveBeenCalled();
  expect(drive.generateFileId).not.toHaveBeenCalled();
  expect(drive.createFolder).not.toHaveBeenCalled();
}

describe('share creation API composition', () => {
  it('injects only the configured auto parent and replays the same DTO without Google', async () => {
    const key = randomUUID();
    const body = { title: '  Ngày hội 👨‍👩‍👧  ', folderMode: 'auto', passcode: '1234' };
    const created = await post(body, key.toUpperCase()).expect(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.body).toMatchObject({ title: 'Ngày hội 👨‍👩‍👧', folderId: 'allocated-child', requiresPasscode: true });
    expect(drive.createFolder).toHaveBeenCalledExactlyOnceWith({ folderId: 'allocated-child', parentFolderId: 'configured-root',
      name: 'Ngày hội 👨‍👩‍👧', requestId: expect.any(String), instanceId: 'test-instance' });
    expect(store.get(key)).toMatchObject({ state: 'completed', parent_folder_id: 'configured-root', folder_id: 'allocated-child' });
    expect(db.getShare(created.body.id)?.folder_id).toBe('allocated-child');
    drive.createFolder.mockRejectedValue(new Error('upstream unavailable'));
    const replay = await post(body, key).expect(201);
    expect(replay.body).toEqual(created.body);
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
    const publicShare = await request(app).get(`/api/shares/${created.body.slug}`).expect(200);
    expect(publicShare.body.folderId).toBeUndefined();
    expect(JSON.stringify(publicShare.body)).not.toContain('configured-root');
  });

  it.each([undefined, 'manual'] as const)('keeps manual no-key clients working without provisioning service (mode %s)', async mode => {
    app = createApp({ appOrigin: origin, auth, uploads });
    const response = await post({ title: 'Legacy / title', folderId: 'manual-folder', ...(mode ? { folderMode: mode } : {}) }).expect(201);
    expect(response.body.folderId).toBe('manual-folder');
    expect(drive.checkFolderAccess).toHaveBeenCalledExactlyOnceWith('manual-folder');
    expect(drive.createFolder).not.toHaveBeenCalled();
    expect(store.get(randomUUID())).toBeUndefined();
  });

  it('routes keyed manual requests through durable creation, never creating a folder', async () => {
    const body = { title: 'Manual', folderMode: 'manual', folderId: 'manual-folder' };
    const key = randomUUID();
    const first = await post(body, key).expect(201);
    expect((await post(body, key).expect(201)).body).toEqual(first.body);
    expect(store.get(key)?.state).toBe('completed');
    expect(drive.checkFolderAccess).toHaveBeenCalledExactlyOnceWith('manual-folder');
    expect(drive.generateFileId).not.toHaveBeenCalled();
    expect(drive.createFolder).not.toHaveBeenCalled();
  });

  it.each([
    { title: 'Auto', folderMode: 'auto' },
    { title: 'Manual', folderId: 'manual-folder' },
  ])('fails closed when provisioning service is missing: %j', async body => {
    app = createApp({ appOrigin: origin, auth, uploads });
    const response = await post(body, randomUUID()).expect(503);
    expect(response.body.error).toMatchObject({ code: 'DRIVE_UNAVAILABLE', retryable: true });
    expectNoEffects();
  });
});

describe('account-aware share creation API', () => {
  function account(isDefault = false) {
    db.connection.prepare(`INSERT OR IGNORE INTO google_oauth_client
      (id,client_id,secret_ciphertext,secret_iv,secret_tag,key_version,updated_at)
      VALUES (1,'client','test-ciphertext','test-iv','test-tag',1,?)`).run(new Date().toISOString());
    const id = randomUUID();
    db.connection.prepare(`INSERT INTO google_accounts
      (id,email,display_name,permission_id,oauth_client_id,root_folder_id,root_folder_request_id,
       token_ciphertext,token_iv,token_tag,key_version,status,is_default,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,1,'active',?,?,?)`).run(id, `${id}@example.test`, 'Test', id, 'client', `root-${id}`,
      randomUUID(), 'secret-token-ciphertext', 'secret-iv', 'secret-tag', Number(isDefault), new Date().toISOString(), new Date().toISOString());
    return id;
  }

  it('creates with the default or explicit account and projects account metadata on every admin response', async () => {
    const defaultId = account(true);
    const explicitId = account();
    const forAccount = vi.fn(() => drive);
    creation = new ShareCreationService({ store, registry: { forAccount }, rootFolderId: 'configured-root', instanceId: 'test-instance' });
    app = createApp({ appOrigin: origin, auth, uploads, shareCreation: creation });
    const body = { title: 'Default', folderMode: 'auto' };
    const key = randomUUID();
    const first = await post(body, key).expect(201);
    expect(first.body).toMatchObject({ accountId: defaultId, accountEmail: `${defaultId}@example.test` });
    expect(forAccount).toHaveBeenCalledWith(defaultId, 'create');
    expect(drive.createFolder).toHaveBeenLastCalledWith(expect.objectContaining({ parentFolderId: `root-${defaultId}` }));
    const second = await post({ ...body, title: 'Explicit', accountId: explicitId }, randomUUID()).expect(201);
    expect(second.body).toMatchObject({ accountId: explicitId, accountEmail: `${explicitId}@example.test` });
    expect(forAccount).toHaveBeenLastCalledWith(explicitId, 'create');
    expect((await post({ ...body, accountId: explicitId }, key).expect(409)).body.error.code).toBe('CONFLICT');
    const list = await request(app).get(path).set('Cookie', cookie).expect(200);
    expect(list.body.shares).toEqual(expect.arrayContaining([first.body, second.body]));
    const patched = await request(app).patch(`${path}/${first.body.id}`).set('Origin', origin).set('Cookie', cookie)
      .set('X-CSRF-Token', csrf).send({ title: 'Renamed' }).expect(200);
    expect(patched.body).toMatchObject({ accountId: defaultId, accountEmail: `${defaultId}@example.test` });
    expect(JSON.stringify([first.body, second.body, list.body, patched.body])).not.toMatch(/secret-|token_|oauth_client/);
    const sender = await request(app).get(`/api/shares/${first.body.slug}`).expect(200);
    expect(Object.keys(sender.body).sort()).toEqual(['active', 'createdAt', 'expiresAt', 'id', 'maxFileBytes', 'requiresPasscode', 'slug', 'title']);
  });

  it('keeps unkeyed manual env selection despite a DB default and rejects manual DB account injection', async () => {
    const id = account(true);
    const legacy = await post({ title: 'Legacy', folderId: 'manual-folder' }).expect(201);
    expect(legacy.body).toMatchObject({ accountId: 'env', accountEmail: null });
    await post({ title: 'Manual DB', folderId: 'manual-folder', accountId: id }).expect(400);
    await post({ title: 'Manual env', folderId: 'manual-folder', accountId: 'env' }).expect(201);
    expect(drive.checkFolderAccess).toHaveBeenCalledTimes(2);
    expect(db.listShares()).toHaveLength(2);
  });

  it('returns an allowlisted auth error without publishing when an account is deleted during Google creation', async () => {
    const id = account();
    creation = new ShareCreationService({ store, registry: { forAccount: () => drive }, instanceId: 'test-instance' });
    app = createApp({ appOrigin: origin, auth, uploads, shareCreation: creation });
    drive.createFolder.mockImplementationOnce(async input => {
      db.connection.prepare("UPDATE google_accounts SET status='deleted',token_ciphertext=NULL,token_iv=NULL,token_tag=NULL,key_version=NULL WHERE id=?").run(id);
      return { folderId: input.folderId };
    });
    const key = randomUUID();
    const response = await post({ title: 'Race', folderMode: 'auto', accountId: id }, key).expect(503);
    expect(response.body.error.code).toBe('DRIVE_AUTH_UNAVAILABLE');
    expect(db.listShares()).toEqual([]);
    expect(store.get(key)).toMatchObject({ account_id: id, state: 'pending', folder_id: 'allocated-child', lease_token: null });
    expect(drive.generateFileId).toHaveBeenCalledOnce();
  });

  it.each(['disabled', 'needs_reauth', 'provisioning', 'deleted'])('rejects new shares for a %s account before allocation', async status => {
    const id = account();
    db.connection.prepare('UPDATE google_accounts SET status = ?, disabled = ? WHERE id = ?')
      .run(status === 'disabled' ? 'active' : status, Number(status === 'disabled'), id);
    const response = await post({ title: 'Blocked', folderMode: 'auto', accountId: id }, randomUUID()).expect(503);
    expect(response.body.error.code).toBe('DRIVE_AUTH_UNAVAILABLE');
    expectNoEffects();
  });
});

describe('share creation trust boundary', () => {
  it('rejects guest/member, foreign/missing Origin and invalid CSRF before allocation', async () => {
    const body = { title: 'Auto', folderMode: 'auto' };
    await request(app).post(path).set('Origin', origin).send(body).expect(401);
    const share = db.createShare({ title: 'Existing', folder_id: 'existing-folder', slug: 'existing' });
    const member = (await auth.unlockShare(share.slug, ''))!;
    await request(app).post(path).set('Origin', origin).set('Cookie', `${SHARE_COOKIE}=${member.token}`)
      .set('X-CSRF-Token', member.csrfToken).send(body).expect(401);
    db.deleteShare(share.id);
    for (const supplied of [undefined, 'https://attacker.example']) {
      const call = request(app).post(path).set('Cookie', cookie).set('X-CSRF-Token', csrf);
      if (supplied) call.set('Origin', supplied);
      await call.send(body).expect(403);
    }
    await request(app).post(path).set('Origin', origin).set('Cookie', cookie).send(body).expect(403);
    await request(app).post(path).set('Origin', origin).set('Cookie', cookie).set('X-CSRF-Token', 'wrong').send(body).expect(403);
    expectNoEffects();
  });

  it.each([
    { title: 'Auto', folderMode: 'auto', folderId: 'injected' },
    { title: 'Auto', folderMode: 'auto', folderId: null },
    { title: 'Auto', folderMode: 'auto', parentId: 'injected' },
    { title: 'Manual', folderMode: 'manual' },
    { title: 'Missing mode and ID' },
    { title: 'Bad mode', folderMode: 'unknown', folderId: 'manual-folder' },
    { title: 'URL', folderId: 'https://drive.google.com/drive/folders/id' },
    { title: 'Too long ID', folderId: 'x'.repeat(201) },
    { title: 'Invalid\u0000title', folderId: 'manual-folder' },
    { title: '../path', folderMode: 'auto' },
    { title: '..', folderMode: 'auto' },
    { title: 'a\\b', folderMode: 'auto' },
    { title: 'Bad PIN', folderId: 'manual-folder', passcode: 'bad' },
    { title: 'Bad max', folderId: 'manual-folder', maxFileBytes: -1 },
    { title: 'Bad expiry', folderId: 'manual-folder', expiresAt: 'invalid' },
  ])('rejects invalid schema before effects: %j', async body => {
    expect((await post(body, randomUUID()).expect(400)).body.error.code).toBe('INVALID_REQUEST');
    expectNoEffects();
  });

  it.each([undefined, '', 'bad-key', [randomUUID(), randomUUID()]])('rejects missing/malformed/array auto key %j', async key => {
    await post({ title: 'Auto', folderMode: 'auto' }, key).expect(400);
    expectNoEffects();
  });

  it('rejects duplicate header names even when a single value might be selected by HTTP parsing', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
      const body = JSON.stringify({ title: 'Auto', folderMode: 'auto' });
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const call = httpRequest({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method: 'POST',
          headers: ['Origin', origin, 'Cookie', cookie, 'X-CSRF-Token', csrf, 'Content-Type', 'application/json',
            'Content-Length', String(Buffer.byteLength(body)), 'Idempotency-Key', randomUUID(), 'idempotency-key', randomUUID()] }, response => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        });
        call.on('error', reject);
        call.end(body);
      });
      expect(status).toBe(400);
      expectNoEffects();
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  });

  it('rejects an invalid manual key instead of falling back to legacy', async () => {
    await post({ title: 'Manual', folderId: 'manual-folder' }, 'bad').expect(400);
    expectNoEffects();
  });

  it('enforces the 16KiB metadata limit before side effects', async () => {
    const response = await post({ title: 'x'.repeat(17 * 1024), folderMode: 'auto' }, randomUUID()).expect(413);
    expect(response.headers['cache-control']).toBe('no-store');
    expectNoEffects();
  });

  it('limits creation to five requests per minute without allocating a sixth', async () => {
    for (let i = 0; i < 5; i++) await post({ title: `Manual ${i}`, folderId: 'manual-folder' }).expect(201);
    const limited = await post({ title: 'Sixth', folderId: 'manual-folder' }).expect(429);
    expect(limited.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterMs: expect.any(Number) });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(db.listShares()).toHaveLength(5);
    expect(drive.checkFolderAccess).toHaveBeenCalledTimes(5);
  });
});

describe('share creation conflicts and safe failures', () => {
  it('returns retryable conflict with the existing envelope while the key is leased', async () => {
    const key = randomUUID();
    store.reserve({ idempotency_key: key, folder_mode: 'auto', title: 'Busy', parent_folder_id: 'configured-root' });
    store.claim(key);
    const response = await post({ title: 'Busy', folderMode: 'auto' }, key).expect(409);
    expect(response.body.error).toEqual({ code: 'CONFLICT', message: 'Request rejected', retryable: true,
      retryAfterMs: 2000, requestId: expect.any(String) });
    expect(response.headers['retry-after']).toBe('2');
    expect(drive.generateFileId).not.toHaveBeenCalled();
  });

  it('returns nonretryable conflict on changed creation payload and deleted-share replay', async () => {
    const key = randomUUID();
    const body = { title: 'Original', folderMode: 'auto' };
    const created = await post(body, key).expect(201);
    const mismatch = await post({ ...body, title: 'Different' }, key).expect(409);
    expect(mismatch.body.error).toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(mismatch.body.error.retryAfterMs).toBeUndefined();
    expect(mismatch.headers['retry-after']).toBeUndefined();
    db.updateShare(created.body.id, { title: 'Renamed', active: false });
    expect((await post(body, key).expect(201)).body).toMatchObject({ id: created.body.id, title: 'Renamed', active: false });
    db.deleteShare(created.body.id);
    expect((await post(body, key).expect(409)).body.error).toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['FOLDER_MISMATCH', false, 409, 'CONFLICT'],
    ['DRIVE_UNAVAILABLE', true, 503, 'DRIVE_UNAVAILABLE'],
    ['DRIVE_UNAVAILABLE', false, 503, 'DRIVE_UNAVAILABLE'],
    ['DRIVE_AUTH_UNAVAILABLE', false, 503, 'DRIVE_AUTH_UNAVAILABLE'],
    ['DRIVE_QUOTA_EXCEEDED', false, 503, 'DRIVE_QUOTA_EXCEEDED'],
    ['INVALID_FOLDER', false, 400, 'DRIVE_UNAVAILABLE'],
  ] as const)('maps %s (retryable %s) without exposing upstream metadata', async (code, retryable, status, expectedCode) => {
    drive.createFolder.mockRejectedValue(new GoogleDriveError(code, retryable));
    const response = await post({ title: 'Auto', folderMode: 'auto' }, randomUUID()).expect(status);
    expect(response.body.error).toMatchObject({ code: expectedCode, retryable });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['retry-after']).toBe(retryable ? '2' : undefined);
    expect(response.text).not.toContain('allocated-child');
    expect(response.text).not.toContain('configured-root');
    expect(db.listShares()).toEqual([]);
  });

  it('recovers a transient Drive failure using the same key and saved child ID', async () => {
    const key = randomUUID();
    const body = { title: 'Retry', folderMode: 'auto' };
    drive.createFolder.mockRejectedValueOnce(new GoogleDriveError('DRIVE_UNAVAILABLE', true));
    await post(body, key).expect(503);
    expect(db.listShares()).toEqual([]);
    expect(store.get(key)).toMatchObject({ state: 'pending', folder_id: 'allocated-child', lease_token: null });
    const recovered = await post(body, key).expect(201);
    expect(recovered.body.folderId).toBe('allocated-child');
    expect(drive.generateFileId).toHaveBeenCalledTimes(1);
    expect(drive.createFolder.mock.calls[1]).toEqual(drive.createFolder.mock.calls[0]);
    expect(db.listShares()).toHaveLength(1);
  });

  it('rejects a changed PIN with a nonretryable conflict before another Drive call', async () => {
    const key = randomUUID();
    const body = { title: 'PIN protected', folderMode: 'auto', passcode: '1234' };
    await post(body, key).expect(201);
    const response = await post({ ...body, passcode: '5678' }, key).expect(409);
    expect(response.body.error).toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(drive.createFolder).toHaveBeenCalledTimes(1);
  });

  it('maps a transient DB failure to retryable unavailable without a Drive allocation', async () => {
    vi.spyOn(store, 'reserve').mockImplementation(() => { throw new Error('private DB failure'); });
    const response = await post({ title: 'Auto', folderMode: 'auto' }, randomUUID()).expect(503);
    expect(response.body.error).toMatchObject({ code: 'DRIVE_UNAVAILABLE', retryable: true });
    expect(response.text).not.toContain('private DB failure');
    expectNoEffects();
  });
});

import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COOKIE, AuthService } from '../server/auth.js';
import { UploaderDatabase } from '../server/db.js';
import { DRIVE_STATUS_FRESH_MS, DriveStatusCache } from '../server/drive-status.js';
import { createGoogleAccountsRouter, createGoogleCallbackRouter } from '../server/google-accounts.js';
import { GoogleAccountProvisioningService } from '../server/google-account-provisioning.js';
import { GoogleAccountsStore } from '../server/google-accounts-store.js';
import { GOOGLE_DRIVE_SCOPE, GOOGLE_OAUTH_CLEAR_COOKIE, GoogleOAuthService } from '../server/google-oauth.js';
import { GoogleDriveError } from '../server/google.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { originGuard } from '../server/security.js';
import { ShareCreationStore } from '../server/share-creation-store.js';
import { ShareCreationService } from '../server/share-creation.js';
import { googleAccountDtoSchema, googleClientResponseSchema } from '../shared/contracts.js';
import type { GoogleAccountDto } from '../shared/contracts.js';

const origin = 'https://app.test';
const base = '/api/admin/google';
const password = 'a long admin password for testing';
const databases: UploaderDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
async function setup(env = false) {
  const db = new UploaderDatabase(); databases.push(db);
  const store = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 3)]]), 1), {
    envAccountConfigured: env, ...(env ? { envWebClient: { clientId: 'env-client', clientSecret: 'private-env-secret' } } : {}),
  });
  if (!env) store.saveClient({ clientId: 'web-client', clientSecret: 'private-client-secret' });
  const auth = new AuthService({ shares: db, adminPassword: password, sessionPepper: 'a test pepper with at least thirty two bytes', maxSessions: 1 });
  const session = (await auth.loginAdmin(password))!;
  const headers = { Origin: origin, Cookie: `${ADMIN_COOKIE}=${session.token}`, 'X-CSRF-Token': session.csrfToken };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ scope: GOOGLE_DRIVE_SCOPE,
    refresh_token: 'private-refresh', access_token: 'private-access', token_type: 'Bearer' }));
  const connect = vi.fn(async () => store.upsertAccount({ email: 'person@example.test', displayName: 'Person',
    permissionId: 'callback-person', oauthClientId: 'web-client', refreshToken: 'private-refresh', rootFolderId: 'root' }));
  const oauth = new GoogleOAuthService(store, { connect }, { appOrigin: origin, fetch: fetcher });
  const drive = { checkFolderAccess: vi.fn(async () => ({ folderId: 'root', ownerPermissionId: 'person', storageQuota: {} })), getAboutUser: vi.fn(async () => ({
    user: { emailAddress: 'person@example.test', displayName: 'Person', permissionId: 'person' },
    storageQuota: { limit: null, usage: '9007199254740993' } as NonNullable<GoogleAccountDto['quota']>,
  })) };
  const forAccount = vi.fn(() => ({ ...drive,
    generateFileId: vi.fn(async () => 'file'), createFolder: vi.fn(async () => ({ folderId: 'folder' })),
    createAppRootFolder: vi.fn(async () => ({ folderId: 'root' })), createResumableUploadSession: vi.fn(async () => ({ uploadUrl: 'unused', fileId: 'file' })),
    verifyFile: vi.fn(async () => { throw new Error('unused'); }),
  }));
  const envDto: GoogleAccountDto = { id: 'env', email: 'env@example.test', displayName: 'Environment', status: 'active',
    isDefault: true, rootFolderId: 'env-root', shareCount: 2, quota: null };
  let now = Date.parse('2026-11-06T00:00:00Z');
  const driveStatus = new DriveStatusCache({ registry: { forAccount }, shares: db, clock: () => now,
    accounts: () => {
      const rows = store.listAccounts().map(dto => {
        const row = store.getAccount(dto.id)!;
        return { id: row.id, rootFolderId: row.root_folder_id, revision: row.updated_at, usable: row.status === 'active' };
      });
      if (env) rows.unshift({ id: 'env', rootFolderId: 'env-root', revision: 'env', usable: true });
      return rows;
    },
  });
  const app = express();
  app.use(base, createGoogleCallbackRouter(oauth));
  app.use('/api', originGuard(origin));
  app.use(base, createGoogleAccountsRouter({ auth, store, oauth, registry: { forAccount }, driveStatus, appOrigin: origin,
    fetch: fetcher, ...(env ? { envAccount: () => envDto } : {}) }));
  const active = () => {
    const row = store.upsertAccount({ email: 'person@example.test', displayName: 'Person', permissionId: randomUUID(),
      oauthClientId: env ? 'env-client' : 'web-client', refreshToken: 'private-refresh', rootFolderId: 'root' });
    return store.activateAccount(row.id, row.updated_at);
  };
  return { app, db, auth, store, session, headers, fetcher, connect, oauth, drive, forAccount, active, driveStatus,
    advance: (ms: number) => { now += ms; } };
}

describe('admin Google API', () => {
  it.each(['unclaimed', 'released', 'expired'])('allows DELETE for a %s pending creation without changing its snapshot', async state => {
    const { app, db, store, headers, fetcher, active } = await setup();
    const account = active();
    const creations = new ShareCreationStore(db, state === 'expired' ? () => new Date('2000-01-01T00:00:00Z') : undefined);
    const key = randomUUID();
    creations.reserve({ idempotency_key: key, folder_mode: 'auto', title: 'Pending', account_id: account.id });
    if (state !== 'unclaimed') {
      const claimed = creations.claim(key)!;
      if (state === 'released') creations.release(key, claimed.lease_token!);
    }
    const snapshot = creations.get(key);
    const response = await request(app).delete(`${base}/accounts/${account.id}`).set(headers).send({}).expect(200);
    expect(response.body).toEqual({ revoked: true });
    expect(store.getAccount(account.id)?.status).toBe('deleted');
    expect(creations.get(key)).toEqual(snapshot);
    expect(db.listShares()).toEqual([]);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('allows DELETE after failed link creation releases its lease and refuses completion after deletion', async () => {
    const { app, db, store, headers, active } = await setup();
    const account = active();
    const creations = new ShareCreationStore(db, undefined, () => store.getClientId());
    const drive = { checkFolderAccess: vi.fn(), generateFileId: vi.fn(async () => 'saved-child'),
      createFolder: vi.fn(async () => { throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE'); }) };
    const creator = new ShareCreationService({ store: creations, registry: { forAccount: () => drive }, instanceId: 'test' });
    const key = randomUUID();
    await expect(creator.create({ title: 'Failed', folderMode: 'auto', accountId: account.id }, key)).rejects.toThrow('DRIVE_AUTH_UNAVAILABLE');
    const snapshot = creations.get(key);
    expect(snapshot).toMatchObject({ state: 'pending', lease_token: null, lease_expires_at: null, folder_id: 'saved-child' });
    await request(app).delete(`${base}/accounts/${account.id}`).set(headers).send({}).expect(200);
    expect(store.getAccount(account.id)?.status).toBe('deleted');
    expect(creations.get(key)).toEqual(snapshot);
    const retry = creations.claim(key)!;
    expect(() => creations.complete(key, retry.lease_token!)).toThrow('DRIVE_AUTH_UNAVAILABLE');
    expect(db.listShares()).toEqual([]);
    expect(drive.createFolder).toHaveBeenCalledOnce();
  });

  it('blocks DELETE while createFolder is waiting, then completes on the original account', async () => {
    const { app, db, store, headers, fetcher, active } = await setup();
    const account = active();
    const creations = new ShareCreationStore(db);
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const drive = { checkFolderAccess: vi.fn(), generateFileId: vi.fn(async () => 'saved-child'),
      createFolder: vi.fn(async () => { await waiting; return { folderId: 'saved-child' }; }) };
    const creator = new ShareCreationService({ store: creations, registry: { forAccount: () => drive }, instanceId: 'test' });
    const key = randomUUID();
    const creating = creator.create({ title: 'Pending', folderMode: 'auto', accountId: account.id }, key);
    await vi.waitFor(() => expect(drive.createFolder).toHaveBeenCalledOnce());
    const response = await request(app).delete(`${base}/accounts/${account.id}`).set(headers).send({}).expect(409);
    expect(response.body.error.code).toBe('ACCOUNT_IN_USE');
    expect(db.listShares()).toEqual([]);
    expect(store.getAccount(account.id)?.status).toBe('active');
    expect(fetcher).not.toHaveBeenCalled();
    release();
    expect(await creating).toMatchObject({ account_id: account.id, folder_id: 'saved-child' });
    expect(db.listShares()).toHaveLength(1);
  });

  it('requires admin, same origin and CSRF, and never accepts share authority', async () => {
    const { app, headers, auth, db } = await setup();
    expect((await request(app).get(`${base}/accounts`)).status).toBe(401);
    const noCsrf = { Origin: origin, Cookie: headers.Cookie };
    expect((await request(app).post(`${base}/connect`).set(noCsrf).send({})).status).toBe(403);
    expect((await request(app).post(`${base}/connect`).set({ ...headers, Origin: 'https://evil.test' }).send({})).status).toBe(403);
    auth.revoke(headers.Cookie.split('=')[1]);
    const share = db.createShare({ title: 'Share', folder_id: 'folder' });
    const sender = (await auth.unlockShare(share.slug, 'unused'))!;
    expect((await request(app).get(`${base}/accounts`).set('Cookie', `${ADMIN_COOKIE}=${sender.token}`)).status).toBe(401);
  });

  it('uses verify-only reauthentication, bounded exact input, and safe client projections', async () => {
    const { app, headers, auth, session, store, active } = await setup();
    const account = active();
    const get = await request(app).get(`${base}/client`).set(headers);
    expect(googleClientResponseSchema.parse(get.body)).toMatchObject({ source: 'db', clientIdHint: 'web-cl…' });
    const input = { currentPassword: password, clientId: 'new-client', clientSecret: 'private-new-secret' };
    expect((await request(app).put(`${base}/client`).set(headers).send({ ...input, currentPassword: 'incorrect' })).status).toBe(401);
    expect((await request(app).put(`${base}/client`).set(headers).send({ clientId: 'new-client', clientSecret: 'secret' })).status).toBe(400);
    expect((await request(app).put(`${base}/client`).set(headers).send(input)).status).toBe(200);
    expect(store.getAccount(account.id)?.status).toBe('needs_reauth');
    // maxSessions=1: a hidden loginAdmin() here would throw rather than succeeding.
    expect(auth.authenticate(session.token, 'admin')).toBeDefined();
    expect(await auth.verifyAdminPassword(password)).toBe(true);
    expect(await auth.verifyAdminPassword('x'.repeat(1025))).toBe(false);
    const dto = JSON.stringify((await request(app).get(`${base}/client`).set(headers)).body);
    expect(dto).not.toContain('private-');
    expect(dto).not.toContain('clientSecret');
  });

  it('parses only Web client JSON, warns for missing redirect, and honors env precedence', async () => {
    const { app, headers } = await setup();
    const save = (json: string) => request(app).put(`${base}/client`).set(headers).send({ currentPassword: password, json });
    const desktop = await save(JSON.stringify({ installed: { client_id: 'desktop', client_secret: 'private' } }));
    expect(desktop.status).toBe(400);
    expect(desktop.body.error.code).toBe('OAUTH_CLIENT_NOT_WEB');
    const response = await save(JSON.stringify({ web: { client_id: 'web-client', client_secret: 'private', redirect_uris: ['https://other.test/callback'] } }));
    expect(response.body.warnings).toEqual(['REDIRECT_URI_MISSING']);
    const env = await setup(true);
    const blocked = await request(env.app).put(`${base}/client`).set(env.headers).send({ currentPassword: password, clientId: 'new', clientSecret: 'private' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('OAUTH_CLIENT_FROM_ENV');
    expect(JSON.stringify(blocked.body)).not.toContain('private');
  });

  it('caps bodies/media types, rejects unknown fields, and limits password and connect attempts', async () => {
    const { app, headers } = await setup();
    expect((await request(app).put(`${base}/client`).set(headers).send('text')).status).toBe(415);
    expect((await request(app).put(`${base}/client`).set(headers).send({ currentPassword: password, json: 'x'.repeat(17000) })).status).toBe(413);
    expect((await request(app).post(`${base}/connect`).set(headers).send({ token: 'private' })).status).toBe(400);
    for (let i = 0; i < 5; i++) {
      expect((await request(app).put(`${base}/client`).set(headers).send({ currentPassword: 'wrong', clientId: 'web', clientSecret: 'private' })).status).toBe(401);
    }
    const limited = await request(app).put(`${base}/client`).set(headers).send({ currentPassword: password, clientId: 'web', clientSecret: 'private' });
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    // One invalid connect already spent a token; four more consume the remaining attempts.
    for (let i = 0; i < 4; i++) expect((await request(app).post(`${base}/connect`).set(headers).send({})).status).toBe(200);
    expect((await request(app).post(`${base}/connect`).set(headers).send({})).status).toBe(429);
  });

  it('connects with a Lax cookie; callback is GET-only, independent of admin/origin, fixed and clears cookies', async () => {
    const { app, headers, fetcher, connect } = await setup();
    const start = await request(app).post(`${base}/connect`).set(headers).send({});
    const cookie = start.headers['set-cookie'][0].split(';')[0];
    expect(start.headers['set-cookie'][0]).toContain('SameSite=Lax');
    const state = new URL(start.body.authUrl).searchParams.get('state');
    const path = `${base}/callback?state=${state}&code=private-code`;
    expect((await request(app).head(path).set('Sec-Fetch-Site', 'cross-site').set('Cookie', cookie)).status).toBe(403);
    const result = await request(app).get(path).set('Sec-Fetch-Site', 'cross-site').set('Cookie', cookie);
    expect(result.status).toBe(303);
    expect(result.headers.location).toBe('/admin?google=connected');
    expect(result.headers['set-cookie']).toEqual([GOOGLE_OAUTH_CLEAR_COOKIE]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    const replay = await request(app).get(path).set('Cookie', cookie);
    expect(replay.headers.location).toBe('/admin?google=error&code=OAUTH_STATE_INVALID');
    for (const suffix of ['?state=bad&code=private', '?code=x&redirect=https://evil.test', `?${'x'.repeat(8193)}`]) {
      const invalid = await request(app).get(`${base}/callback${suffix}`);
      expect(invalid.status).toBe(303);
      expect(invalid.headers.location).toMatch(/^\/admin\?google=error&code=OAUTH_/u);
      expect(invalid.headers['set-cookie']).toEqual([GOOGLE_OAUTH_CLEAR_COOKIE]);
    }
    for (const path of [`${base}/callback/`, `${base}/CALLBACK`, '/api/admin/GOOGLE/callback', `${base}/accounts`]) {
      expect((await request(app).get(path).set('Sec-Fetch-Site', 'cross-site')).status).toBe(403);
    }
  });

  it('returns safe setup/account-limit errors and consumes denial/duplicate-cookie callbacks', async () => {
    const { app, headers, db, active, oauth, fetcher } = await setup();
    const denial = oauth.begin();
    const state = new URL(denial.authUrl).searchParams.get('state');
    const cookie = denial.setCookie.split(';')[0]!;
    const response = await request(app).get(`${base}/callback?state=${state}&error=access_denied&error_description=private`)
      .set('Cookie', cookie);
    expect(response.headers.location).toBe('/admin?google=error&code=OAUTH_DENIED');
    expect(response.headers['set-cookie']).toEqual([GOOGLE_OAUTH_CLEAR_COOKIE]);
    const duplicate = oauth.begin();
    const duplicateState = new URL(duplicate.authUrl).searchParams.get('state');
    const duplicateCookie = duplicate.setCookie.split(';')[0]!;
    const rejected = await request(app).get(`${base}/callback?state=${duplicateState}&code=private`)
      .set('Cookie', `${duplicateCookie}; ${duplicateCookie}`);
    expect(rejected.headers.location).toBe('/admin?google=error&code=OAUTH_STATE_INVALID');
    expect(fetcher).not.toHaveBeenCalled();
    for (let n = 0; n < 10; n++) active();
    const full = await request(app).post(`${base}/connect`).set(headers).send({});
    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe('ACCOUNT_LIMIT_REACHED');
    db.connection.prepare('DELETE FROM google_oauth_client').run();
    expect((await request(app).get(`${base}/client`).set(headers)).body.configured).toBe(false);
    const missing = await request(app).post(`${base}/connect`).set(headers).send({});
    expect(missing.body.error.code).toBe('OAUTH_CLIENT_NOT_CONFIGURED');
  });

  it('handles callback service failure without exposing messages or keeping the nonce', async () => {
    const app = express();
    app.use(base, createGoogleCallbackRouter({ callback: async () => { throw new Error('private-token'); } }));
    const response = await request(app).get(`${base}/callback?code=private`);
    expect(response.status).toBe(303);
    expect(response.headers.location).toBe('/admin?google=error&code=OAUTH_CALLBACK_INVALID');
    expect(response.headers['set-cookie']).toEqual([GOOGLE_OAUTH_CLEAR_COOKIE]);
  });

  it('lists explicit DTOs including env, checks root/quota, changes default and disables/enables', async () => {
    const { app, headers, store, active, forAccount, drive } = await setup(true);
    const a = active(), b = active();
    const list = await request(app).get(`${base}/accounts`).set(headers);
    expect(list.body.accounts).toHaveLength(3);
    for (const dto of list.body.accounts) googleAccountDtoSchema.parse(dto);
    expect(Object.keys(list.body.accounts[1]).sort()).toEqual(['id', 'email', 'displayName', 'status', 'isDefault', 'rootFolderId', 'shareCount', 'quota', 'health'].sort());
    const check = await request(app).post(`${base}/accounts/${a.id}/check`).set(headers).send({});
    expect(check.status).toBe(200);
    expect(check.body.quota).toEqual({ limit: null, usage: '9007199254740993' });
    expect(forAccount).toHaveBeenCalledWith(a.id, 'check');
    expect(drive.checkFolderAccess).toHaveBeenCalledWith('root');
    const patch = (id: string, body: unknown) => request(app).patch(`${base}/accounts/${id}`).set(headers).send(body as object);
    expect((await patch(a.id, { isDefault: true })).body.isDefault).toBe(true);
    expect((await patch(b.id, { isDefault: true })).body.isDefault).toBe(true);
    expect(store.getAccount(a.id)?.is_default).toBe(false);
    expect((await patch(b.id, { disabled: true })).body.status).toBe('disabled');
    expect((await patch(b.id, { isDefault: true })).status).toBe(503);
    expect((await patch(b.id, { disabled: false, isDefault: true })).body.status).toBe('active');
    expect((await patch('env', { isDefault: true })).body.isDefault).toBe(true);
    expect((await patch('env', { disabled: true })).status).toBe(400);
    expect((await patch('bad', { isDefault: true })).status).toBe(400);
    expect((await patch(randomUUID(), { isDefault: true })).status).toBe(404);
    drive.getAboutUser.mockRejectedValueOnce(new Error('private-token'));
    const failed = await request(app).post(`${base}/accounts/${a.id}/check`).set(headers).send({});
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('DRIVE_UNAVAILABLE');
    expect(JSON.stringify(failed.body)).not.toContain('private');
    const afterFailure = await request(app).get(`${base}/accounts`).set(headers);
    expect(afterFailure.body.accounts.find((dto: GoogleAccountDto) => dto.id === a.id).quota).toBeNull();
    forAccount.mockImplementationOnce(() => { throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE'); });
    expect((await request(app).post(`${base}/accounts/${a.id}/check`).set(headers).send({})).body.error.code).toBe('DRIVE_AUTH_UNAVAILABLE');
  });

  it('projects env identity from the health/quota about cache without extra Google calls', async () => {
    const { app, headers, driveStatus, drive, forAccount, advance } = await setup(true);
    const list = async () => {
      const response = await request(app).get(`${base}/accounts`).set(headers).expect(200);
      const dto = googleAccountDtoSchema.parse(response.body.accounts[0]);
      expect(JSON.stringify(response.body)).not.toMatch(/private-|permissionId|refreshToken|token_|clientSecret/u);
      return dto;
    };
    expect(await list()).toMatchObject({ id: 'env', email: null, displayName: '', quota: null });
    expect(forAccount).not.toHaveBeenCalled();
    await driveStatus.refresh();
    expect(drive.getAboutUser).toHaveBeenCalledOnce();
    expect(await list()).toMatchObject({ email: 'person@example.test', displayName: 'Person',
      health: { state: 'connected' }, quota: { limit: null, usage: '9007199254740993' } });
    await list();
    expect(drive.getAboutUser).toHaveBeenCalledOnce();
    expect(forAccount).toHaveBeenCalledOnce();
    // Returned projections are copies, not mutable cache objects.
    const identity = driveStatus.getIdentity('env')!;
    identity.email = 'changed@example.test';
    expect((await list()).email).toBe('person@example.test');
    advance(DRIVE_STATUS_FRESH_MS);
    expect(await list()).toMatchObject({ email: null, displayName: '', quota: null });
    expect(drive.getAboutUser).toHaveBeenCalledOnce();
    drive.getAboutUser.mockResolvedValueOnce({ user: { emailAddress: 'owner@example.test', displayName: 'Owner', permissionId: 'private-permission' },
      storageQuota: { limit: null, usage: '0' } });
    const check = await request(app).post(`${base}/accounts/env/check`).set(headers).send({}).expect(200);
    expect(check.body).toMatchObject({ email: 'owner@example.test', displayName: 'Owner' });
    expect((await list()).email).toBe('owner@example.test');
    expect(drive.getAboutUser).toHaveBeenCalledTimes(2);
    drive.getAboutUser.mockRejectedValueOnce(new Error('private-token'));
    await request(app).post(`${base}/accounts/env/check`).set(headers).send({}).expect(503);
    expect(await list()).toMatchObject({ email: null, displayName: '', quota: null });
    expect(drive.getAboutUser).toHaveBeenCalledTimes(3);
    await driveStatus.close();
  });

  it('lists cached DB quota without probing and check refreshes only the requested account before TTL expiry', async () => {
    const { app, headers, active, drive, forAccount, driveStatus, advance, store } = await setup();
    const a = active(), b = active();
    const list = () => request(app).get(`${base}/accounts`).set(headers);
    const cold = await list();
    expect(cold.status).toBe(200);
    expect(cold.body.accounts.map((dto: GoogleAccountDto) => dto.quota)).toEqual([null, null]);
    expect(forAccount).not.toHaveBeenCalled();
    await driveStatus.refresh();
    drive.getAboutUser.mockResolvedValue({ user: { emailAddress: 'person@example.test', displayName: 'Person', permissionId: 'person' },
      storageQuota: { limit: '90071992547409930', usage: '9007199254740994' } });
    const before = forAccount.mock.calls.length;
    const check = await request(app).post(`${base}/accounts/${a.id}/check`).set(headers).send({});
    expect(check.status).toBe(200);
    expect(forAccount.mock.calls.slice(before)).toEqual([[a.id, 'check']]);
    const warm = await list();
    const quota = (id: string) => warm.body.accounts.find((dto: GoogleAccountDto) => dto.id === id).quota;
    expect(quota(a.id)).toEqual({ limit: '90071992547409930', usage: '9007199254740994' });
    expect(quota(b.id)).toEqual({ limit: null, usage: '9007199254740993' });
    for (const dto of warm.body.accounts) googleAccountDtoSchema.parse(dto);
    expect(JSON.stringify(warm.body)).not.toMatch(/private-|token_|clientSecret|refreshToken/u);
    await list();
    expect(forAccount).toHaveBeenCalledTimes(before + 1);
    store.updateAccount(b.id, { disabled: true });
    const disabled = (await list()).body.accounts.find((dto: GoogleAccountDto) => dto.id === b.id);
    expect(disabled).toMatchObject({ status: 'disabled', quota: null });
    advance(DRIVE_STATUS_FRESH_MS);
    expect((await list()).body.accounts.every((dto: GoogleAccountDto) => dto.quota === null)).toBe(true);
    expect(forAccount).toHaveBeenCalledTimes(before + 1);
    await driveStatus.close();
  });

  it('lists isolated cached health with allowlisted errors, revision/TTL expiry and no probes', async () => {
    const { app, headers, active, drive, driveStatus, forAccount, store, advance } = await setup(true);
    const a = active(), b = active();
    const list = async () => (await request(app).get(`${base}/accounts`).set(headers)).body.accounts as GoogleAccountDto[];
    expect((await list()).every(dto => dto.health?.state === 'unknown')).toBe(true);
    expect(forAccount).not.toHaveBeenCalled();
    await driveStatus.refreshAccount(b.id);
    for (const [error, code] of [[new Error('private-upstream-token'), 'DRIVE_UNAVAILABLE'],
      [new GoogleDriveError('DRIVE_QUOTA_EXCEEDED'), 'DRIVE_QUOTA_EXCEEDED'],
      [new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE'), 'DRIVE_AUTH_UNAVAILABLE']] as const) {
      drive.checkFolderAccess.mockRejectedValueOnce(error);
      await expect(driveStatus.refreshAccount(a.id)).rejects.toThrow(code);
      const before = forAccount.mock.calls.length;
      const rows = await list();
      expect(rows.find(dto => dto.id === a.id)).toMatchObject({ status: 'active', health: { state: 'error', errorCode: code } });
      expect(rows.find(dto => dto.id === b.id)?.health).toEqual({ state: 'connected' });
      expect(rows.find(dto => dto.id === 'env')?.health).toEqual({ state: 'unknown' });
      expect(JSON.stringify(rows)).not.toMatch(/private-|token_|refreshToken|clientSecret/u);
      expect(forAccount).toHaveBeenCalledTimes(before);
    }
    store.updateAccount(a.id, { disabled: true });
    expect((await list()).find(dto => dto.id === a.id)).toMatchObject({ status: 'disabled', health: { state: 'unknown' } });
    advance(DRIVE_STATUS_FRESH_MS);
    expect((await list()).find(dto => dto.id === b.id)?.health).toEqual({ state: 'unknown' });
  });

  it('seeds new and reconnected accounts from the existing about result without extra Google calls', async () => {
    const { app, headers, store, drive, driveStatus, forAccount, advance } = await setup();
    const generateFileId = vi.fn(async () => 'root');
    const createAppRootFolder = vi.fn(async () => ({ folderId: 'root' }));
    const provisioning = new GoogleAccountProvisioningService(store, { instanceId: 'test',
      createDrive: () => ({ getAboutUser: drive.getAboutUser, generateFileId, createAppRootFolder }) });
    const connect = () => provisioning.connect(store.getClient()!, 'private-refresh');
    const first = await connect();
    const list = async () => (await request(app).get(`${base}/accounts`).set(headers)).body.accounts as GoogleAccountDto[];
    expect((await list())[0]).toMatchObject({ id: first.id, health: { state: 'connected' }, quota: { limit: null, usage: '9007199254740993' } });
    expect(driveStatus.isReady()).toBe(true);
    store.markNeedsReauth(first.id, first.updated_at);
    advance(1);
    const again = await connect();
    expect(again.id).toBe(first.id);
    expect((await list())[0]).toMatchObject({ status: 'active', health: { state: 'connected' }, quota: { limit: null, usage: '9007199254740993' } });
    expect(generateFileId).toHaveBeenCalledTimes(1);
    expect(createAppRootFolder).toHaveBeenCalledTimes(1);
    expect(drive.getAboutUser).toHaveBeenCalledTimes(2);
    expect(drive.checkFolderAccess).not.toHaveBeenCalled();
    expect(forAccount).not.toHaveBeenCalled();
    advance(DRIVE_STATUS_FRESH_MS);
    expect((await list())[0]).toMatchObject({ health: { state: 'unknown' }, quota: null });
  });

  it('rejects non-allowlisted health fields and codes at the DTO boundary', async () => {
    const { app, headers, active } = await setup(); active();
    const dto = (await request(app).get(`${base}/accounts`).set(headers)).body.accounts[0];
    for (const health of [{ state: 'error', errorCode: 'private-upstream' }, { state: 'error', message: 'private' },
      { state: 'connected', errorCode: 'DRIVE_UNAVAILABLE' }, { state: 'disabled' }, { state: 'error', refreshToken: 'private' }]) {
      expect(googleAccountDtoSchema.safeParse({ ...dto, health }).success).toBe(false);
    }
  });

  it('blocks shares and every unfinished upload; purges locally before best-effort revoke and preserves history', async () => {
    const { app, db, store, headers, active, fetcher } = await setup();
    const a = active();
    const share = db.createShare({ title: 'Share', folder_id: 'folder', active: false });
    db.connection.prepare('UPDATE shares SET account_id=? WHERE id=?').run(a.id, share.id);
    const remove = () => request(app).delete(`${base}/accounts/${a.id}`).set(headers).send({});
    const blocked = await remove();
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('ACCOUNT_IN_USE');
    db.connection.prepare('UPDATE shares SET account_id=NULL,active=1 WHERE id=?').run(share.id);
    const upload = db.createUpload({ share_id: share.id, sender_id: randomUUID(), idempotency_key: randomUUID(), uploader_name: 'Sender', file_name: 'f.png', file_size: 10, mime_type: 'image/png' });
    db.connection.prepare('UPDATE uploads SET account_id=? WHERE id=?').run(a.id, upload.id);
    for (const status of ['allocating', 'initiating', 'ready', 'verifying', 'retryable_error', 'cancel_requested']) {
      db.connection.prepare('UPDATE uploads SET status=? WHERE id=?').run(status, upload.id);
      expect((await remove()).status).toBe(409);
    }
    expect(fetcher).not.toHaveBeenCalled();
    db.connection.prepare("UPDATE uploads SET status='completed',reserved_bytes=0,completed_at=updated_at,google_offset=file_size,drive_file_id='file' WHERE id=?").run(upload.id);
    fetcher.mockImplementationOnce(async (url, init) => {
      expect(url).toBe('https://oauth2.googleapis.com/revoke');
      expect(init?.redirect).toBe('error');
      expect(init?.body).toBeInstanceOf(URLSearchParams);
      expect((init!.body as URLSearchParams).get('token')).toBe('private-refresh');
      expect(store.getAccount(a.id)?.status).toBe('deleted');
      throw new Error('private-upstream');
    });
    expect((await remove()).body).toEqual({ revoked: false });
    expect(db.getUpload(upload.id)?.account_id).toBe(a.id);
    expect(store.listAccounts()).toEqual([]);
    expect(db.connection.prepare('SELECT token_ciphertext,key_version FROM google_accounts WHERE id=?').get(a.id)).toEqual({ token_ciphertext: null, key_version: null });
    expect((await remove()).status).toBe(404);
    const b = active();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect((await request(app).delete(`${base}/accounts/${b.id}`).set(headers).send({})).body).toEqual({ revoked: true });
    expect((await request(app).delete(`${base}/accounts/env`).set(headers).send({})).status).toBe(400);
  });
});

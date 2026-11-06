import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ContractValidationError, ERROR_CODES, GOOGLE_CALLBACK_ERROR_CODES, MAX_GOOGLE_CLIENT_JSON_BYTES,
  apiErrorResponseSchema, changeShareAccountRequestSchema, changeShareAccountResponseSchema,
  connectGoogleAccountResponseSchema, deleteGoogleAccountResponseSchema, googleAccountDtoSchema,
  googleAccountIdSchema, googleCallbackErrorCodeSchema, googleClientResponseSchema,
  googleQuotaDtoSchema, googleWarningCodeSchema, googleWebClientJsonSchema,
  listGoogleAccountsResponseSchema, putGoogleClientRequestSchema, putGoogleClientResponseSchema,
  updateGoogleAccountRequestSchema,
} from '../shared/contracts.js';
import type {
  ApiContracts, GoogleAccountDto, GoogleClientResponse, PutGoogleClientResponse,
  ShareDto, CreateUploadRequest, MemberUploadRequest,
} from '../shared/contracts.js';

const id = '7d9e4bba-3f1d-46b1-a542-89a48948af42';
const account = {
  id, email: 'admin@example.com', displayName: 'Admin', status: 'active',
  isDefault: true, rootFolderId: 'root_123', shareCount: 2,
  quota: { limit: '18446744073709551615', usage: '9007199254740993' },
};
const client = { configured: true, source: 'db', clientIdHint: '12345…', redirectUri: 'https://gather.example/api/admin/google/callback' };
const credentials = { clientId: '123.apps.googleusercontent.com', clientSecret: 'fixture-secret' };
const password = ' current password ';
const web = { client_id: credentials.clientId, client_secret: credentials.clientSecret, redirect_uris: [client.redirectUri] };
const json = JSON.stringify({ web });
const put = { ...credentials, currentPassword: password };

describe('admin Google request boundaries', () => {
  it('accepts env and canonical UUID v4 only', () => {
    expect(googleAccountIdSchema.parse('env')).toBe('env');
    expect(googleAccountIdSchema.parse(id)).toBe(id);
    for (const value of [null, undefined, '', 'ENV', ' env', id.toUpperCase(), id.replace('-46b1-', '-16b1-'), 'unknown', 1, [id]]) {
      expect(googleAccountIdSchema.safeParse(value).success).toBe(false);
    }
  });
  it('requires CAS expectedAccountId, not the superseded transfer requestId', () => {
    for (const body of [{ accountId: id, expectedAccountId: 'env' }, { accountId: 'env', expectedAccountId: id }, { accountId: id, expectedAccountId: id }]) {
      const request: ApiContracts['POST /api/admin/shares/:id/account']['request'] = changeShareAccountRequestSchema.parse(body);
      expect(request).toEqual(body);
    }
    for (const body of [{ accountId: id }, { accountId: id, requestId: id }, { accountId: id, expectedAccountId: null }, { accountId: null, expectedAccountId: 'env' }, { accountId: id, expectedAccountId: 'env', folderId: 'injected' }]) {
      expect(changeShareAccountRequestSchema.safeParse(body).success).toBe(false);
    }
  });
  it('accepts bounded verbatim currentPassword and mutually exclusive client inputs', () => {
    expect(putGoogleClientRequestSchema.parse(put)).toEqual(put);
    expect(putGoogleClientRequestSchema.parse({ json, currentPassword: password })).toEqual({ json, currentPassword: password });
    expect(putGoogleClientRequestSchema.parse({ ...put, currentPassword: '\u0000' + '😀'.repeat(255) }).currentPassword).toHaveLength(511);
    expect(putGoogleClientRequestSchema.parse({ ...put, currentPassword: '😀'.repeat(256) }).currentPassword).toHaveLength(512);
    for (const currentPassword of ['', undefined, null, 1, 'a'.repeat(1025), '😀'.repeat(257)]) {
      expect(putGoogleClientRequestSchema.safeParse({ ...put, currentPassword }).success).toBe(false);
    }
    for (const body of [credentials, { currentPassword: password }, { ...put, json }, { json, currentPassword: password, clientId: undefined }, { ...put, extra: 'bad' }]) {
      expect(putGoogleClientRequestSchema.safeParse(body).success).toBe(false);
    }
    for (const field of ['clientId', 'clientSecret']) {
      for (const value of ['', null, undefined, [], ' secret', 'x\ny', 'x'.repeat(field === 'clientId' ? 257 : 1025)]) {
        expect(putGoogleClientRequestSchema.safeParse({ ...put, [field]: value }).success).toBe(false);
      }
    }
  });
  it('parses Google Web downloads, retaining redirect URIs for warning checks', () => {
    expect(googleWebClientJsonSchema.parse(json)).toEqual({ ...credentials, redirectUris: [client.redirectUri] });
    expect(googleWebClientJsonSchema.parse(JSON.stringify({ web: { ...web, project_id: 'project', auth_uri: 'https://accounts.google.com/o/oauth2/auth', token_uri: 'https://oauth2.googleapis.com/token', javascript_origins: [] } }))).toEqual({ ...credentials, redirectUris: [client.redirectUri] });
    expect(googleWebClientJsonSchema.parse(JSON.stringify({ web: { client_id: credentials.clientId, client_secret: credentials.clientSecret } }))).toEqual(credentials);
    expect(googleWebClientJsonSchema.parse(JSON.stringify({ web: { ...web, redirect_uris: [] } })).redirectUris).toEqual([]);
    const desktop = putGoogleClientRequestSchema.safeParse({ json: JSON.stringify({ installed: web }), currentPassword: password });
    expect(desktop.success).toBe(false);
    if (!desktop.success) expect(desktop.error.code).toBe('OAUTH_CLIENT_NOT_WEB');
  });
  it('bounds JSON before parsing and rejects malformed shapes and redirect arrays', () => {
    const padded = json + ' '.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES - new TextEncoder().encode(json).length);
    expect(googleWebClientJsonSchema.parse(padded).clientId).toBe(credentials.clientId);
    for (const value of [padded + ' ', json + '😀'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES / 4), '', '{', null, {}, 'null', '[]', '{}', JSON.stringify({ web: {}, installed: {} }), JSON.stringify({ web: { ...web, redirect_uris: 'https://example.com' } }), JSON.stringify({ web: { ...web, redirect_uris: Array(101).fill(client.redirectUri) } })]) {
      expect(googleWebClientJsonSchema.safeParse(value).success).toBe(false);
    }
    for (const uri of ['javascript:alert(1)', 'https://user:secret@example.com', 'https://example.com/#fragment', {}, null]) {
      expect(googleWebClientJsonSchema.safeParse(JSON.stringify({ web: { ...web, redirect_uris: [uri] } })).success).toBe(false);
    }
  });
  it('does not echo credentials or arbitrary property names through validation errors', () => {
    for (const body of [{ ...put, clientSecret: 'highly-sensitive\n' }, { ...put, 'highly-sensitive': 'bad' }, { currentPassword: password, json: '{highly-sensitive' }, { currentPassword: password, json: JSON.stringify({ web: { ...web, 'highly-sensitive': true } }) }]) {
      const result = putGoogleClientRequestSchema.safeParse(body);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toBeInstanceOf(ContractValidationError);
        expect(result.error.message).not.toContain('highly-sensitive');
        expect(JSON.stringify(result.error)).not.toContain('fixture-secret');
      }
    }
    expect(putGoogleClientRequestSchema.safeParse(Object.create(put)).success).toBe(false);
    expect(putGoogleClientRequestSchema.safeParse({ ...put, [Symbol('secret')]: true }).success).toBe(false);
    expect(putGoogleClientRequestSchema.safeParse(JSON.parse('{"__proto__":{},"currentPassword":"p"}')).success).toBe(false);
  });
  it('validates patch booleans and rejects disabled defaults', () => {
    for (const body of [{ disabled: true }, { disabled: false }, { isDefault: true }, { disabled: false, isDefault: true }]) {
      expect(updateGoogleAccountRequestSchema.parse(body)).toEqual(body);
    }
    for (const body of [{}, { isDefault: false }, { disabled: 1 }, { isDefault: true, disabled: true }, { status: 'active' }, { token: 'bad' }, { disabled: undefined }]) {
      expect(updateGoogleAccountRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('admin Google response allowlists', () => {
  it('preserves quota decimal precision and distinguishes unlimited/unknown from zero', () => {
    for (const quota of [account.quota, { limit: null, usage: null }, { limit: null, usage: '0' }, { limit: '0', usage: '0' }]) {
      expect(googleQuotaDtoSchema.parse(quota)).toEqual(quota);
    }
    for (const value of ['', '-1', '01', '1.2', '1e3', ' 1', '1'.repeat(21), 9007199254740992, Infinity, undefined]) {
      expect(googleQuotaDtoSchema.safeParse({ limit: value, usage: '0' }).success).toBe(false);
      expect(googleQuotaDtoSchema.safeParse({ limit: null, usage: value }).success).toBe(false);
    }
  });
  it('allows unknown email only for the virtual env account, not DB accounts', () => {
    const env = { ...account, id: 'env', email: null, displayName: '' };
    expect(googleAccountDtoSchema.parse(env)).toEqual(env);
    expect(listGoogleAccountsResponseSchema.parse({ accounts: [env] })).toEqual({ accounts: [env] });
    expect(googleAccountDtoSchema.safeParse({ ...account, email: null }).success).toBe(false);
    for (const email of [undefined, '', 1]) {
      expect(googleAccountDtoSchema.safeParse({ ...env, email }).success).toBe(false);
    }
    expect(googleAccountDtoSchema.safeParse({ ...env, refreshToken: 'private' }).success).toBe(false);
  });
  it('roundtrips account and client DTOs and never lists deleted accounts', () => {
    expect(googleAccountDtoSchema.parse(account)).toEqual(account);
    expect(googleAccountDtoSchema.parse({ ...account, id: 'env', quota: null })).toMatchObject({ id: 'env', quota: null });
    for (const status of ['provisioning', 'needs_reauth', 'disabled']) {
      expect(googleAccountDtoSchema.parse({ ...account, status, isDefault: false, rootFolderId: null })).toMatchObject({ status });
    }
    expect(googleAccountDtoSchema.safeParse({ ...account, status: 'deleted' }).success).toBe(false);
    expect(googleAccountDtoSchema.safeParse({ ...account, status: 'disabled' }).success).toBe(false);
    expect(listGoogleAccountsResponseSchema.parse({ accounts: [account] })).toEqual({ accounts: [account] });
    expect(listGoogleAccountsResponseSchema.safeParse({ accounts: [account, account] }).success).toBe(false);
    expect(listGoogleAccountsResponseSchema.safeParse({ accounts: [account, { ...account, id: 'env' }] }).success).toBe(false);
    expect(listGoogleAccountsResponseSchema.safeParse({ accounts: Array(12).fill(account) }).success).toBe(false);
    const ten = Array.from({ length: 10 }, (_, index) => ({ ...account, id: `${index.toString(16).padStart(8, '0')}-3f1d-46b1-a542-89a48948af42`, isDefault: false }));
    expect(listGoogleAccountsResponseSchema.parse({ accounts: [...ten, { ...account, id: 'env' }] }).accounts).toHaveLength(11);
    expect(listGoogleAccountsResponseSchema.safeParse({ accounts: [...ten, account] }).success).toBe(false);
    expect(googleClientResponseSchema.parse(client)).toEqual(client);
    expect(googleClientResponseSchema.parse({ ...client, configured: false, source: null, clientIdHint: null })).toMatchObject({ configured: false });
    expect(putGoogleClientResponseSchema.parse({ ...client, warnings: ['REDIRECT_URI_MISSING'] })).toEqual({ ...client, warnings: ['REDIRECT_URI_MISSING'] });
    expect(deleteGoogleAccountResponseSchema.parse({ revoked: false })).toEqual({ revoked: false });
    expect(deleteGoogleAccountResponseSchema.parse({ revoked: true })).toEqual({ revoked: true });
  });
  it('rejects invalid metadata and arbitrary warning/error codes', () => {
    for (const patch of [{ shareCount: -1 }, { shareCount: 0.1 }, { shareCount: '1' }, { status: 'error' }, { rootFolderId: 'https://drive.google.com/id' }, { email: null }, { quota: {} }]) {
      expect(googleAccountDtoSchema.safeParse({ ...account, ...patch }).success).toBe(false);
    }
    for (const patch of [{ source: 'file' }, { configured: false }, { source: null }, { clientIdHint: 'x'.repeat(33) }, { redirectUri: 'javascript:evil' }]) {
      expect(googleClientResponseSchema.safeParse({ ...client, ...patch }).success).toBe(false);
    }
    expect(googleWarningCodeSchema.safeParse('raw_google_message').success).toBe(false);
    expect(putGoogleClientResponseSchema.safeParse({ ...client, warnings: ['raw_google_message'] }).success).toBe(false);
    expect(deleteGoogleAccountResponseSchema.safeParse({ revoked: 'false' }).success).toBe(false);
    for (const code of GOOGLE_CALLBACK_ERROR_CODES) {
      expect(googleCallbackErrorCodeSchema.parse(code)).toBe(code);
      expect(ERROR_CODES).toContain(code);
    }
    for (const code of ['invalid_grant', 'secret-upstream-body', 'SHARE_ACCOUNT_CHANGED', undefined]) {
      expect(googleCallbackErrorCodeSchema.safeParse(code).success).toBe(false);
    }
    for (const code of ['ACCOUNT_IN_USE', 'SHARE_ACCOUNT_CHANGED', 'OAUTH_CLIENT_FROM_ENV', 'OAUTH_CLIENT_NOT_WEB']) {
      expect(apiErrorResponseSchema.parse({ error: { code, message: 'Operation rejected', retryable: false, requestId: 'request' } }).error.code).toBe(code);
    }
  });
  it.each(['refreshToken', 'accessToken', 'clientSecret', 'currentPassword', 'token_ciphertext', 'secret_iv', 'key_version', 'permissionId', 'oauth_client_id'])('rejects secret/internal field %s in responses', (key) => {
    for (const [schema, value] of [
      [googleAccountDtoSchema, account], [googleQuotaDtoSchema, account.quota],
      [googleClientResponseSchema, client], [putGoogleClientResponseSchema, { ...client, warnings: [] }],
      [deleteGoogleAccountResponseSchema, { revoked: true }],
      [connectGoogleAccountResponseSchema, { authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture' }],
    ] as const) {
      expect(schema.safeParse({ ...value, [key]: 'secret' }).success).toBe(false);
    }
    expect(listGoogleAccountsResponseSchema.safeParse({ accounts: [{ ...account, [key]: 'secret' }] }).success).toBe(false);
    expect(googleAccountDtoSchema.safeParse({ ...account, quota: { ...account.quota, [key]: 'secret' } }).success).toBe(false);
  });
  it('only accepts the Google authorization endpoint as the connect URL', () => {
    const response = { authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture' };
    expect(connectGoogleAccountResponseSchema.parse(response)).toEqual(response);
    for (const authUrl of ['https://attacker.example/o/oauth2/v2/auth', 'http://accounts.google.com/o/oauth2/v2/auth', 'https://accounts.google.com/token']) {
      expect(connectGoogleAccountResponseSchema.safeParse({ authUrl }).success).toBe(false);
    }
  });
  it('validates the updated admin share, not a transfer ledger', () => {
    const share = { id, slug: 'team', title: 'Team', maxFileBytes: 100, expiresAt: null, createdAt: '2026-11-06T00:00:00.000Z', active: true, requiresPasscode: false, folderId: 'new_root', accountId: id, accountEmail: account.email };
    expect(changeShareAccountResponseSchema.parse(share)).toEqual(share);
    expect(changeShareAccountResponseSchema.safeParse({ ...share, refreshToken: 'secret' }).success).toBe(false);
    expect(changeShareAccountResponseSchema.safeParse({ ...share, accountId: null }).success).toBe(false);
    expect(changeShareAccountResponseSchema.safeParse({ ...share, requestId: id }).success).toBe(false);
  });
  it('keeps credential keys out of response types and account selection out of sender types', () => {
    type SecretKeys = 'clientSecret' | 'refreshToken' | 'accessToken' | 'currentPassword' | 'token_ciphertext' | 'permissionId';
    expectTypeOf<Extract<keyof GoogleAccountDto, SecretKeys>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof GoogleClientResponse, SecretKeys>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof PutGoogleClientResponse, SecretKeys>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof ShareDto, 'accountId' | 'accountEmail' | 'folderId'>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof CreateUploadRequest, 'accountId'>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof MemberUploadRequest, 'accountId'>>().toEqualTypeOf<never>();
  });
});

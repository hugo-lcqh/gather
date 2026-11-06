import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UploaderDatabase } from '../server/db.js';
import { GoogleAccountsStore, GOOGLE_OAUTH_STATE_TTL_MS } from '../server/google-accounts-store.js';
import { SecretCipher } from '../server/secret-cipher.js';
import { GOOGLE_DRIVE_SCOPE, GOOGLE_OAUTH_CLEAR_COOKIE, GoogleOAuthService } from '../server/google-oauth.js';

const databases: UploaderDatabase[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const tokens = { scope: GOOGLE_DRIVE_SCOPE, refresh_token: 'private-refresh', access_token: 'private-access', token_type: 'Bearer' };
function setup() {
  let now = new Date('2026-01-01T00:00:00Z');
  const db = new UploaderDatabase(); databases.push(db);
  const store = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1), { clock: () => now });
  store.saveClient({ clientId: 'web-client', clientSecret: 'private-secret' });
  const connect = vi.fn(async () => ({ id: 'account' }) as ReturnType<GoogleAccountsStore['upsertAccount']>);
  const fetcher = vi.fn<typeof fetch>(async () => Response.json(tokens));
  const service = new GoogleOAuthService(store, { connect }, { appOrigin: 'https://app.test', fetch: fetcher });
  const begin = () => {
    const result = service.begin();
    return { ...result, state: new URL(result.authUrl).searchParams.get('state')!, cookie: result.setCookie.split(';')[0]! };
  };
  return { db, store, service, fetcher, connect, begin, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

describe('GoogleOAuthService', () => {
  it('creates random hashed state/nonce, encrypted PKCE and exact consent/cookie configuration', async () => {
    const { db, begin, service, fetcher } = setup();
    const first = begin(), second = begin();
    expect(first.state).not.toBe(second.state);
    expect(first.cookie).not.toBe(second.cookie);
    const url = new URL(first.authUrl);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ scope: GOOGLE_DRIVE_SCOPE, access_type: 'offline',
      prompt: 'select_account consent', include_granted_scopes: 'false', code_challenge_method: 'S256',
      redirect_uri: 'https://app.test/api/admin/google/callback' });
    expect(first.setCookie).toContain('Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600');
    const stored = JSON.stringify(db.connection.prepare('SELECT * FROM google_oauth_states').all());
    expect(stored).not.toContain(first.state);
    expect(stored).not.toContain(first.cookie.split('=')[1]);
    const result = await service.callback(`state=${first.state}&code=private-code`, first.cookie);
    expect(result).toMatchObject({ connected: true, redirect: '/admin?google=connected', setCookie: GOOGLE_OAUTH_CLEAR_COOKIE });
    const [endpoint, init] = fetcher.mock.calls[0]!;
    expect(endpoint).toBe('https://oauth2.googleapis.com/token');
    expect(init).toMatchObject({ redirect: 'error', method: 'POST' });
    const body = init!.body as URLSearchParams;
    expect(body.get('client_secret')).toBe('private-secret');
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
    expect(stored).not.toContain(body.get('code_verifier'));
  });

  it('consumes a persisted state from a different service/store instance without an admin cookie', async () => {
    const { begin, service, db, fetcher, connect } = setup();
    const { state, cookie } = begin();
    const otherStore = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 1)]]), 1),
      { clock: () => new Date('2026-01-01T00:00:00Z') });
    const other = new GoogleOAuthService(otherStore, { connect }, { appOrigin: 'https://app.test', fetch: fetcher });
    expect(await other.callback(`state=${state}&code=one`, cookie)).toMatchObject({ connected: true });
    expect(await service.callback(`state=${state}&code=one`, cookie)).toMatchObject({ code: 'OAUTH_STATE_INVALID' });
  });

  it('allows only one concurrent callback and never retries a consumed exchange', async () => {
    const { begin, service, fetcher, connect } = setup();
    const { state, cookie } = begin();
    const results = await Promise.all([service.callback(`state=${state}&code=one`, cookie), service.callback(`state=${state}&code=one`, cookie)]);
    expect(results.filter((result) => result.connected)).toHaveLength(1);
    expect(results).toContainEqual(expect.objectContaining({ code: 'OAUTH_STATE_INVALID' }));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'wrong', 'duplicate', 'oversized', 'expired'] as const)('burns state on %s nonce/TTL failure', async (mode) => {
    const { begin, service, advance, fetcher } = setup();
    const { state, cookie } = begin();
    if (mode === 'expired') advance(GOOGLE_OAUTH_STATE_TTL_MS);
    const header = mode === 'missing' ? undefined : mode === 'wrong' ? `__Host-gather_oauth=${'x'.repeat(43)}`
      : mode === 'duplicate' ? `${cookie}; ${cookie}` : mode === 'oversized' ? `${cookie}; x=${'x'.repeat(8192)}` : cookie;
    expect(await service.callback(`state=${state}&code=one`, header)).toMatchObject({ connected: false, code: 'OAUTH_STATE_INVALID', setCookie: GOOGLE_OAUTH_CLEAR_COOKIE });
    expect(await service.callback(`state=${state}&code=one`, cookie)).toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('consumes denial and clears cookies even for parse errors without exposing upstream text', async () => {
    const { begin, service, fetcher } = setup();
    const { state, cookie } = begin();
    const result = await service.callback(`state=${state}&error=access_denied&error_description=private-secret`, cookie);
    expect(result).toMatchObject({ code: 'OAUTH_DENIED', setCookie: GOOGLE_OAUTH_CLEAR_COOKIE });
    expect(JSON.stringify(result)).not.toContain('private-secret');
    expect(await service.callback(`state=${state}&code=one`, cookie)).toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    for (const query of ['state=bad', 'code=one', 'x'.repeat(8193)]) {
      expect(await service.callback(query)).toMatchObject({ connected: false, setCookie: GOOGLE_OAUTH_CLEAR_COOKIE });
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['code=one&code=two', 'code=one&error=access_denied', 'code=one&unexpected=value', 'code=', 'code=one&iss=https://evil.com'])('rejects malformed query %s before exchange', async (suffix) => {
    const { begin, service, fetcher } = setup();
    const { state, cookie } = begin();
    expect(await service.callback(`state=${state}&${suffix}`, cookie)).toMatchObject({ code: 'OAUTH_CALLBACK_INVALID' });
    expect(await service.callback(`state=${state}&code=retry`, cookie)).toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('accepts RFC 9207 iss and hd parameters on callback', async () => {
    const { begin, service, fetcher, connect } = setup();
    fetcher.mockResolvedValueOnce(Response.json(tokens));
    const { state, cookie } = begin();
    const result = await service.callback(`state=${state}&code=one&iss=https%3A%2F%2Faccounts.google.com&hd=example.com`, cookie);
    expect(result).toMatchObject({ connected: true });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '', 'openid', `${GOOGLE_DRIVE_SCOPE} email`, `${GOOGLE_DRIVE_SCOPE} ${GOOGLE_DRIVE_SCOPE}`])('rejects missing/extra scopes: %s', async (scope) => {
    const { begin, service, fetcher, connect } = setup();
    fetcher.mockResolvedValueOnce(Response.json({ ...tokens, scope }));
    const { state, cookie } = begin();
    expect(await service.callback(`state=${state}&code=one`, cookie)).toMatchObject({ code: 'SCOPE_NOT_GRANTED' });
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([{ ...tokens, refresh_token: undefined }, { ...tokens, access_token: undefined }, { ...tokens, token_type: 'mac' }, null])('rejects invalid token payload safely', async (payload) => {
    const { begin, service, fetcher, connect } = setup();
    fetcher.mockResolvedValueOnce(Response.json(payload));
    const { state, cookie } = begin();
    expect(await service.callback(`state=${state}&code=one`, cookie)).toMatchObject({ code: 'OAUTH_TOKEN_INVALID' });
    expect(connect).not.toHaveBeenCalled();
  });

  it('sanitizes HTTP, JSON, and network errors', async () => {
    const { begin, service, fetcher } = setup();
    for (const response of [new Response('private-secret', { status: 400 }), new Response('private-secret')]) {
      fetcher.mockResolvedValueOnce(response);
      const { state, cookie } = begin();
      expect(await service.callback(`state=${state}&code=one`, cookie)).toMatchObject({ code: 'OAUTH_TOKEN_INVALID' });
    }
    fetcher.mockRejectedValueOnce(new Error('private-secret'));
    const { state, cookie } = begin();
    const result = await service.callback(`state=${state}&code=one`, cookie);
    expect(result).toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
    expect(JSON.stringify(result)).not.toContain('private-secret');
  });

  it('enforces five pending states and prunes on expiry', () => {
    const { begin, advance } = setup();
    for (let i = 0; i < 5; i++) begin();
    expect(() => begin()).toThrow('DRIVE_AUTH_UNAVAILABLE');
    advance(GOOGLE_OAUTH_STATE_TTL_MS);
    expect(() => begin()).not.toThrow();
  });
});

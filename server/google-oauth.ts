import { createHash, randomBytes } from 'node:crypto';
import type { GoogleCallbackErrorCode } from '../shared/contracts.js';
import { GoogleAccountsStore, GOOGLE_OAUTH_STATE_TTL_MS } from './google-accounts-store.js';
import type { GoogleAccountRecord } from './google-accounts-store.js';
import { GoogleAccountProvisioningService, GoogleConnectError, safeGoogleConnectError } from './google-account-provisioning.js';
import { validateOrigin } from './security.js';

export { GoogleConnectError } from './google-account-provisioning.js';
export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const GOOGLE_OAUTH_COOKIE = '__Host-gather_oauth';
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; Secure; SameSite=Lax';
export const GOOGLE_OAUTH_CLEAR_COOKIE = `${GOOGLE_OAUTH_COOKIE}=; ${COOKIE_ATTRIBUTES}; Max-Age=0`;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const randomToken = () => randomBytes(32).toString('base64url');
const validToken = (value: string | null): value is string => value !== null && /^[A-Za-z0-9_-]{43}$/u.test(value);
function secret(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 16_384
    && !/\s/u.test(value) && ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}
export type GoogleOAuthCallbackResult = {
  setCookie: string;
  redirect: string;
} & ({ connected: true; account: GoogleAccountRecord } | { connected: false; code: GoogleCallbackErrorCode });
export interface GoogleOAuthOptions {
  appOrigin: string;
  fetch?: typeof fetch;
}

/** Cookie-independent callback boundary. The HTTP router must set setCookie even on failure and send a 303 to redirect. */
export class GoogleOAuthService {
  readonly redirectUri: string;
  private readonly fetcher: typeof fetch;
  constructor(private readonly store: GoogleAccountsStore,
    private readonly provisioning: Pick<GoogleAccountProvisioningService, 'connect'>, options: GoogleOAuthOptions) {
    this.redirectUri = `${validateOrigin(options.appOrigin)}/api/admin/google/callback`;
    this.fetcher = options.fetch ?? fetch;
  }

  begin(): { authUrl: string; setCookie: string } {
    try {
      const client = this.store.getClient();
      if (!client) throw new GoogleConnectError('OAUTH_CLIENT_NOT_CONFIGURED');
      const state = randomToken(), nonce = randomToken(), verifier = randomToken();
      this.store.createState({ stateHash: digest(state), nonceHash: digest(nonce), verifier });
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({ client_id: client.clientId, redirect_uri: this.redirectUri,
        response_type: 'code', scope: GOOGLE_DRIVE_SCOPE, access_type: 'offline', prompt: 'select_account consent',
        include_granted_scopes: 'false', state, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
      return { authUrl: url.href, setCookie: `${GOOGLE_OAUTH_COOKIE}=${nonce}; ${COOKIE_ATTRIBUTES}; Max-Age=${GOOGLE_OAUTH_STATE_TTL_MS / 1000}` };
    } catch (error) { throw safeGoogleConnectError(error); }
  }

  async callback(query: string | URLSearchParams, cookieHeader?: string): Promise<GoogleOAuthCallbackResult> {
    try {
      const raw = typeof query === 'string' ? query : query.toString();
      if (raw.length > 8192) throw new GoogleConnectError('OAUTH_CALLBACK_INVALID');
      const params = new URLSearchParams(raw);
      const state = params.get('state');
      if (params.getAll('state').length !== 1 || !validToken(state)) throw new GoogleConnectError('OAUTH_STATE_INVALID');
      let nonce: string | undefined;
      if (typeof cookieHeader === 'string' && cookieHeader.length <= 8192) {
        const cookies = cookieHeader.split(';').map((part) => part.trim()).filter((part) => part.split('=', 1)[0] === GOOGLE_OAUTH_COOKIE);
        const value = cookies[0]?.slice(GOOGLE_OAUTH_COOKIE.length + 1) ?? null;
        if (cookies.length === 1 && cookies[0]!.startsWith(`${GOOGLE_OAUTH_COOKIE}=`) && validToken(value)) nonce = value;
      }
      // Burn before validating denial/code, including a missing or mismatched cookie. Store uses DELETE RETURNING.
      const { verifier } = this.store.consumeState(digest(state), nonce ? digest(nonce) : undefined);
      const allowed = ['state', 'code', 'error', 'error_description', 'error_uri', 'scope', 'authuser', 'prompt', 'iss', 'hd'];
      for (const key of params.keys()) {
        if (!allowed.includes(key) || params.getAll(key).length !== 1) throw new GoogleConnectError('OAUTH_CALLBACK_INVALID');
      }
      if (params.has('iss') && !['https://accounts.google.com', 'accounts.google.com'].includes(params.get('iss')!)) {
        throw new GoogleConnectError('OAUTH_CALLBACK_INVALID');
      }
      if (params.has('error')) {
        if (params.has('code')) throw new GoogleConnectError('OAUTH_CALLBACK_INVALID');
        throw new GoogleConnectError(params.get('error') === 'access_denied' ? 'OAUTH_DENIED' : 'OAUTH_TOKEN_INVALID');
      }
      const code = params.get('code');
      if (!secret(code) || code.length > 4096) throw new GoogleConnectError('OAUTH_CALLBACK_INVALID');
      const client = this.store.getClient();
      if (!client) throw new GoogleConnectError('OAUTH_CLIENT_NOT_CONFIGURED');
      let response: Response;
      try {
        response = await this.fetcher('https://oauth2.googleapis.com/token', { method: 'POST', redirect: 'error',
          signal: AbortSignal.timeout(20_000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.clientId,
            client_secret: client.clientSecret, code, code_verifier: verifier, redirect_uri: this.redirectUri }) });
      } catch { throw new GoogleConnectError('DRIVE_UNAVAILABLE'); }
      if (!response.ok) throw new GoogleConnectError('OAUTH_TOKEN_INVALID');
      let token: Record<string, unknown>;
      try {
        const value: unknown = await response.json();
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        token = value as Record<string, unknown>;
      } catch { throw new GoogleConnectError('OAUTH_TOKEN_INVALID'); }
      if (typeof token.scope !== 'string' || token.scope.length > 2048
        || token.scope.trim().split(/\s+/u).length !== 1 || token.scope.trim() !== GOOGLE_DRIVE_SCOPE) {
        throw new GoogleConnectError('SCOPE_NOT_GRANTED');
      }
      if (!secret(token.refresh_token) || !secret(token.access_token)
        || typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer') throw new GoogleConnectError('OAUTH_TOKEN_INVALID');
      const account = await this.provisioning.connect(client, token.refresh_token);
      return { connected: true, account, setCookie: GOOGLE_OAUTH_CLEAR_COOKIE, redirect: '/admin?google=connected' };
    } catch (error) {
      const safe = safeGoogleConnectError(error);
      return { connected: false, code: safe.code, setCookie: GOOGLE_OAUTH_CLEAR_COOKIE,
        redirect: `/admin?google=error&code=${safe.code}` };
    }
  }
}

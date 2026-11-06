import { Router, json } from 'express';
import type { ErrorRequestHandler } from 'express';
import { ContractValidationError, completeUploadRequestSchema, googleAccountDtoSchema, googleAccountIdSchema,
  googleCallbackErrorCodeSchema, googleWebClientJsonSchema, putGoogleClientRequestSchema,
  updateGoogleAccountRequestSchema } from '../shared/contracts.js';
import type { GoogleAccountDto } from '../shared/contracts.js';
import type { AuthService } from './auth.js';
import type { DriveRegistry } from './drive-registry.js';
import type { DriveStatusCache } from './drive-status.js';
import { GoogleAccountsStore, GoogleAccountsStoreError } from './google-accounts-store.js';
import { bindGoogleAccountStatusCache } from './google-account-provisioning.js';
import { GoogleDriveError } from './google.js';
import { GOOGLE_OAUTH_CLEAR_COOKIE, GoogleConnectError } from './google-oauth.js';
import type { GoogleOAuthService } from './google-oauth.js';
import { createRateLimiter, originGuard, securityError } from './security.js';

export interface GoogleAccountsRouterOptions {
  auth: AuthService;
  store: GoogleAccountsStore;
  oauth: GoogleOAuthService;
  registry: DriveRegistry;
  driveStatus?: Pick<DriveStatusCache, 'getQuota' | 'getIdentity' | 'getHealth' | 'refreshAccount' | 'seedAccount'>;
  appOrigin: string;
  /** Trusted env projection (including share count); absent when legacy env is not configured. */
  envAccount?: () => GoogleAccountDto;
  fetch?: typeof fetch;
}

/** Mount only GET /api/admin/google/callback BEFORE the generic API origin guard.
 * State/nonce/PKCE are this boundary's authority, not the Strict admin cookie.
 */
export function createGoogleCallbackRouter(oauth: Pick<GoogleOAuthService, 'callback'>): Router {
  const router = Router({ strict: true, caseSensitive: true });
  router.get('/callback', async (req, res, next) => {
    // Express treats HEAD as GET by default; it must not consume OAuth state.
    if (req.method !== 'GET' || req.originalUrl.split('?', 1)[0] !== '/api/admin/google/callback') { next(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', GOOGLE_OAUTH_CLEAR_COOKIE);
    let redirect = '/admin?google=error&code=OAUTH_CALLBACK_INVALID';
    try {
      const queryStart = req.originalUrl.indexOf('?');
      const result = await oauth.callback(queryStart < 0 ? '' : req.originalUrl.slice(queryStart + 1), req.headers.cookie);
      // Never redirect to a request/upstream supplied URL, even if a service implementation changes.
      redirect = result.connected ? '/admin?google=connected'
        : `/admin?google=error&code=${googleCallbackErrorCodeSchema.parse(result.code)}`;
    } catch { /* Fixed safe redirect and cookie clear also cover unexpected boundary errors. */ }
    res.redirect(303, redirect);
  });
  return router;
}

/** Mount at /api/admin/google AFTER the callback exception and normal API guards. */
export function createGoogleAccountsRouter(options: GoogleAccountsRouterOptions): Router {
  const { auth, store, oauth, registry, driveStatus, envAccount } = options;
  if (driveStatus) bindGoogleAccountStatusCache(store, driveStatus);
  const fetcher = options.fetch ?? fetch;
  const router = Router();
  router.use(originGuard(options.appOrigin));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.use(auth.requireAdmin()); // Includes CSRF for every mutation, including PUT.
  const mutations = createRateLimiter({ limit: 50 });
  const clientAttempts = createRateLimiter({ limit: 5 });
  const connectAttempts = createRateLimiter({ limit: 5 });
  router.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) { next(); return; }
    mutations(req, res, next);
  });
  router.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.is('application/json')) {
      securityError(res, 415, 'INVALID_REQUEST'); return;
    }
    next();
  });
  router.use(json({ limit: '16kb' }));
  router.use((req, res, next) => {
    // Also enforce the cap when an outer app parser has already consumed the stream.
    if (req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body)) > 16 * 1024) {
      securityError(res, 413, 'INVALID_REQUEST'); return;
    }
    next();
  });
  const accounts = (): GoogleAccountDto[] => {
    const cached = (id: string) => ({ quota: driveStatus?.getQuota(id) ?? null,
      health: driveStatus?.getHealth(id) ?? { state: 'unknown' as const } });
    const rows: GoogleAccountDto[] = store.listAccounts().map(row => ({ ...row, ...cached(row.id) }));
    if (envAccount) rows.unshift(googleAccountDtoSchema.parse({ ...envAccount(), ...cached('env'),
      email: null, displayName: '', ...driveStatus?.getIdentity('env'),
      id: 'env', isDefault: store.getDefaultAccountId() === 'env' }));
    return rows;
  };
  const account = (id: string): GoogleAccountDto => {
    const dto = accounts().find((row) => row.id === id);
    if (!dto) throw new GoogleAccountsStoreError('NOT_FOUND');
    return dto;
  };
  router.get('/client', (_req, res) => res.json(store.getClientResponse(oauth.redirectUri)));
  router.put('/client', clientAttempts, async (req, res) => {
    const input = putGoogleClientRequestSchema.parse(req.body);
    if (!await auth.verifyAdminPassword(input.currentPassword)) { securityError(res, 401, 'AUTH_REQUIRED'); return; }
    const client = input.json === undefined ? { clientId: input.clientId, clientSecret: input.clientSecret }
      : googleWebClientJsonSchema.parse(input.json);
    store.saveClient({ clientId: client.clientId, clientSecret: client.clientSecret });
    const warnings = 'redirectUris' in client && client.redirectUris !== undefined && !client.redirectUris.includes(oauth.redirectUri)
      ? ['REDIRECT_URI_MISSING'] : [];
    res.json({ ...store.getClientResponse(oauth.redirectUri), warnings });
  });
  router.get('/accounts', (_req, res) => res.json({ accounts: accounts() }));
  router.post('/connect', connectAttempts, (req, res) => {
    completeUploadRequestSchema.parse(req.body);
    const result = oauth.begin();
    res.setHeader('Set-Cookie', result.setCookie);
    res.json({ authUrl: result.authUrl });
  });
  router.post('/accounts/:id/check', async (req, res) => {
    const id = googleAccountIdSchema.parse(req.params.id);
    completeUploadRequestSchema.parse(req.body);
    const dto = account(id);
    if (!dto.rootFolderId) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    if (driveStatus) {
      await driveStatus.refreshAccount(id);
      res.json({ ...account(id), quota: driveStatus.getQuota(id) });
      return;
    }
    const drive = registry.forAccount(id, 'check');
    await drive.checkFolderAccess(dto.rootFolderId);
    const about = await drive.getAboutUser();
    res.json({ ...account(id), quota: about.storageQuota });
  });
  router.patch('/accounts/:id', (req, res) => {
    const id = googleAccountIdSchema.parse(req.params.id);
    const patch = updateGoogleAccountRequestSchema.parse(req.body);
    account(id);
    if (id === 'env') {
      // Legacy env credentials are immutable through the web UI.
      if (patch.disabled !== undefined) { securityError(res, 400, 'INVALID_REQUEST'); return; }
      store.setDefault(id);
    } else store.updateAccount(id, patch);
    res.json(account(id));
  });
  router.delete('/accounts/:id', async (req, res) => {
    const id = googleAccountIdSchema.parse(req.params.id);
    completeUploadRequestSchema.parse(req.body);
    if (id === 'env') { securityError(res, 400, 'INVALID_REQUEST'); return; }
    // The store checks blockers and purges credentials atomically BEFORE any network call.
    const { refreshToken } = store.deleteAccount(id);
    let revoked = false;
    if (refreshToken) {
      try {
        const response = await fetcher('https://oauth2.googleapis.com/revoke', { method: 'POST', redirect: 'error',
          signal: AbortSignal.timeout(20_000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: refreshToken }) });
        revoked = response.ok;
      } catch { /* Best-effort revoke must never undo the local deletion or expose upstream errors. */ }
    }
    res.json({ revoked });
  });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof ContractValidationError) {
      securityError(res, 400, error.code === 'OAUTH_CLIENT_NOT_WEB' ? error.code : 'INVALID_REQUEST');
    } else if (error instanceof GoogleAccountsStoreError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'DRIVE_AUTH_UNAVAILABLE' ? 503 : 409;
      securityError(res, status, error.code);
    } else if (error instanceof GoogleConnectError) {
      securityError(res, error.code === 'ACCOUNT_LIMIT_REACHED' ? 409 : 503, error.code);
    } else if (error instanceof GoogleDriveError) {
      securityError(res, 503, ['DRIVE_AUTH_UNAVAILABLE', 'DRIVE_QUOTA_EXCEEDED'].includes(error.code) ? error.code : 'DRIVE_UNAVAILABLE');
    } else {
      const type = (error as { type?: unknown } | null)?.type;
      securityError(res, type === 'entity.too.large' ? 413 : type === 'entity.parse.failed' ? 400 : 503,
        type === 'entity.too.large' || type === 'entity.parse.failed' ? 'INVALID_REQUEST' : 'DRIVE_UNAVAILABLE');
    }
  };
  router.use(errors);
  return router;
}

import express from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { resolve } from 'node:path';
import { createAuthRouter } from './auth.js';
import type { AuthService } from './auth.js';
import { createAdminDashboardRouter } from './admin-dashboard.js';
import type { DashboardDriveStatusReader } from './admin-dashboard.js';
import { DashboardStore } from './dashboard-store.js';
import { createUploadTelemetryRouter, UploadTelemetryStore } from './upload-telemetry.js';
import { createUploadsRouter } from './uploads.js';
import type { UploadService } from './uploads.js';
import type { ShareCreationService } from './share-creation.js';
import type { ShareAccountChangeService } from './share-account-change.js';
import type { DriveRegistry } from './drive-registry.js';
import { originGuard, securityError, securityHeaders } from './security.js';
import { createGoogleAccountsRouter, createGoogleCallbackRouter } from './google-accounts.js';
import type { GoogleAccountsRouterOptions } from './google-accounts.js';

export interface AppOptions {
  appOrigin: string;
  auth: AuthService;
  uploads: UploadService;
  shareCreation?: Pick<ShareCreationService, 'create'>;
  shareAccountChange?: Pick<ShareAccountChangeService, 'change'>;
  driveRegistry?: DriveRegistry;
  telemetry?: UploadTelemetryStore;
  dashboard?: DashboardStore;
  driveStatus?: DashboardDriveStatusReader;
  googleAccounts?: Omit<GoogleAccountsRouterOptions, 'auth' | 'appOrigin'>;
  staticDir?: string;
  /** Cached provisioning/secret state; probes must not call Google. Defaults to not ready. */
  isReady?: () => boolean;
}

export function createApp(options: AppOptions) {
  const app = express();
  const staticDir = resolve(options.staticDir ?? 'dist/web');
  const telemetry = options.telemetry ?? new UploadTelemetryStore();
  const dashboard = options.dashboard ?? new DashboardStore(options.uploads.db, { telemetry });
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  // Exact host permitted by the Google adapter; never derive CSP from request input.
  app.use(securityHeaders(['https://www.googleapis.com']));
  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', (_req, res) => {
    let ready = false;
    try {
      ready = options.isReady?.() === true;
      if (ready) options.uploads.db.connection.prepare('SELECT 1').get();
    } catch { ready = false; }
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable' });
  });

  if (options.googleAccounts) {
    app.use('/api/admin/google', createGoogleCallbackRouter(options.googleAccounts.oauth));
  }
  app.use('/api', originGuard(options.appOrigin));
  const metadataOnly: RequestHandler = (req, res, next) => {
    const length = req.headers['content-length'];
    if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > 16 * 1024)) {
      securityError(res, 413, 'INVALID_REQUEST'); return;
    }
    if (['GET', 'HEAD'].includes(req.method)) {
      if ((length !== undefined && Number(length) > 0) || req.headers['transfer-encoding']) {
        securityError(res, 415, 'INVALID_REQUEST'); return;
      }
    } else if ((!['POST', 'PATCH', 'DELETE'].includes(req.method)
      && !(req.method === 'PUT' && req.originalUrl.split('?', 1)[0] === '/api/admin/google/client'))
      || !req.is('application/json')) {
      securityError(res, 415, 'INVALID_REQUEST'); return;
    }
    next();
  };
  app.use('/api', metadataOnly, express.json({ limit: '16kb', strict: true, inflate: false }));
  app.use('/api/auth', createAuthRouter(options.auth, options.appOrigin));
  if (options.googleAccounts) {
    app.use('/api/admin/google', createGoogleAccountsRouter({ ...options.googleAccounts,
      auth: options.auth, appOrigin: options.appOrigin }));
  }
  app.use('/api', createUploadsRouter({ service: options.uploads, auth: options.auth, appOrigin: options.appOrigin,
    shareCreation: options.shareCreation, shareAccountChange: options.shareAccountChange, driveRegistry: options.driveRegistry }));
  app.use('/api', createUploadTelemetryRouter({ db: options.uploads.db, auth: options.auth, store: telemetry, appOrigin: options.appOrigin }));
  app.use('/api', createAdminDashboardRouter({ auth: options.auth, store: dashboard, shares: options.uploads.db,
    driveStatus: options.driveStatus, appOrigin: options.appOrigin }));
  app.use('/api', (_req, res) => securityError(res, 404, 'NOT_FOUND'));
  app.use(express.static(staticDir, { index: false, dotfiles: 'deny', redirect: false }));
  app.get(/^\/(?:admin(?:\/(?:activity|google))?\/?|s\/[a-zA-Z0-9_-]{1,128}\/?|)$/u, (_req, res, next) => {
    res.sendFile(resolve(staticDir, 'index.html'), (error) => { if (error) next(error); });
  });
  app.use((_req, res) => securityError(res, 404, 'NOT_FOUND'));
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (res.headersSent) { res.end(); return; }
    const type = (error as { type?: string } | null)?.type;
    const status = (error as { status?: number } | null)?.status;
    if (type === 'entity.too.large') securityError(res, 413, 'INVALID_REQUEST');
    else if (type === 'entity.parse.failed' || type === 'request.aborted') securityError(res, 400, 'INVALID_REQUEST');
    else if (type === 'encoding.unsupported' || type === 'charset.unsupported') securityError(res, 415, 'INVALID_REQUEST');
    else if (status === 404) securityError(res, 404, 'NOT_FOUND');
    else securityError(res, 500, 'INTERNAL_ERROR');
  };
  app.use(errors);
  return app;
}

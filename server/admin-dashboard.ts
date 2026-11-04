import { Router } from 'express';
import type { ErrorRequestHandler } from 'express';
import type { AuthService } from './auth.js';
import { DashboardNotFoundError } from './dashboard-store.js';
import type { DashboardStore } from './dashboard-store.js';
import { originGuard, securityError } from './security.js';
import {
  ContractValidationError, adminUploadsQuerySchema, analyticsQuerySchema,
  driveStatusQuerySchema, driveStatusResponseSchema, uploadersQuerySchema,
} from '../shared/contracts.js';
import type { DriveStatusQuery, DriveStatusResponse } from '../shared/contracts.js';

/** A cached snapshot only: implementations must not wait for an upstream request. */
export interface DashboardDriveStatusReader { getStatus(query: DriveStatusQuery): DriveStatusResponse }

/** Mount at /api alongside the existing upload routes; composition supplies cached readers. */
export function createAdminDashboardRouter(options: {
  auth: Pick<AuthService, 'requireAdmin'>;
  store: Pick<DashboardStore, 'analytics' | 'uploaders' | 'uploads'>;
  appOrigin: string;
  driveStatus?: DashboardDriveStatusReader;
  shares: { getShare(id: string): unknown };
  clock?: () => Date;
}): Router {
  const router = Router();
  router.use(originGuard(options.appOrigin));
  router.use('/admin', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); }, options.auth.requireAdmin());
  // Parse the original query string to reject duplicate keys independently of Express's query parser.
  const query = (url: string) => new URL(url, options.appOrigin).searchParams;
  router.get('/admin/analytics', (req, res) => {
    res.json(options.store.analytics(analyticsQuerySchema.parse(query(req.originalUrl))));
  });
  router.get('/admin/uploaders', (req, res) => {
    res.json(options.store.uploaders(uploadersQuerySchema.parse(query(req.originalUrl))));
  });
  router.get('/admin/uploads', (req, res) => {
    res.json(options.store.uploads(adminUploadsQuerySchema.parse(query(req.originalUrl))));
  });
  router.get('/admin/drive-status', (req, res) => {
    const filters = driveStatusQuerySchema.parse(query(req.originalUrl));
    if (filters.shareId && !options.shares.getShare(filters.shareId)) throw new DashboardNotFoundError();
    const snapshot = options.driveStatus?.getStatus(filters) ?? {
      generatedAt: (options.clock?.() ?? new Date()).toISOString(), scope: filters.shareId ? 'share' : 'default',
      shareId: filters.shareId ?? null, state: 'unknown', checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null,
    };
    // Explicit DTO parser rejects accidental credentials/raw upstream fields from a reader.
    res.json(driveStatusResponseSchema.parse(snapshot));
  });
  const errors: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (error instanceof ContractValidationError) { securityError(res, 400, 'INVALID_REQUEST'); return; }
    if (error instanceof DashboardNotFoundError) { securityError(res, 404, 'NOT_FOUND'); return; }
    next(error);
  };
  router.use(errors);
  return router;
}

import { GoogleDriveError } from './google.js';
import { reservationExpired } from './db.js';
import { UploadService } from './uploads.js';
import { UploadStore } from './upload-store.js';

export interface ReconciliationResult { acquired: boolean; inspected: number; completed: number; expired: number; cancelled: number; failed: number; deferred: number }
export interface ReconciliationOptions {
  service: UploadService; store?: UploadStore; clock?: () => Date;
  staleMs?: number; batchSize?: number; leaseMs?: number;
}
/** No media transfer or recursive Drive deletion. Completed files always remain in Drive. */
export async function reconcileUploads(options: ReconciliationOptions): Promise<ReconciliationResult> {
  const { service } = options;
  const store = options.store ?? new UploadStore(service.db);
  const clock = options.clock ?? (() => new Date());
  const staleMs = options.staleMs ?? 15 * 60_000;
  const leaseMs = options.leaseMs ?? 120_000;
  const batchSize = options.batchSize ?? 100;
  for (const value of [staleMs, leaseMs, batchSize]) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Invalid reconciliation configuration');
  const result: ReconciliationResult = { acquired: false, inspected: 0, completed: 0, expired: 0, cancelled: 0, failed: 0, deferred: 0 };
  const token = store.acquireLease(clock(), leaseMs);
  if (!token) return result;
  result.acquired = true;
  try {
    const now = clock();
    for (const candidate of store.stale(now, new Date(now.getTime() - staleMs), batchSize)) {
      if (!store.renewLease(token, clock(), leaseMs)) break;
      const upload = service.db.getUpload(candidate.id);
      if (!upload || upload.status !== candidate.status || upload.updated_at !== candidate.updated_at) continue;
      result.inspected++;
      const expired = upload.lease_expires_at <= clock().toISOString();
      if (!upload.drive_file_id) {
        // No persisted Drive ID means initiation was never attempted (ID is saved first).
        if (expired || upload.status === 'cancel_requested') {
          const next = upload.status === 'cancel_requested' ? 'cancelled' : 'expired';
          if (service.db.updateUpload(upload.id, upload.status, next)) result[next]++;
        } else result.deferred++;
        continue;
      }
      try {
        await service.driveForUpload(upload).verifyFile(service.metadata(upload));
        if (!store.renewLease(token, clock(), leaseMs)) break;
        const current = service.db.getUpload(upload.id);
        if (!current || current.status !== upload.status || current.updated_at !== upload.updated_at) { result.deferred++; continue; }
        // Recover a lost final response even after cancellation or lease expiry.
        if (current.status === 'cancel_requested') {
          if (service.db.updateUpload(current.id, current.status, 'completed')) result.completed++;
        } else {
          const verifying = current.status === 'verifying' ? current : service.db.updateUpload(current.id, current.status, 'verifying');
          if (verifying && service.db.updateUpload(current.id, 'verifying', 'completed')) result.completed++;
        }
      } catch (error) {
        if (!store.renewLease(token, clock(), leaseMs)) break;
        const current = service.db.getUpload(upload.id);
        if (!current || current.status !== upload.status || current.updated_at !== upload.updated_at) { result.deferred++; continue; }
        if (error instanceof GoogleDriveError && error.code === 'UPLOAD_MISMATCH') {
          // Exact stored ID exists but violates integrity. Never delete an unverified file.
          if (service.db.updateUpload(upload.id, current.status, 'failed', { last_error_code: 'UPLOAD_MISMATCH' })) result.failed++;
        } else if (reservationExpired(current, clock())) {
          // A local timeout is not Google revocation. Release admission capacity and
          // forget the capability, but never delete a possibly completed Drive file.
          const next = current.status === 'cancel_requested' ? 'cancelled' : 'expired';
          if (service.db.updateUpload(current.id, current.status, next)) result[next]++;
        } else if (error instanceof GoogleDriveError && error.code === 'DRIVE_AUTH_UNAVAILABLE') {
          // Resolving credentials is not evidence of file corruption. Retain the
          // reservation until the same fixed deadline as other unavailable checks.
          result.deferred++;
        } else if (error instanceof GoogleDriveError && !error.retryable
          && error.code === 'DRIVE_UNAVAILABLE' && error.httpStatus === 404) {
          // A preallocated ID may not exist yet while the browser is still uploading.
          if (current.status === 'cancel_requested') {
            if (service.db.updateUpload(current.id, current.status, 'cancelled')) result.cancelled++;
          } else result.deferred++;
        } else if (error instanceof GoogleDriveError && !error.retryable
          && (error.httpStatus !== undefined || error.code !== 'DRIVE_UNAVAILABLE')) {
          if (service.db.updateUpload(current.id, current.status, 'failed', { last_error_code: error.code === 'DRIVE_AUTH_UNAVAILABLE' ? 'DRIVE_AUTH_UNAVAILABLE' : 'DRIVE_UNAVAILABLE' })) result.failed++;
        } else {
          // Transient/unknown errors retain capacity only until the fixed local deadline.
          result.deferred++;
        }
      }
    }
    return result;
  } finally { store.releaseLease(token); }
}

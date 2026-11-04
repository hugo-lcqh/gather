import type { DashboardDriveStatusReader } from './admin-dashboard.js';
import { DashboardNotFoundError } from './dashboard-store.js';
import { GoogleDriveError } from './google.js';
import { driveStatusQuerySchema } from '../shared/contracts.js';
import type { DriveStatusQuery, DriveStatusResponse } from '../shared/contracts.js';

export const DRIVE_STATUS_MAX_ENTRIES = 100;
export const DRIVE_STATUS_CONCURRENCY = 2;
export const DRIVE_STATUS_REFRESH_MS = 60_000;
export const DRIVE_STATUS_FRESH_MS = 120_000;

type Entry = {
  folderId: string;
  state: DriveStatusResponse['state'];
  checkedAt: number | null;
  lastSuccessAt: number | null;
  errorCode: DriveStatusResponse['errorCode'];
  pending: boolean;
};

function failure(error: unknown): Pick<Entry, 'state' | 'errorCode'> {
  if (error instanceof GoogleDriveError) {
    if (error.code === 'DRIVE_AUTH_UNAVAILABLE') return { state: 'auth_error', errorCode: error.code };
    if (error.code === 'INVALID_FOLDER') return { state: 'permission_error', errorCode: 'DRIVE_UNAVAILABLE' };
    if (error.code === 'DRIVE_QUOTA_EXCEEDED') return { state: 'quota_exceeded', errorCode: error.code };
  }
  // Never store messages, response bodies, credentials, URLs or arbitrary error properties.
  return { state: 'unavailable', errorCode: 'DRIVE_UNAVAILABLE' };
}

/** Process-local folder probes. Reads enqueue work but never invoke or await Google inline. */
export class DriveStatusCache implements DashboardDriveStatusReader {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: Entry[] = [];
  private readonly maxEntries: number;
  private readonly clock: () => number;
  private scheduled = false;
  private draining: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly options: {
    drive: { checkFolderAccess(folderId: string): Promise<unknown> };
    defaultFolderId: string;
    shares: { getShare(id: string): { folder_id: string } | undefined | null };
    clock?: () => number;
    maxEntries?: number;
  }) {
    this.validateFolder(options.defaultFolderId);
    this.maxEntries = options.maxEntries ?? DRIVE_STATUS_MAX_ENTRIES;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1 || this.maxEntries > DRIVE_STATUS_MAX_ENTRIES) {
      throw new TypeError('Invalid Drive status cache size');
    }
    this.clock = options.clock ?? Date.now;
  }

  getStatus(query: DriveStatusQuery): DriveStatusResponse {
    const filters = driveStatusQuerySchema.parse(query);
    const folderId = this.folderFor(filters.shareId);
    const entry = this.enqueue(folderId);
    const now = this.clock();
    return {
      generatedAt: new Date(now).toISOString(), scope: filters.shareId ? 'share' : 'default',
      shareId: filters.shareId ?? null, state: entry?.state ?? 'unknown',
      checkedAt: this.timestamp(entry?.checkedAt ?? null), lastSuccessAt: this.timestamp(entry?.lastSuccessAt ?? null),
      stale: entry?.checkedAt == null || now - entry.checkedAt > DRIVE_STATUS_FRESH_MS,
      errorCode: entry?.errorCode ?? null,
    };
  }

  /** Call from maintenance instead of a separate default readiness probe. Active IDs get priority,
   * then recently viewed folders. This promise is shared; reconcile need not await it. */
  refresh(activeShareIds: readonly string[] = []): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.enqueue(this.options.defaultFolderId, true);
    for (const id of activeShareIds.slice(0, this.maxEntries)) {
      const share = this.options.shares.getShare(id);
      if (share) this.enqueue(share.folder_id);
    }
    for (const entry of [...this.entries.values()].reverse()) this.enqueue(entry.folderId);
    return this.drain();
  }

  /** Stop accepting refreshes and drain already admitted work before runtime teardown. */
  close(): Promise<void> {
    this.stopped = true;
    return this.drain();
  }

  private folderFor(shareId?: string): string {
    if (!shareId) return this.options.defaultFolderId;
    const share = this.options.shares.getShare(shareId);
    if (!share) throw new DashboardNotFoundError();
    return share.folder_id;
  }

  private validateFolder(folderId: string): void {
    if (typeof folderId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/u.test(folderId)) throw new TypeError('Invalid Drive status folder');
  }

  private timestamp(value: number | null): string | null {
    return value === null ? null : new Date(value).toISOString();
  }

  private enqueue(folderId: string, priority = false): Entry | undefined {
    this.validateFolder(folderId);
    let entry = this.entries.get(folderId);
    if (this.stopped) return entry;
    if (!entry) {
      if (this.entries.size >= this.maxEntries) {
        // Never evict in-flight/queued work: that would allow duplicate probes and unbounded work.
        const victim = [...this.entries.values()].find(item => !item.pending && item.folderId !== this.options.defaultFolderId);
        if (!victim) return undefined;
        this.entries.delete(victim.folderId);
      }
      entry = { folderId, state: 'unknown', checkedAt: null, lastSuccessAt: null, errorCode: null, pending: false };
    }
    // Map insertion order is recency, not an additional unbounded per-share index.
    this.entries.delete(folderId);
    this.entries.set(folderId, entry);
    if (!entry.pending && (entry.checkedAt === null || this.clock() - entry.checkedAt >= DRIVE_STATUS_REFRESH_MS)) {
      entry.pending = true;
      if (priority) this.queue.unshift(entry);
      else this.queue.push(entry);
      if (!this.scheduled) {
        this.scheduled = true;
        queueMicrotask(() => { this.scheduled = false; void this.drain(); });
      }
    }
    return entry;
  }

  private drain(): Promise<void> {
    if (this.draining) return this.draining;
    const worker = async () => {
      let entry: Entry | undefined;
      while ((entry = this.queue.shift())) {
        try {
          await this.options.drive.checkFolderAccess(entry.folderId);
          entry.state = 'connected';
          entry.errorCode = null;
          entry.lastSuccessAt = this.clock();
        } catch (error) {
          Object.assign(entry, failure(error));
        }
        entry.checkedAt = this.clock();
        entry.pending = false;
      }
    };
    this.draining = Promise.all(Array.from({ length: DRIVE_STATUS_CONCURRENCY }, worker)).then(() => {
      this.draining = undefined;
      // A read may enqueue after workers finish but before this continuation runs.
      if (this.queue.length) return this.drain();
    });
    return this.draining;
  }
}

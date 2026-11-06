import type { DashboardDriveStatusReader } from './admin-dashboard.js';
import { DashboardNotFoundError } from './dashboard-store.js';
import { GoogleDriveError } from './google.js';
import { driveStatusQuerySchema, googleQuotaDtoSchema } from '../shared/contracts.js';
import type { DriveStatusQuery, DriveStatusResponse, GoogleAccountDto } from '../shared/contracts.js';

export const DRIVE_STATUS_MAX_ENTRIES = 100;
export const DRIVE_STATUS_CONCURRENCY = 2;
export const DRIVE_STATUS_REFRESH_MS = 60_000;
export const DRIVE_STATUS_FRESH_MS = 120_000;

type StatusDrive = {
  checkFolderAccess(folderId: string): Promise<unknown>;
  getAboutUser?: () => Promise<{ storageQuota: GoogleAccountDto['quota'];
    user?: { emailAddress: string; displayName: string } }>;
};
type AccountIdentity = Pick<GoogleAccountDto, 'email' | 'displayName'>;
export type StatusAccount = { id: string; rootFolderId: string; revision: string; usable: boolean };
type Destination = { accountId: string; folderId: string; revision: string; usable: boolean };
type Entry = Destination & {
  key: string;
  state: DriveStatusResponse['state'];
  checkedAt: number | null;
  lastSuccessAt: number | null;
  errorCode: DriveStatusResponse['errorCode'];
  pending: boolean;
  forceQuota?: boolean;
};
type QuotaEntry = { value: GoogleAccountDto['quota']; identity?: AccountIdentity; checkedAt: number | null; pending?: Promise<void> };

function failure(error: unknown): Pick<Entry, 'state' | 'errorCode'> {
  if (error instanceof GoogleDriveError) {
    if (error.code === 'DRIVE_AUTH_UNAVAILABLE') return { state: 'auth_error', errorCode: error.code };
    if (error.code === 'INVALID_FOLDER') return { state: 'permission_error', errorCode: 'DRIVE_UNAVAILABLE' };
    if (error.code === 'DRIVE_QUOTA_EXCEEDED') return { state: 'quota_exceeded', errorCode: error.code };
  }
  // Never store messages, response bodies, credentials, URLs or arbitrary error properties.
  return { state: 'unavailable', errorCode: 'DRIVE_UNAVAILABLE' };
}

/** Process-local probes only. Fresh account/revision reads, not this cache, authorize destinations. */
export class DriveStatusCache implements DashboardDriveStatusReader {
  private readonly entries = new Map<string, Entry>();
  private readonly quotas = new Map<string, QuotaEntry>();
  private readonly queue: Entry[] = [];
  private readonly maxEntries: number;
  private readonly clock: () => number;
  private scheduled = false;
  private draining: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly options: {
    drive?: StatusDrive;
    registry?: { forAccount(id: string | null, operation: 'check'): StatusDrive };
    defaultFolderId?: string;
    shares: { getShare(id: string): { folder_id: string; account_id?: string | null } | undefined | null };
    /** Must read SQLite each time, including current client revision; never a cached account list. */
    accounts?: () => readonly StatusAccount[];
    defaultAccountId?: () => string | undefined;
    clock?: () => number;
    maxEntries?: number;
  }) {
    if (options.defaultFolderId !== undefined) this.validateFolder(options.defaultFolderId);
    if (!options.drive && !options.registry) throw new TypeError('Missing Drive status provider');
    this.maxEntries = options.maxEntries ?? DRIVE_STATUS_MAX_ENTRIES;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 1 || this.maxEntries > DRIVE_STATUS_MAX_ENTRIES) {
      throw new TypeError('Invalid Drive status cache size');
    }
    this.clock = options.clock ?? Date.now;
  }

  getStatus(query: DriveStatusQuery): DriveStatusResponse {
    const filters = driveStatusQuerySchema.parse(query);
    const destination = this.destinationFor(filters.shareId);
    const entry = destination ? this.enqueue(destination) : undefined;
    const now = this.clock();
    return {
      generatedAt: new Date(now).toISOString(), scope: filters.shareId ? 'share' : 'default',
      shareId: filters.shareId ?? null, state: entry?.state ?? 'unknown',
      checkedAt: this.timestamp(entry?.checkedAt ?? null), lastSuccessAt: this.timestamp(entry?.lastSuccessAt ?? null),
      stale: entry?.checkedAt == null || now - entry.checkedAt > DRIVE_STATUS_FRESH_MS,
      errorCode: entry?.errorCode ?? null,
    };
  }

  /** Pure cached read: health endpoints neither enqueue nor call Google. */
  isReady(): boolean {
    if (this.stopped) return false;
    const accounts = this.accounts();
    if (accounts.length === 0) return true; // First-run setup, not a failed/disabled account.
    return accounts.some(account => {
      if (!account.usable) return false;
      const entry = this.entries.get(this.key(this.destination(account)));
      return entry?.state === 'connected' && entry.checkedAt !== null
        && this.clock() - entry.checkedAt <= DRIVE_STATUS_FRESH_MS;
    });
  }

  /** Quota is shared across folders, revision-scoped, and expires after 120 seconds. */
  getQuota(accountId: string): GoogleAccountDto['quota'] {
    const account = this.accounts().find(item => item.id === accountId);
    if (!account?.usable) return null;
    const quota = this.quotas.get(this.quotaKey(this.destination(account)));
    if (!quota || quota.checkedAt === null || this.clock() - quota.checkedAt >= DRIVE_STATUS_FRESH_MS) return null;
    return quota.value ? { ...quota.value } : null;
  }

  /** Identity is projected from the same bounded, revision/TTL-scoped about.get cache as quota. */
  getIdentity(accountId: string): AccountIdentity | null {
    const account = this.accounts().find(item => item.id === accountId);
    if (!account?.usable) return null;
    const cached = this.quotas.get(this.quotaKey(this.destination(account)));
    if (!cached?.identity || cached.checkedAt === null || this.clock() - cached.checkedAt >= DRIVE_STATUS_FRESH_MS) return null;
    return { ...cached.identity };
  }

  /** Pure revision-scoped read: listing accounts must not trigger probes. */
  getHealth(accountId: string): NonNullable<GoogleAccountDto['health']> {
    const account = this.accounts().find(item => item.id === accountId);
    if (!account?.usable) return { state: 'unknown' };
    const entry = this.entries.get(this.key(this.destination(account)));
    if (!entry || entry.checkedAt === null || this.clock() - entry.checkedAt >= DRIVE_STATUS_FRESH_MS) return { state: 'unknown' };
    if (entry.state === 'connected') return { state: 'connected' };
    if (entry.state === 'unknown') return { state: 'unknown' };
    return { state: 'error', errorCode: entry.errorCode === 'DRIVE_AUTH_UNAVAILABLE'
      || entry.errorCode === 'DRIVE_QUOTA_EXCEEDED' ? entry.errorCode : 'DRIVE_UNAVAILABLE' };
  }

  /** Reuse the successful OAuth about.get result, after root provisioning/activation. No Google calls. */
  seedAccount(accountId: string, value: GoogleAccountDto['quota']): void {
    const account = this.accounts().find(item => item.id === accountId);
    if (!account?.usable || this.stopped) return;
    const quota = value === null ? null : googleQuotaDtoSchema.parse(value);
    const destination = this.destination(account);
    this.validateFolder(destination.folderId);
    const key = this.key(destination);
    if (this.entries.get(key)?.pending) return;
    // Reuse the same bounded eviction policy without enqueuing a probe.
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const victim = [...this.entries.values()].find(item => !item.pending);
      if (!victim) return;
      this.entries.delete(victim.key);
    }
    const quotaKey = this.quotaKey(destination);
    if (!this.quotas.has(quotaKey) && this.quotas.size >= this.maxEntries) {
      const victim = [...this.quotas.entries()].find(([, item]) => !item.pending);
      if (!victim) return;
      this.quotas.delete(victim[0]);
    }
    const now = this.clock();
    this.entries.set(key, { ...destination, key, state: 'connected', checkedAt: now,
      lastSuccessAt: now, errorCode: null, pending: false });
    this.quotas.set(quotaKey, { value: quota ? { ...quota } : null, checkedAt: now });
  }

  /** Account roots get priority, then active shares and recently viewed folders. */
  refresh(activeShareIds: readonly string[] = []): Promise<void> {
    if (this.stopped) return Promise.resolve();
    for (const account of this.accounts()) this.enqueue(this.destination(account), true);
    for (const id of activeShareIds.slice(0, this.maxEntries)) {
      if (this.options.shares.getShare(id)) {
        const destination = this.destinationFor(id);
        if (destination) this.enqueue(destination);
      }
    }
    for (const entry of [...this.entries.values()].reverse()) {
      const account = this.accounts().find(item => item.id === entry.accountId);
      if (account) this.enqueue({ ...this.destination(account), folderId: entry.folderId });
    }
    return this.drain();
  }

  /** Explicit admin check: force only this root/its quota, reusing bounded single-flight probes. */
  async refreshAccount(accountId: string): Promise<void> {
    const account = this.accounts().find(item => item.id === accountId);
    if (!account?.usable || this.stopped) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    const entry = this.enqueue(this.destination(account), true, true);
    if (!entry) throw new GoogleDriveError('DRIVE_UNAVAILABLE');
    await this.drain();
    const current = this.accounts().find(item => item.id === accountId);
    if (!current?.usable || current.revision !== account.revision) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    if (entry.state !== 'connected') throw new GoogleDriveError(entry.errorCode === 'DRIVE_AUTH_UNAVAILABLE'
      || entry.errorCode === 'DRIVE_QUOTA_EXCEEDED' ? entry.errorCode : 'DRIVE_UNAVAILABLE');
  }

  /** Stop accepting refreshes and drain already admitted work before runtime teardown. */
  close(): Promise<void> {
    this.stopped = true;
    return this.drain();
  }

  private accounts(): readonly StatusAccount[] {
    return this.options.accounts?.() ?? (this.options.defaultFolderId
      ? [{ id: 'env', rootFolderId: this.options.defaultFolderId, revision: 'env', usable: true }] : []);
  }

  private destination(account: StatusAccount): Destination {
    return { accountId: account.id, folderId: account.rootFolderId, revision: account.revision, usable: account.usable };
  }

  private destinationFor(shareId?: string): Destination | undefined {
    const accounts = this.accounts();
    if (!shareId) {
      const id = this.options.defaultAccountId?.() ?? (this.options.defaultFolderId ? 'env' : undefined);
      const account = accounts.find(item => item.id === id);
      return account ? this.destination(account) : undefined;
    }
    const share = this.options.shares.getShare(shareId);
    if (!share) throw new DashboardNotFoundError();
    const accountId = share.account_id ?? 'env';
    const account = accounts.find(item => item.id === accountId);
    return { accountId, folderId: share.folder_id, revision: account?.revision ?? 'missing', usable: account?.usable ?? false };
  }

  private validateFolder(folderId: string): void {
    if (typeof folderId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/u.test(folderId)) throw new TypeError('Invalid Drive status folder');
  }

  private timestamp(value: number | null): string | null {
    return value === null ? null : new Date(value).toISOString();
  }

  private key(destination: Destination): string {
    return JSON.stringify([destination.accountId, destination.folderId, destination.revision]);
  }

  private quotaKey(destination: Destination): string {
    return JSON.stringify([destination.accountId, destination.revision]);
  }

  private enqueue(destination: Destination, priority = false, force = false): Entry | undefined {
    this.validateFolder(destination.folderId);
    const key = this.key(destination);
    let entry = this.entries.get(key);
    if (this.stopped) return entry;
    if (!destination.usable) return { ...destination, key, state: 'auth_error', checkedAt: null,
      lastSuccessAt: null, errorCode: 'DRIVE_AUTH_UNAVAILABLE', pending: false };
    if (!entry) {
      if (this.entries.size >= this.maxEntries) {
        // Never evict pending work: doing so allows duplicate probes and unbounded work.
        const roots = new Set(this.accounts().map(account => this.key(this.destination(account))));
        const victim = [...this.entries.values()].find(item => !item.pending && !roots.has(item.key));
        if (!victim) return undefined;
        this.entries.delete(victim.key);
      }
      entry = { ...destination, key, state: 'unknown', checkedAt: null, lastSuccessAt: null, errorCode: null, pending: false };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (force) entry.forceQuota = true;
    if (!entry.pending && (force || entry.checkedAt === null || this.clock() - entry.checkedAt >= DRIVE_STATUS_REFRESH_MS)) {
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

  private async refreshQuota(entry: Entry, drive: StatusDrive): Promise<void> {
    if (!drive.getAboutUser) return; // Compatibility with legacy embedded probe providers.
    const key = this.quotaKey(entry);
    let quota = this.quotas.get(key);
    if (quota?.pending) return quota.pending;
    if (!entry.forceQuota && quota?.checkedAt != null && this.clock() - quota.checkedAt < DRIVE_STATUS_FRESH_MS) return;
    if (!quota) {
      if (this.quotas.size >= this.maxEntries) {
        const victim = [...this.quotas.entries()].find(([, item]) => !item.pending);
        if (!victim) return;
        this.quotas.delete(victim[0]);
      }
      quota = { value: null, checkedAt: null };
      this.quotas.set(key, quota);
    }
    const target = quota;
    target.pending = (async () => {
      try {
        const about = await drive.getAboutUser!();
        // Keep decimal strings intact (including values beyond Number.MAX_SAFE_INTEGER).
        target.value = about.storageQuota ? { ...about.storageQuota } : null;
        // Copy only public identity fields, never the full upstream user/response object.
        target.identity = about.user && typeof about.user.emailAddress === 'string'
          && about.user.emailAddress.trim().length > 0 && about.user.emailAddress.length <= 320
          && typeof about.user.displayName === 'string' && about.user.displayName.length <= 200
          ? { email: about.user.emailAddress, displayName: about.user.displayName } : undefined;
        target.checkedAt = this.clock();
      } catch (error) {
        target.value = null;
        target.identity = undefined;
        target.checkedAt = null;
        throw error;
      }
    })().finally(() => { target.pending = undefined; });
    return target.pending;
  }

  private drain(): Promise<void> {
    if (this.draining) return this.draining;
    const worker = async () => {
      let entry: Entry | undefined;
      while ((entry = this.queue.shift())) {
        try {
          const current = this.accounts().find(account => account.id === entry!.accountId);
          if (!current?.usable || current.revision !== entry.revision) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
          const drive = this.options.registry?.forAccount(entry.accountId === 'env' ? null : entry.accountId, 'check') ?? this.options.drive!;
          await drive.checkFolderAccess(entry.folderId);
          await this.refreshQuota(entry, drive);
          entry.state = 'connected';
          entry.errorCode = null;
          entry.lastSuccessAt = this.clock();
        } catch (error) {
          Object.assign(entry, failure(error));
        }
        entry.checkedAt = this.clock();
        entry.pending = false;
        entry.forceQuota = false;
      }
    };
    this.draining = Promise.all(Array.from({ length: DRIVE_STATUS_CONCURRENCY }, worker)).then(() => {
      this.draining = undefined;
      if (this.queue.length) return this.drain();
    });
    return this.draining;
  }
}

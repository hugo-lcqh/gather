import { createShareRequestSchema, idempotencyKeySchema } from '../shared/contracts.js';
import type { CreateShareRequest, ErrorCode } from '../shared/contracts.js';
import { hashPin, verifyPin } from './auth.js';
import type { ShareRecord } from './db.js';
import { GoogleDriveError } from './google.js';
import type { GoogleDriveAdapter } from './google.js';
import { ShareCreationStore, matchesShareCreationRequest } from './share-creation-store.js';
import type { ShareCreationRequestRecord } from './share-creation-store.js';

export type ShareCreationDrive = Pick<GoogleDriveAdapter, 'checkFolderAccess' | 'generateFileId' | 'createFolder'>;
export interface ShareCreationServiceOptions {
  store: ShareCreationStore;
  drive?: ShareCreationDrive;
  registry?: { forAccount(accountId: string | null, operation: 'create'): ShareCreationDrive };
  rootFolderId?: string;
  instanceId: string;
}
/** Safe metadata for the route's existing error envelope; never includes request snapshots. */
export class ShareCreationError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly retryable = false, readonly retryAfterMs = 2000) {
    super(code);
  }
}

/** Forward-only provisioning: every upstream side effect uses a durable, fenced snapshot. */
export class ShareCreationService {
  private readonly store: ShareCreationStore;
  private readonly drive?: ShareCreationDrive;
  private readonly registry?: ShareCreationServiceOptions['registry'];
  private readonly rootFolderId?: string;
  private readonly instanceId: string;

  constructor(options: ShareCreationServiceOptions) {
    if (![options.instanceId, ...(options.rootFolderId === undefined ? [] : [options.rootFolderId])]
      .every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/u.test(value)) || (!options.drive && !options.registry)) {
      throw new TypeError('Invalid share creation configuration');
    }
    this.store = options.store;
    this.drive = options.drive;
    this.registry = options.registry;
    this.rootFolderId = options.rootFolderId;
    this.instanceId = options.instanceId;
  }

  private completed(record: ShareCreationRequestRecord): ShareRecord {
    const share = this.store.getCompletedShare(record.idempotency_key);
    if (!share) throw new ShareCreationError(409, 'CONFLICT');
    return share;
  }

  async create(input: CreateShareRequest, key: string): Promise<ShareRecord> {
    // Revalidate even for embedded callers, before hashing, reservation or Drive allocation.
    const parsed = createShareRequestSchema.parse(input);
    key = idempotencyKeySchema.parse(key);
    let record = this.store.get(key);
    if (!record) {
      const passcodeHash = parsed.passcode === undefined ? null : await hashPin(parsed.passcode);
      // Another caller may have reserved while the KDF ran. reserve returns its immutable snapshot.
      record = this.store.reserve({
        idempotency_key: key, folder_mode: parsed.folderMode === 'auto' ? 'auto' : 'manual',
        title: parsed.title, passcode_hash: passcodeHash,
        ...(parsed.folderMode === 'auto' ? { parent_folder_id: this.rootFolderId } : { folder_id: parsed.folderId }),
        max_file_bytes: parsed.maxFileBytes, expires_at: parsed.expiresAt,
        ...(parsed.accountId === undefined ? {} : { account_id: parsed.accountId === 'env' ? null : parsed.accountId }),
      }, this.rootFolderId !== undefined);
    }
    if (!matchesShareCreationRequest(record, parsed)
      || (record.passcode_hash !== null && !(await verifyPin(parsed.passcode, record.passcode_hash)))) {
      throw new ShareCreationError(409, 'CONFLICT');
    }
    if (record.state === 'completed') return this.completed(record);

    const claimed = this.store.claim(key);
    if (!claimed) {
      // A competing worker may have completed during PIN verification.
      const latest = this.store.get(key);
      if (latest?.state === 'completed') return this.completed(latest);
      throw new ShareCreationError(409, 'CONFLICT', true);
    }
    const token = claimed.lease_token!;
    record = claimed;
    try {
      const drive = this.registry ? this.registry.forAccount(record.account_id, 'create')
        : record.account_id === null ? this.drive : undefined;
      if (!drive) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
      if (record.folder_mode === 'auto') {
        if (record.folder_id === null) {
          const id = await drive.generateFileId();
          const saved = this.store.saveFolderId(key, token, id);
          if (!saved) throw new ShareCreationError(409, 'CONFLICT', true);
          record = saved;
        }
        // createFolder verifies an existing exact ID, or creates and verifies that same ID.
        // It also checks parent access; never substitute the current environment's root on recovery.
        const folder = await drive.createFolder({
          folderId: record.folder_id!, parentFolderId: record.parent_folder_id!, name: record.folder_name!,
          requestId: record.request_id, instanceId: this.instanceId,
        });
        if (folder.folderId !== record.folder_id) throw new ShareCreationError(409, 'CONFLICT');
      } else {
        await drive.checkFolderAccess(record.folder_id!);
      }
      const share = this.store.complete(key, token);
      if (!share) throw new ShareCreationError(409, 'CONFLICT', true);
      return share;
    } finally {
      // Token-fenced: a stale network call cannot unlock a successor's lease.
      // Completion already clears the lease atomically; this is a no-op on success.
      this.store.release(key, token);
    }
  }
}

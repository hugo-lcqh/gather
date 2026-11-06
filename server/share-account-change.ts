import { changeShareAccountRequestSchema, uuidV4Schema } from '../shared/contracts.js';
import type { ChangeShareAccountRequest, ErrorCode } from '../shared/contracts.js';
import type { ShareRecord, UploaderDatabase } from './db.js';
import { assertAccountOperation } from './drive-registry.js';
import type { GoogleAccountRecord } from './google-accounts-store.js';
import { GoogleDriveError } from './google.js';
import type { GoogleDriveAdapter } from './google.js';

export type ShareAccountChangeDrive = Pick<GoogleDriveAdapter, 'generateFileId' | 'createFolder'>;
export interface ShareAccountChangeServiceOptions {
  db: UploaderDatabase;
  registry: { forAccount(accountId: string | null, operation: 'create'): ShareAccountChangeDrive };
  /** DRIVE_FOLDER_ID, only available when the env account is configured. */
  rootFolderId?: string;
  instanceId: string;
}

export class ShareAccountChangeError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode) {
    super(code);
    this.name = 'ShareAccountChangeError';
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/u.test(value);
}

/** Switching changes only the share; existing uploads retain their own destination snapshots. */
export class ShareAccountChangeService {
  constructor(private readonly options: ShareAccountChangeServiceOptions) {
    if (!validId(options.instanceId) || (options.rootFolderId !== undefined && !validId(options.rootFolderId))) {
      throw new TypeError('Invalid share account change configuration');
    }
  }

  private rootFor(accountId: string | null): string {
    if (accountId === null) {
      if (!this.options.rootFolderId) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
      return this.options.rootFolderId;
    }
    const row = this.options.db.connection.prepare('SELECT status,disabled,root_folder_id FROM google_accounts WHERE id = ?')
      .get(accountId) as (Pick<GoogleAccountRecord, 'status' | 'root_folder_id'> & { disabled: number }) | undefined;
    if (!row) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    assertAccountOperation(row.status, 'create', row.disabled !== 0);
    if (!validId(row.root_folder_id)) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    return row.root_folder_id;
  }

  async change(shareId: string, input: ChangeShareAccountRequest): Promise<ShareRecord> {
    shareId = uuidV4Schema.parse(shareId);
    // Embedded callers must meet the same trust boundary as the HTTP route.
    const parsed = changeShareAccountRequestSchema.parse(input);
    const { db, registry, instanceId } = this.options;
    const share = db.getShare(shareId);
    if (!share) throw new ShareAccountChangeError(404, 'NOT_FOUND');
    const current = share.account_id ?? null;
    const expected = parsed.expectedAccountId === 'env' ? null : parsed.expectedAccountId;
    const target = parsed.accountId === 'env' ? null : parsed.accountId;
    if (current !== expected) throw new ShareAccountChangeError(409, 'SHARE_ACCOUNT_CHANGED');
    if (target === current) return share;

    const parentFolderId = this.rootFor(target);
    const drive = registry.forAccount(target, 'create');
    // No SQLite transaction spans Google calls. There is deliberately no transfer ledger.
    const folderId = await drive.generateFileId();
    if (!validId(folderId)) throw new GoogleDriveError('DRIVE_UNAVAILABLE');
    const folder = await drive.createFolder({
      folderId, parentFolderId, name: share.title, instanceId,
      // Adapter provenance uses the allocated folder ID, not a client request/replay key.
      requestId: folderId,
    });
    if (folder.folderId !== folderId) throw new GoogleDriveError('FOLDER_MISMATCH');

    // ponytail: a crash or losing CAS may leave an empty orphan folder. Never move/delete Drive data.
    return db.transaction(() => {
      // A disable/delete during the network call must not attach a new share to that account.
      this.rootFor(target);
      const result = db.connection.prepare(`UPDATE shares SET account_id = ?, folder_id = ?
        WHERE id = ? AND account_id IS ? AND folder_id = ?`)
        .run(target, folderId, shareId, current, share.folder_id);
      if (result.changes !== 1) throw new ShareAccountChangeError(409, 'SHARE_ACCOUNT_CHANGED');
      return db.getShare(shareId)!;
    });
  }
}

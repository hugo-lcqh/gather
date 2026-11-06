import { GoogleAccountsStore, GoogleAccountsStoreError } from './google-accounts-store.js';
import type { GoogleAccountRecord, GoogleOAuthClient } from './google-accounts-store.js';
import { GoogleDriveAdapter, GoogleDriveError } from './google.js';
import type { GoogleCredentials } from './google.js';
import type { GoogleCallbackErrorCode } from '../shared/contracts.js';
import type { DriveStatusCache } from './drive-status.js';

// Bind by store identity so independently constructed OAuth/router services share only their own cache.
const statusCaches = new WeakMap<GoogleAccountsStore, Pick<DriveStatusCache, 'seedAccount'>>();
export function bindGoogleAccountStatusCache(store: GoogleAccountsStore, cache: Pick<DriveStatusCache, 'seedAccount'>): void {
  statusCaches.set(store, cache);
}

export class GoogleConnectError extends Error {
  constructor(readonly code: GoogleCallbackErrorCode) {
    super(code);
    this.name = 'GoogleConnectError';
  }
}

/** Never expose an upstream message (including errors thrown by an injected transport). */
export function safeGoogleConnectError(error: unknown): GoogleConnectError {
  if (error instanceof GoogleConnectError) return error;
  if (error instanceof GoogleAccountsStoreError) {
    if (error.code === 'ACCOUNT_LIMIT_REACHED' || error.code === 'OAUTH_STATE_INVALID') return new GoogleConnectError(error.code);
    return new GoogleConnectError('DRIVE_AUTH_UNAVAILABLE');
  }
  if (error instanceof GoogleDriveError && error.code === 'DRIVE_AUTH_UNAVAILABLE') return new GoogleConnectError(error.code);
  return new GoogleConnectError('DRIVE_UNAVAILABLE');
}

export type GoogleProvisioningDrive = Pick<GoogleDriveAdapter, 'getAboutUser' | 'generateFileId' | 'createAppRootFolder'>;
export interface GoogleAccountProvisioningOptions {
  instanceId: string;
  createDrive?: (credentials: GoogleCredentials) => GoogleProvisioningDrive;
  fetch?: typeof fetch;
}

/** Recovery is an explicit reconnect, not a lease or a maintenance job (D2). */
export class GoogleAccountProvisioningService {
  private readonly createDrive: (credentials: GoogleCredentials) => GoogleProvisioningDrive;
  constructor(private readonly store: GoogleAccountsStore, private readonly options: GoogleAccountProvisioningOptions) {
    if (!/^[A-Za-z0-9_-]{1,200}$/u.test(options.instanceId)) throw new TypeError('Invalid instance ID');
    this.createDrive = options.createDrive ?? ((credentials) => new GoogleDriveAdapter(credentials, { fetch: options.fetch }));
  }

  async connect(client: GoogleOAuthClient, refreshToken: string): Promise<GoogleAccountRecord> {
    try {
      const drive = this.createDrive({ type: 'oauth', clientId: client.clientId, clientSecret: client.clientSecret, refreshToken });
      const about = await drive.getAboutUser();
      const existing = this.store.listAccounts().map((row) => this.store.getAccount(row.id)!)
        .find((row) => row.permission_id === about.user.permissionId);
      const rootFolderId = existing?.root_folder_id ?? await drive.generateFileId();
      // A client changed while Google was in flight must not commit an obsolete grant.
      const currentClient = this.store.getClient();
      if (!currentClient || currentClient.clientId !== client.clientId || currentClient.clientSecret !== client.clientSecret) {
        throw new GoogleConnectError('DRIVE_AUTH_UNAVAILABLE');
      }
      // upsertAccount performs the permission-ID uniqueness and 10-account check in an IMMEDIATE transaction.
      let account = this.store.upsertAccount({ email: about.user.emailAddress, displayName: about.user.displayName,
        permissionId: about.user.permissionId, oauthClientId: client.clientId, refreshToken, rootFolderId });
      if (account.status === 'provisioning') {
        // ID and request marker are durable BEFORE POST. A crash retries exact-ID GET/POST via the adapter.
        await drive.createAppRootFolder({ folderId: account.root_folder_id,
          requestId: account.root_folder_request_id, instanceId: this.options.instanceId });
        // Revision CAS fences reconnect/delete/client-change completions without holding a DB lock over Google.
        account = this.store.activateAccount(account.id, account.updated_at);
      }
      statusCaches.get(this.store)?.seedAccount(account.id, about.storageQuota);
      return account;
    } catch (error) { throw safeGoogleConnectError(error); }
  }
}

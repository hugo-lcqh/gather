import type { GoogleAccountRecord } from './google-accounts-store.js';
import { GOOGLE_ACCOUNT_LIMIT, GoogleAccountsStore } from './google-accounts-store.js';
import { GoogleDriveAdapter, GoogleDriveError, googleCredentialsFromEnv } from './google.js';

export type DriveOperation = 'create' | 'verify' | 'check';

/** Services can check admission before allocating IDs or persisting a new upload. */
export function assertAccountOperation(status: GoogleAccountRecord['status'], operation: DriveOperation, disabled = false): void {
  if (status !== 'active' || (operation === 'create' && disabled)) {
    throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
  }
}

/** Public adapter surface, so tests and other implementations need no Google credentials. */
export type RegistryDriveAdapter = Pick<GoogleDriveAdapter, keyof GoogleDriveAdapter>;

/** NULL always means historical env provenance, never the default account. */
export interface DriveRegistry {
  forAccount(accountId: string | null, operation?: DriveOperation): RegistryDriveAdapter;
}

/** Legacy env credentials retain their existing parsing and token-cache behavior. */
export class EnvDriveRegistry implements DriveRegistry {
  constructor(private readonly envDrive: RegistryDriveAdapter) {}

  /** Keep the existing OAuth/service-account parsing and adapter behavior unchanged. */
  static fromEnv(
    env: NodeJS.ProcessEnv = process.env,
    options: ConstructorParameters<typeof GoogleDriveAdapter>[1] = {},
  ): EnvDriveRegistry {
    return new EnvDriveRegistry(new GoogleDriveAdapter(googleCredentialsFromEnv(env), options));
  }

  forAccount(accountId: string | null): RegistryDriveAdapter {
    // NULL is historical env provenance, never a missing/unknown DB account fallback.
    if (accountId !== null && accountId !== 'env') throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    return this.envDrive;
  }
}

type AdapterOptions = Omit<ConstructorParameters<typeof GoogleDriveAdapter>[1], 'onAuthFailure'>;
interface CachedAccountDrive {
  revision: string;
  clientRevision: string | null;
  clientSource: 'env' | 'db';
  drive: GoogleDriveAdapter;
  guarded: RegistryDriveAdapter;
}

/** SQLite is authoritative; local mutation notifications only evict cached credentials sooner. */
export class DbDriveRegistry implements DriveRegistry {
  private readonly adapters = new Map<string, CachedAccountDrive>();

  constructor(
    private readonly store: GoogleAccountsStore,
    private readonly envDrive?: RegistryDriveAdapter,
    private readonly options: AdapterOptions = {},
  ) {
    store.onAccountsChanged(() => this.adapters.clear());
  }

  /** Includes the one fixed env adapter, which is not stored in the DB-account map. */
  get cacheSize(): number { return this.adapters.size + (this.envDrive ? 1 : 0); }

  private prune(): void {
    for (const [id, entry] of this.adapters) {
      const row = this.store.getAccount(id);
      if (!row || row.status === 'deleted' || row.updated_at !== entry.revision) this.adapters.delete(id);
    }
  }

  forAccount(accountId: string | null, operation: DriveOperation = 'verify'): RegistryDriveAdapter {
    this.prune();
    if (accountId === null || accountId === 'env') {
      if (!this.envDrive) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
      return this.envDrive;
    }
    return this.resolve(accountId, operation).guarded;
  }

  private resolve(accountId: string, operation: DriveOperation): CachedAccountDrive {
    this.prune();
    let row: GoogleAccountRecord | undefined;
    try { row = this.store.getAccount(accountId); } catch { /* Invalid IDs are not env aliases. */ }
    if (!row || row.status === 'deleted') {
      this.adapters.delete(accountId);
      throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    }
    const cached = this.adapters.get(accountId);
    if (cached?.revision !== row.updated_at) this.adapters.delete(accountId);
    assertAccountOperation(row.status, operation, row.disabled);

    let client: ReturnType<GoogleAccountsStore['getClient']>;
    try { client = this.store.getClient(); } catch { return this.unavailable(row); }
    if (!client || client.clientId !== row.oauth_client_id) return this.unavailable(row);
    if (cached?.revision === row.updated_at && cached.clientRevision === client.updatedAt && cached.clientSource === client.source) return cached;
    this.adapters.delete(accountId);

    let credentials: ReturnType<GoogleAccountsStore['getAccountCredentials']>;
    try { credentials = this.store.getAccountCredentials(accountId); } catch { return this.unavailable(row); }
    // Another process may reconnect between the two reads. Never label newer credentials
    // with an older revision or let an old auth failure disable a new grant.
    if (this.store.getAccount(accountId)?.updated_at !== row.updated_at) throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
    if (credentials.oauthClientId !== client.clientId) return this.unavailable(row);
    const drive = new GoogleDriveAdapter({ type: 'oauth', clientId: client.clientId,
      clientSecret: client.clientSecret, refreshToken: credentials.refreshToken }, {
      ...this.options, onAuthFailure: () => {
        const currentClient = this.store.getClient();
        if (currentClient?.clientId === client.clientId && currentClient.updatedAt === client.updatedAt && currentClient.source === client.source) {
          this.store.markNeedsReauth(accountId, row.updated_at);
        }
      },
    });
    // Method-level guards also protect existing callers that do not yet pass an
    // explicit admission operation, and adapters retained across disable/reconnect.
    const guarded: RegistryDriveAdapter = {
      generateFileId: async () => this.resolve(accountId, 'create').drive.generateFileId(),
      createFolder: async (input) => this.resolve(accountId, 'create').drive.createFolder(input),
      createAppRootFolder: async (input) => this.resolve(accountId, 'create').drive.createAppRootFolder(input),
      createResumableUploadSession: async (input) => this.resolve(accountId, 'create').drive.createResumableUploadSession(input),
      verifyFile: async (input) => this.resolve(accountId, 'verify').drive.verifyFile(input),
      checkFolderAccess: async (folderId) => this.resolve(accountId, 'check').drive.checkFolderAccess(folderId),
      getAboutUser: async () => this.resolve(accountId, 'check').drive.getAboutUser(),
    };
    const entry = { revision: row.updated_at, clientRevision: client.updatedAt, clientSource: client.source, drive, guarded };
    // Defensive bound even if externally written rows exceed the store's admission limit.
    if (this.adapters.size >= GOOGLE_ACCOUNT_LIMIT) this.adapters.delete(this.adapters.keys().next().value!);
    this.adapters.set(accountId, entry);
    return entry;
  }

  private unavailable(row: GoogleAccountRecord): never {
    this.adapters.delete(row.id);
    this.store.markNeedsReauth(row.id, row.updated_at);
    throw new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE');
  }
}

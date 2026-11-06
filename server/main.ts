import 'dotenv/config';
import type { Express } from 'express';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AuthService } from './auth.js';
import { createApp } from './app.js';
import { UploaderDatabase } from './db.js';
import { DashboardStore } from './dashboard-store.js';
import { DriveStatusCache } from './drive-status.js';
import { UploadTelemetryStore } from './upload-telemetry.js';
import { DbDriveRegistry, EnvDriveRegistry } from './drive-registry.js';
import { GoogleAccountsStore } from './google-accounts-store.js';
import { GoogleAccountProvisioningService } from './google-account-provisioning.js';
import { GoogleOAuthService } from './google-oauth.js';
import { SecretCipher } from './secret-cipher.js';
import { reconcileUploads } from './reconcile.js';
import { validateOrigin } from './security.js';
import { SessionCipher } from './upload-store.js';
import { UploadService } from './uploads.js';
import { ShareCreationStore } from './share-creation-store.js';
import { ShareCreationService } from './share-creation.js';
import { ShareAccountChangeService } from './share-account-change.js';

export function configuredPort(value: string | undefined): number {
  if (value === undefined) return 3000;
  if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > 65535) throw new TypeError('Invalid PORT');
  return Number(value);
}

/** One background job at a time; shutdown drains HTTP and work before closing SQLite. */
export async function startServer(options: {
  app: Express; port: number; host?: string; runMaintenance: () => Promise<void>;
  close: () => void | Promise<void>; maintenanceMs?: number;
}) {
  const interval = options.maintenanceMs ?? 60_000;
  if (!Number.isSafeInteger(interval) || interval < 1) throw new TypeError('Invalid maintenance interval');
  const server = options.app.listen(options.port, options.host ?? '0.0.0.0');
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.once('listening', () => { server.removeListener('error', reject); resolveListen(); });
  });
  let stopping = false;
  let active: Promise<void> | undefined;
  const tick = () => {
    if (stopping || active) return;
    active = Promise.resolve().then(options.runMaintenance)
      .catch(() => { process.stderr.write('Runtime maintenance unavailable\n'); })
      .finally(() => { active = undefined; });
  };
  const timer = setInterval(tick, interval);
  timer.unref();
  tick();
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (closing) return closing;
    stopping = true;
    clearInterval(timer);
    closing = (async () => {
      await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
      await active;
      await options.close();
    })();
    return closing;
  };
  return { server, shutdown };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Empty optional Google values are absent, including placeholders from existing env files.
  env = { ...env };
  for (const name of ['DRIVE_FOLDER_ID', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN',
    'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY', 'GOOGLE_WEB_CLIENT_ID', 'GOOGLE_WEB_CLIENT_SECRET']) {
    if (env[name] !== undefined && !env[name]?.trim()) delete env[name];
  }
  const port = configuredPort(env.PORT);
  const appOrigin = validateOrigin(env.APP_ORIGIN ?? '');
  const encodedKey = env.UPLOAD_URL_ENCRYPTION_KEY ?? '';
  // A 32-byte key is accepted as canonical hex or base64, never silently truncated.
  const key = /^[a-fA-F0-9]{64}$/u.test(encodedKey) ? Buffer.from(encodedKey, 'hex') : Buffer.from(encodedKey, 'base64');
  if (key.length !== 32 || (!/^[a-fA-F0-9]{64}$/u.test(encodedKey) && key.toString('base64') !== encodedKey)) throw new TypeError('Invalid encryption key');
  if (!env.DATABASE_PATH || env.DATABASE_PATH === ':memory:') throw new TypeError('Persistent DATABASE_PATH required');
  const folderId = env.DRIVE_FOLDER_ID;
  const legacyKeys = ['DRIVE_FOLDER_ID', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN',
    'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY'] as const;
  // Absence enables setup; a supplied but incomplete legacy configuration must never silently fall back.
  const hasEnvAccount = legacyKeys.some(name => env[name] !== undefined);
  if (hasEnvAccount && (!folderId || !/^[A-Za-z0-9_-]{1,200}$/u.test(folderId))) throw new TypeError('Invalid DRIVE_FOLDER_ID');
  const webClientId = env.GOOGLE_WEB_CLIENT_ID, webClientSecret = env.GOOGLE_WEB_CLIENT_SECRET;
  if ((webClientId !== undefined || webClientSecret !== undefined) && (!webClientId?.trim() || !webClientSecret?.trim())) {
    throw new TypeError('Incomplete Google Web client configuration');
  }
  const databasePath = resolve(env.DATABASE_PATH);
  mkdirSync(dirname(databasePath), { recursive: true });
  // Construction applies all schema migrations before services can access the DB.
  const db = new UploaderDatabase(databasePath);
  let driveStatus: DriveStatusCache | undefined;
  try {
    const auth = new AuthService({ shares: db, adminPassword: env.ADMIN_PASSWORD, sessionPepper: env.SESSION_PEPPER });
    const oauthKeys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'] as const;
    const serviceKeys = ['GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY'] as const;
    const hasOauth = oauthKeys.some(name => env[name] !== undefined);
    const hasService = serviceKeys.some(name => env[name] !== undefined);
    if ((hasOauth && (!oauthKeys.every(name => env[name]?.trim()) || hasService))
      || (hasService && !serviceKeys.every(name => env[name]?.trim()))) throw new TypeError('Incomplete Google Drive configuration');
    const drive = hasEnvAccount ? EnvDriveRegistry.fromEnv(env, { appOrigin }).forAccount(null) : undefined;
    const store = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, key]]), 1), {
      envAccountConfigured: hasEnvAccount, envWebClient: { clientId: webClientId, clientSecret: webClientSecret },
    });
    const driveRegistry = new DbDriveRegistry(store, drive, { appOrigin });
    const instanceId = env.UPLOADER_INSTANCE_ID ?? 'team-uploader';
    const oauth = new GoogleOAuthService(store, new GoogleAccountProvisioningService(store, { instanceId }), { appOrigin });
    const uploads = new UploadService({ db, driveRegistry, cipher: new SessionCipher(new Map([[1, key]]), 1), instanceId });
    const shareCreation = new ShareCreationService({ store: new ShareCreationStore(db, undefined, () => store.getClientId()), registry: driveRegistry,
      rootFolderId: folderId, instanceId });
    const shareAccountChange = new ShareAccountChangeService({ db, registry: driveRegistry, rootFolderId: folderId, instanceId });
    const telemetry = new UploadTelemetryStore();
    const dashboard = new DashboardStore(db, { telemetry });
    const status = driveStatus = new DriveStatusCache({ registry: driveRegistry, defaultFolderId: folderId, shares: db,
      defaultAccountId: () => store.getDefaultAccountId() ?? undefined,
      accounts: () => {
        // Include the current client revision: cached success must not survive a client change.
        let client: ReturnType<GoogleAccountsStore['getClient']>;
        try { client = store.getClient(); } catch { /* Fail closed without leaking cipher failures. */ }
        const accounts = store.listAccounts().map(account => {
          const row = store.getAccount(account.id)!;
          return { id: row.id, rootFolderId: row.root_folder_id,
            revision: JSON.stringify([row.updated_at, client?.source, client?.updatedAt, client?.clientId]),
            usable: row.status === 'active' && client?.clientId === row.oauth_client_id };
        });
        if (drive && folderId) accounts.unshift({ id: 'env', rootFolderId: folderId, revision: 'env', usable: true });
        return accounts;
      },
    });
    let stopping = false;
    const app = createApp({ appOrigin, auth, uploads, shareCreation, shareAccountChange, driveRegistry, telemetry, dashboard, driveStatus: status,
      googleAccounts: { store, oauth, registry: driveRegistry, driveStatus: status, envAccount: drive && folderId ? () => ({
        id: 'env', email: 'env', displayName: 'Environment', status: 'active', isDefault: false,
        rootFolderId: folderId, shareCount: (db.connection.prepare('SELECT count(*) AS count FROM shares WHERE account_id IS NULL').get() as { count: number }).count,
        quota: status.getQuota('env'),
      }) : undefined },
      isReady: () => !stopping && status.isReady() });
    const runtime = await startServer({ app, port, close: async () => {
      await status.close();
      db.close();
    }, runMaintenance: async () => {
      const active = db.connection.prepare('SELECT DISTINCT share_id FROM uploads WHERE reserved_bytes > 0 AND share_id IS NOT NULL LIMIT 100')
        .all() as { share_id: string }[];
      // Folder probes are bounded/single-flight in the cache, never a prerequisite for reconcile.
      void status.refresh(active.map(row => row.share_id)).catch(() => { /* Cached checks expire fail-closed. */ });
      await reconcileUploads({ service: uploads });
    } });
    const stop = () => {
      if (stopping) return;
      stopping = true;
      // An upstream call or client cannot hold shutdown open indefinitely.
      const deadline = setTimeout(() => { process.stderr.write('Shutdown deadline exceeded\n'); process.exit(1); }, 30_000);
      deadline.unref();
      void runtime.shutdown().then(() => {
        clearTimeout(deadline);
        process.removeListener('SIGTERM', stop);
        process.removeListener('SIGINT', stop);
      }).catch(() => { process.stderr.write('Shutdown failed\n'); process.exit(1); });
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    process.stdout.write(`Server listening on port ${port}\n`);
  } catch (error) { await driveStatus?.close(); db.close(); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => { process.stderr.write('Server startup failed; check runtime configuration\n'); process.exitCode = 1; });
}

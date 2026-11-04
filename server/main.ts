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
import { GoogleDriveAdapter, googleCredentialsFromEnv } from './google.js';
import { reconcileUploads } from './reconcile.js';
import { validateOrigin } from './security.js';
import { SessionCipher } from './upload-store.js';
import { UploadService } from './uploads.js';
import { ShareCreationStore } from './share-creation-store.js';
import { ShareCreationService } from './share-creation.js';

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
  const port = configuredPort(env.PORT);
  const appOrigin = validateOrigin(env.APP_ORIGIN ?? '');
  const encodedKey = env.UPLOAD_URL_ENCRYPTION_KEY ?? '';
  // A 32-byte key is accepted as canonical hex or base64, never silently truncated.
  const key = /^[a-fA-F0-9]{64}$/u.test(encodedKey) ? Buffer.from(encodedKey, 'hex') : Buffer.from(encodedKey, 'base64');
  if (key.length !== 32 || (!/^[a-fA-F0-9]{64}$/u.test(encodedKey) && key.toString('base64') !== encodedKey)) throw new TypeError('Invalid encryption key');
  if (!env.DATABASE_PATH || env.DATABASE_PATH === ':memory:') throw new TypeError('Persistent DATABASE_PATH required');
  const folderId = env.DRIVE_FOLDER_ID;
  if (!folderId || !/^[A-Za-z0-9_-]{1,200}$/u.test(folderId)) throw new TypeError('Invalid DRIVE_FOLDER_ID');
  const databasePath = resolve(env.DATABASE_PATH);
  mkdirSync(dirname(databasePath), { recursive: true });
  // Construction applies all schema migrations before services can access the DB.
  const db = new UploaderDatabase(databasePath);
  let driveStatus: DriveStatusCache | undefined;
  try {
    const auth = new AuthService({ shares: db, adminPassword: env.ADMIN_PASSWORD, sessionPepper: env.SESSION_PEPPER });
    const drive = new GoogleDriveAdapter(googleCredentialsFromEnv(env), { appOrigin });
    const instanceId = env.UPLOADER_INSTANCE_ID ?? 'team-uploader';
    const uploads = new UploadService({ db, drive, cipher: new SessionCipher(new Map([[1, key]]), 1), instanceId });
    const shareCreation = new ShareCreationService({ store: new ShareCreationStore(db), drive, rootFolderId: folderId, instanceId });
    const telemetry = new UploadTelemetryStore();
    const dashboard = new DashboardStore(db, { telemetry });
    const status = driveStatus = new DriveStatusCache({ drive, defaultFolderId: folderId, shares: db });
    let provisionedUntil = 0;
    let stopping = false;
    const app = createApp({ appOrigin, auth, uploads, shareCreation, telemetry, dashboard, driveStatus: status,
      isReady: () => !stopping && Date.now() < provisionedUntil });
    const runtime = await startServer({ app, port, close: async () => {
      await status.close();
      db.close();
    }, runMaintenance: async () => {
      const active = db.connection.prepare('SELECT DISTINCT share_id FROM uploads WHERE reserved_bytes > 0 AND share_id IS NOT NULL LIMIT 100')
        .all() as { share_id: string }[];
      // Folder probes are bounded/single-flight in the cache, never a prerequisite for reconcile.
      void status.refresh(active.map(row => row.share_id)).then(() => {
        const snapshot = status.getStatus({});
        provisionedUntil = snapshot.state === 'connected' && snapshot.checkedAt
          ? Date.parse(snapshot.checkedAt) + 120_000 : 0;
      }).catch(() => { provisionedUntil = 0; });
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

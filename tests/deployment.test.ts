import Database from 'better-sqlite3';
import { parse } from 'dotenv';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as appModule from '../server/app.js';
import { EnvDriveRegistry } from '../server/drive-registry.js';
import { EventEmitter } from 'node:events';
import { DriveStatusCache } from '../server/drive-status.js';
import { GoogleDriveAdapter } from '../server/google.js';
import { UploaderDatabase } from '../server/db.js';
import { configuredPort, main } from '../server/main.js';

describe('deployment and containerization contracts', () => {
  const root = resolve('.');
  const dockerfilePath = resolve(root, 'Dockerfile');
  const dockerignorePath = resolve(root, '.dockerignore');
  const googleSetupDocPath = resolve(root, 'docs/google-setup.md');
  const operationsDocPath = resolve(root, 'docs/operations.md');

  it('provides all expected deployment and documentation artifacts', () => {
    expect(existsSync(dockerfilePath)).toBe(true);
    expect(existsSync(dockerignorePath)).toBe(true);
    expect(existsSync(googleSetupDocPath)).toBe(true);
    expect(existsSync(operationsDocPath)).toBe(true);
  });

  describe('Dockerfile multi-stage security contract', () => {
    const dockerfile = readFileSync(dockerfilePath, 'utf8');

    it('implements multi-stage build separating compilation from runtime', () => {
      expect(dockerfile).toMatch(/FROM\s+node:[0-9.]+(-[a-z0-9-]+)?\s+AS\s+build/iu);
      expect(dockerfile).toMatch(/FROM\s+node:[0-9.]+(-[a-z0-9-]+)?\s+AS\s+runtime/iu);
      expect(dockerfile).toMatch(/COPY\s+--from=build/u);
    });

    it('enforces non-root execution and sets unprivileged user', () => {
      expect(dockerfile).toMatch(/USER\s+(1000:1000|node(:node)?)/u);
      expect(dockerfile).not.toMatch(/USER\s+root\s*$/mu);
    });

    it('declares persistent volume and sets appropriate database permissions', () => {
      expect(dockerfile).toMatch(/VOLUME\s+\[.*\/app\/data.*\]/u);
      expect(dockerfile).toMatch(/DATABASE_PATH=\/app\/data\/uploader\.sqlite/u);
      expect(dockerfile).toMatch(/chown.*node:node.*\/app\/data/u);
    });

    it('bundles SQLite schema required for standalone runtime migration', () => {
      expect(dockerfile).toMatch(/server\/schema\.sql/u);
    });

    it('configures healthcheck probe against cached ready endpoint without calling Google directly', () => {
      expect(dockerfile).toMatch(/HEALTHCHECK/u);
      expect(dockerfile).toMatch(/\/health\/ready/u);
      expect(dockerfile).toMatch(/STOPSIGNAL\s+SIGTERM/u);
    });

    it('never embeds secret environment variables or runtime credentials in build instructions', () => {
      expect(dockerfile).not.toMatch(/GOOGLE_CLIENT_SECRET/u);
      expect(dockerfile).not.toMatch(/GOOGLE_REFRESH_TOKEN/u);
      expect(dockerfile).not.toMatch(/UPLOAD_URL_ENCRYPTION_KEY/u);
      expect(dockerfile).not.toMatch(/ADMIN_PASSWORD/u);
      expect(dockerfile).not.toMatch(/SESSION_PEPPER/u);
      expect(dockerfile).not.toMatch(/ARG\s+.*SECRET/iu);
    });
  });

  describe('.dockerignore hygiene contract', () => {
    const dockerignore = readFileSync(dockerignorePath, 'utf8');

    it('ignores local environment files and secrets', () => {
      expect(dockerignore).toMatch(/\.env(\n|$|\/\*|\*)/u);
      expect(dockerignore).toMatch(/\*\.key/u);
      expect(dockerignore).toMatch(/\*\.pem/u);
      expect(dockerignore).toMatch(/credentials/u);
    });

    it('ignores local node_modules, build caches, and test artifacts', () => {
      expect(dockerignore).toMatch(/node_modules/u);
      expect(dockerignore).toMatch(/dist/u);
      expect(dockerignore).toMatch(/tests/u);
      expect(dockerignore).toMatch(/coverage/u);
    });

    it('ignores local SQLite database files and persistent volume dirs', () => {
      expect(dockerignore).toMatch(/data\//u);
      expect(dockerignore).toMatch(/\*\.sqlite/u);
      expect(dockerignore).toMatch(/\*\.db/u);
    });
  });

  describe('docs/google-setup.md documentation contract', () => {
    const doc = readFileSync(googleSetupDocPath, 'utf8');

    it('contains bilingual Vietnamese and English sections', () => {
      expect(doc).toMatch(/Hướng dẫn từng bước \(Tiếng Việt\)/u);
      expect(doc).toMatch(/Step-by-Step Instructions \(English\)/u);
    });

    it('documents Google Cloud Project creation and Drive API enablement', () => {
      expect(doc).toMatch(/Google Cloud Console/u);
      expect(doc).toMatch(/Google Drive API/u);
      expect(doc).toMatch(/OAuth consent screen/iu);
    });

    it('explains acquiring Client ID, Client Secret, and offline Refresh Token', () => {
      expect(doc).toMatch(/GOOGLE_CLIENT_ID/u);
      expect(doc).toMatch(/GOOGLE_CLIENT_SECRET/u);
      expect(doc).toMatch(/GOOGLE_REFRESH_TOKEN/u);
      expect(doc).toMatch(/refresh_token/iu);
      expect(doc).toMatch(/access_type=offline/u);
      expect(doc).toMatch(/prompt=consent/u);
    });

    it('enforces drive.file scope and warns against Service Account ownership mismatch', () => {
      expect(doc).toMatch(/https:\/\/www\.googleapis\.com\/auth\/drive\.file/u);
      expect(doc).toMatch(/Service Account/u);
      expect(doc).toMatch(/7\s*ngày|7\s*days/iu);
      expect(doc).toMatch(/tools\/google-bootstrap\.ts/u);
    });
  });

  describe('docs/operations.md runbook contract', () => {
    const doc = readFileSync(operationsDocPath, 'utf8');

    it('covers all mandatory runtime environment variables and secrets', () => {
      const requiredVars = [
        'APP_ORIGIN',
        'DATABASE_PATH',
        'DRIVE_FOLDER_ID',
        'GOOGLE_CLIENT_ID',
        'GOOGLE_CLIENT_SECRET',
        'GOOGLE_REFRESH_TOKEN',
        'ADMIN_PASSWORD',
        'SESSION_PEPPER',
        'UPLOAD_URL_ENCRYPTION_KEY',
      ];
      for (const envVar of requiredVars) {
        expect(doc).toContain(envVar);
      }
    });

    it('documents local development and local production startup scripts', () => {
      expect(doc).toMatch(/npm run dev/u);
      expect(doc).toMatch(/npm run build/u);
      expect(doc).toMatch(/npm start/u);
    });

    it('documents container build, volume run, and docker-compose', () => {
      expect(doc).toMatch(/docker build/u);
      expect(doc).toMatch(/docker run/u);
      expect(doc).toMatch(/docker-compose|docker compose/iu);
      expect(doc).toMatch(/\/app\/data/u);
    });

    it('rejects as-is Vercel Functions and explains all persistent-state blockers', () => {
      expect(doc).toMatch(/không phù hợp nguyên trạng với Vercel Functions/u);
      expect(doc).toMatch(/Filesystem.*durable volume.*SQLite\/WAL/u);
      expect(doc).toMatch(/sessions.*rate limiter.*process-local/u);
      expect(doc).toMatch(/serverless.*scheduler/u);
      expect(doc).toMatch(/File bytes.*Google.*không giải quyết/u);
      expect(doc).toMatch(/ADR riêng.*rewrite cùng-origin.*\/api.*\/health/u);
      expect(doc).toMatch(/SameSite=Strict.*exact-origin guard/u);
      expect(doc).toMatch(/preview-domain isolation/u);
    });

    it('keeps Docker on one persistent volume with loopback ingress and outbound networking', () => {
      expect(doc).toContain('--stop-timeout 35');
      expect(doc).toContain('-p 127.0.0.1:3000:3000');
      expect(doc).toContain('DATABASE_PATH: /app/data/uploader.sqlite');
      expect(doc).toContain('external: true');
      expect(doc).toContain('name: uploader_data');
      expect(doc).toContain('read_only: true');
      expect(doc).toContain('cap_drop: [ALL]');
      expect(doc).toContain('driver: bridge');
      expect(doc).toMatch(/outbound DNS\/HTTPS.*Google/u);
      expect(doc).toMatch(/Không xóa volume.*docker compose down -v/u);
      expect(doc).toMatch(/0\.0\.0\.0.*firewall/u);
      expect(doc).not.toMatch(/^\s*(?:-p\s+|-[ \t]*["'])?3000:3000/mu);
    });

    it('routes a stable HTTPS Cloudflare named tunnel to the same-origin built app', () => {
      expect(doc).toContain('APP_ORIGIN=https://uploader.example.com');
      expect(doc).toContain('cloudflared tunnel create team-uploader');
      expect(doc).toContain('cloudflared tunnel route dns team-uploader uploader.example.com');
      expect(doc).toContain('credentials-file: /etc/cloudflared/REPLACE_WITH_TUNNEL_UUID.json');
      expect(doc).toContain('hostname: uploader.example.com');
      expect(doc).toContain('service: http://127.0.0.1:3000');
      expect(doc).toContain('service: http_status:404');
      expect(doc).toContain('ingress validate');
      expect(doc).toMatch(/HTTP → HTTPS.*HSTS/u);
      expect(doc).toMatch(/Giữ nguyên `Origin`, cookies\/`Set-Cookie`, `Cache-Control: no-store`/u);
      expect(doc).toMatch(/Bypass edge cache/u);
      expect(doc).toMatch(/Không expose Vite dev server/u);
      expect(doc).toMatch(/Quick Tunnel.*hostname có thể đổi/u);
      expect(doc).toMatch(/Không publish callback.*Desktop OAuth/u);
      expect(doc).toContain('trust proxy = false');
      expect(doc).toMatch(/browser\/live gate.*Google PUT\/CORS\/308\/Range/u);
    });

    it('uses validated online backups and never exports the live SQLite main file', () => {
      expect(doc).toContain('better-sqlite3.backup()');
      expect(doc).toContain('await source.backup(partial)');
      expect(doc).toContain("snapshot.pragma('integrity_check')");
      expect(doc).toContain("snapshot.pragma('foreign_key_check')");
      expect(doc).toContain('renameSync(partial, complete)');
      expect(doc).toMatch(/readonly: true, fileMustExist: true/u);
      expect(doc).toMatch(/Không copy riêng main SQLite khi WAL đang hoạt động/u);
      expect(doc).toMatch(/Checkpoint.*writer.*race/u);
      expect(doc).toMatch(/docker cp .*\/snapshot-REPLACE_ME\/snapshot\.sqlite/u);
      expect(doc).not.toMatch(/docker cp[ \t]+[^\s:]+:[^\s]*\/uploader\.sqlite[ \t]+/u);
      expect(doc).toMatch(/off-host.*mã hóa/u);
      expect(doc).toMatch(/encryption key\/pepper.*secret store độc lập/u);
    });

    it('restores offline to a fresh volume without stale WAL/SHM and preserves recovery material', () => {
      expect(doc).toMatch(/dừng \*\*mọi writer\*\*/u);
      expect(doc).toMatch(/volume mới, rỗng/u);
      expect(doc).toMatch(/không mang theo `uploader.sqlite-wal`\/`uploader.sqlite-shm` cũ/u);
      expect(doc).toContain('docker volume create uploader_restore_001');
      expect(doc).toContain('docker create --name uploader-restore --network none');
      expect(doc).toMatch(/tuyệt đối không `docker start`/u);
      expect(doc).toMatch(/không có OAuth hoặc maintenance/u);
      expect(doc).toContain('fileMustExist: true');
      expect(doc).toContain('0o600');
      expect(doc).toMatch(/schema version.*share\/upload\/ID/u);
      expect(doc).toMatch(/giữ.*volume.*điều tra/iu);
    });

    it('uses stop-before-start updates and schema-compatible rollback instead of overlapping replicas', () => {
      expect(doc).toMatch(/DUY NHẤT 1 INSTANCE/u);
      expect(doc).toContain('stop-before-start (recreate)');
      expect(doc).toMatch(/Không blue\/green hoặc canary đồng thời/u);
      expect(doc).toMatch(/stop bản mới trước.*schema tương thích/u);
      expect(doc).toMatch(/Rollback DB mất thay đổi.*không rollback file.*Google/u);
      expect(doc).toMatch(/session.*mất sau restart.*đăng nhập lại/u);
      expect(doc).toMatch(/Không rotate encryption key/u);
    });

    it('distinguishes liveness, cached readiness, alerts, and browser verification', () => {
      expect(doc).toContain('GET /health/live');
      expect(doc).toContain('GET /health/ready');
      expect(doc).toContain('SELECT 1');
      expect(doc).toContain('HTTP 503');
      expect(doc).toMatch(/mỗi 60 giây.*120 giây.*probe không tự gọi Google/u);
      expect(doc).toMatch(/không auto-restart loop.*OAuth/u);
      expect(doc).toMatch(/health\/ready.*không thay/u);
    });
  });

  describe('documented SQLite backup and restore commands (offline fixtures only)', () => {
    const doc = readFileSync(operationsDocPath, 'utf8');
    const backupScript = /<<'BACKUP_JS'\n([\s\S]*?)\nBACKUP_JS/u.exec(doc)?.[1];
    const verifyScript = /<<'VERIFY_JS'\n([\s\S]*?)\n\s*VERIFY_JS/u.exec(doc)?.[1];
    let directory: string;
    let writer: UploaderDatabase | undefined;

    beforeEach(() => {
      // Keep fixtures inside the assigned repository and remove only this test's directory.
      directory = mkdtempSync(join(root, '.deployment-test-'));
    });
    afterEach(() => {
      writer?.close();
      writer = undefined;
      rmSync(directory, { recursive: true, force: true });
    });

    function runDocumentedScript(script: string | undefined, ...paths: string[]) {
      expect(script).toBeTruthy();
      return spawnSync(process.execPath, ['--input-type=module', '-', ...paths], {
        cwd: root, input: script, encoding: 'utf8', timeout: 10_000,
        // No inherited .env/Google credentials; scripts operate on explicitly passed fixtures only.
        env: {},
      });
    }

    it('backs up committed WAL data with the writer open and restores a standalone snapshot', () => {
      const sourcePath = join(directory, 'uploader.sqlite');
      writer = new UploaderDatabase(sourcePath);
      writer.connection.pragma('wal_autocheckpoint = 0');
      writer.connection.pragma('wal_checkpoint(TRUNCATE)');
      writer.createShare({ id: 'backup-share', slug: 'backup-share', title: 'Offline fixture', folder_id: 'fixture-folder' });
      writer.createUpload({
        id: 'backup-upload', share_id: 'backup-share', idempotency_key: 'fixture-key',
        uploader_name: 'Fixture', file_name: 'fixture.jpg', file_size: 100, mime_type: 'image/jpeg',
      });
      expect(statSync(`${sourcePath}-wal`).size).toBeGreaterThan(0);

      // Deliberately unsafe fixture copy proves the regression: live main alone misses committed rows.
      const unsafePath = join(directory, 'main-only.sqlite');
      copyFileSync(sourcePath, unsafePath);
      const unsafe = new Database(unsafePath, { readonly: true, fileMustExist: true });
      try { expect(unsafe.prepare('SELECT id FROM shares').all()).toEqual([]); }
      finally { unsafe.close(); }

      const backupRoot = join(directory, 'backups');
      const result = runDocumentedScript(backupScript, sourcePath, backupRoot);
      expect(result.error).toBeUndefined();
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const snapshotPath = result.stdout.trim();
      expect(snapshotPath.startsWith(`${backupRoot}/snapshot-`)).toBe(true);
      expect(snapshotPath.endsWith('/snapshot.sqlite')).toBe(true);
      expect(statSync(snapshotPath).mode & 0o777).toBe(0o600);
      expect(existsSync(snapshotPath.replace('/snapshot.sqlite', '/snapshot.partial.sqlite'))).toBe(false);
      expect(writer.connection.open).toBe(true);

      // A later write is not part of the completed recovery point.
      writer.updateShare('backup-share', { title: 'Changed after backup' });
      const restoreDirectory = join(directory, 'restore-new');
      mkdirSync(restoreDirectory, { mode: 0o700 });
      const restorePath = join(restoreDirectory, 'uploader.sqlite');
      copyFileSync(snapshotPath, restorePath);
      expect(existsSync(`${restorePath}-wal`)).toBe(false);
      expect(existsSync(`${restorePath}-shm`)).toBe(false);
      const validation = runDocumentedScript(verifyScript, restorePath);
      expect(validation.status).toBe(0);
      expect(validation.stdout).toContain('Restore integrity OK; schema/data review still required');

      const restored = new UploaderDatabase(restorePath);
      try {
        expect(restored.connection.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        expect(restored.connection.pragma('foreign_key_check')).toEqual([]);
        expect(restored.getShare('backup-share')?.title).toBe('Offline fixture');
        expect(restored.getUpload('backup-upload')?.share_id).toBe('backup-share');
        expect(restored.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
      } finally { restored.close(); }

      const next = runDocumentedScript(backupScript, sourcePath, backupRoot);
      expect(next.status).toBe(0);
      expect(next.stdout.trim()).not.toBe(snapshotPath);
      expect(existsSync(snapshotPath)).toBe(true);
    });

    it('keeps a pre-upgrade v3 recovery point while phase one migrates legacy env shares to v4', () => {
      const sourcePath = join(directory, 'legacy.sqlite');
      const legacy = new Database(sourcePath);
      try {
        legacy.pragma('journal_mode = WAL');
        legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
        for (const version of [1, 2, 3]) {
          legacy.exec(readFileSync(resolve('server', version === 1 ? 'schema.sql' : `schema-v${version}.sql`), 'utf8'));
          legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(version, '2026-11-06T00:00:00.000Z');
        }
        legacy.prepare('INSERT INTO shares (id, slug, title, folder_id, created_at) VALUES (?, ?, ?, ?, ?)')
          .run('legacy-share', 'legacy-share', 'Legacy env share', 'legacy-folder', '2026-11-06T00:00:00.000Z');
        const backup = runDocumentedScript(backupScript, sourcePath, join(directory, 'pre-upgrade'));
        expect(backup.status, backup.stderr).toBe(0);
        const snapshot = new Database(backup.stdout.trim(), { readonly: true, fileMustExist: true });
        try {
          expect(snapshot.prepare('SELECT version FROM schema_migrations ORDER BY version').all())
            .toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
          expect(snapshot.prepare('SELECT folder_id FROM shares WHERE id = ?').get('legacy-share'))
            .toEqual({ folder_id: 'legacy-folder' });
        } finally { snapshot.close(); }
      } finally { legacy.close(); }
      writer = new UploaderDatabase(sourcePath);
      expect(writer.getShare('legacy-share')).toMatchObject({ account_id: null, folder_id: 'legacy-folder' });
      expect(writer.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all())
        .toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
      expect(writer.connection.pragma('foreign_key_check')).toEqual([]);
    });

    it('fails closed for a missing source without creating an empty DB or publishing a snapshot', () => {
      const missing = join(directory, 'missing.sqlite');
      const backupRoot = join(directory, 'backups');
      const result = runDocumentedScript(backupScript, missing, backupRoot);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('Backup failed; do not use partial snapshot\n');
      expect(existsSync(missing)).toBe(false);
      expect(existsSync(backupRoot)).toBe(false);
    });

    it('does not publish a snapshot when source foreign keys are invalid', () => {
      const sourcePath = join(directory, 'invalid.sqlite');
      writer = new UploaderDatabase(sourcePath);
      writer.createShare({ id: 'fixture-share', slug: 'fixture-share', title: 'Fixture', folder_id: 'fixture-folder' });
      writer.createUpload({
        id: 'orphan-upload', share_id: 'fixture-share', idempotency_key: 'fixture-key',
        uploader_name: 'Fixture', file_name: 'fixture.jpg', file_size: 100, mime_type: 'image/jpeg',
      });
      writer.connection.pragma('foreign_keys = OFF');
      writer.connection.prepare('UPDATE uploads SET share_id = ? WHERE id = ?').run('absent-share', 'orphan-upload');
      const result = runDocumentedScript(backupScript, sourcePath, join(directory, 'backups'));
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe('Backup failed; do not use partial snapshot\n');
    });

    it('rejects a corrupt restore and does not create a missing restore database', () => {
      const corrupt = join(directory, 'corrupt.sqlite');
      writeFileSync(corrupt, 'Not a SQLite snapshot');
      expect(runDocumentedScript(verifyScript, corrupt).status).toBe(1);
      const missing = join(directory, 'missing.sqlite');
      expect(runDocumentedScript(verifyScript, missing).status).toBe(1);
      expect(existsSync(missing)).toBe(false);
    });
  });

  describe('runtime configuration boundaries', () => {
    let directory: string;
    beforeEach(() => { directory = mkdtempSync(join(root, '.deployment-test-')); });
    afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

    it('validates port parsing and bounds', () => {
      expect(configuredPort(undefined)).toBe(3000);
      expect(configuredPort('8080')).toBe(8080);
      expect(() => configuredPort('0')).toThrow(/Invalid PORT/u);
      expect(() => configuredPort('65536')).toThrow(/Invalid PORT/u);
      expect(() => configuredPort('abc')).toThrow(/Invalid PORT/u);
    });

    it.each([undefined, '', ' \t '])('wires the env registry with unused Google placeholders %j', async blank => {
      const drive = new GoogleDriveAdapter({ type: 'oauth', clientId: 'fixture-client',
        clientSecret: 'fixture-secret', refreshToken: 'fixture-token' });
      const registry = new EnvDriveRegistry(drive);
      const resolveAccount = vi.spyOn(registry, 'forAccount');
      const fromEnv = vi.spyOn(EnvDriveRegistry, 'fromEnv').mockReturnValue(registry);
      // Stop before listen/maintenance: no Google request or signal handlers are created.
      const stopped = new Error('fixture stops before listen');
      const createApp = vi.spyOn(appModule, 'createApp').mockImplementation(options => {
        expect(options.googleAccounts?.envAccount?.()).toMatchObject({ id: 'env', rootFolderId: 'fixture-root' });
        throw stopped;
      });
      const env = {
        APP_ORIGIN: 'http://127.0.0.1:3000', DATABASE_PATH: join(directory, 'registry.sqlite'),
        UPLOAD_URL_ENCRYPTION_KEY: '1'.repeat(64), DRIVE_FOLDER_ID: 'fixture-root',
        ADMIN_PASSWORD: 'fixture-admin-password', SESSION_PEPPER: 'p'.repeat(32),
        GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret', GOOGLE_REFRESH_TOKEN: 'fixture-token',
        ...(blank === undefined ? {} : { GOOGLE_SERVICE_ACCOUNT_EMAIL: blank, GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: blank,
          GOOGLE_WEB_CLIENT_ID: blank, GOOGLE_WEB_CLIENT_SECRET: blank }),
      };
      try {
        await expect(main(env)).rejects.toBe(stopped);
        const normalizedEnv = { ...env };
        delete normalizedEnv.GOOGLE_SERVICE_ACCOUNT_EMAIL;
        delete normalizedEnv.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;
        delete normalizedEnv.GOOGLE_WEB_CLIENT_ID;
        delete normalizedEnv.GOOGLE_WEB_CLIENT_SECRET;
        expect(fromEnv).toHaveBeenCalledWith(normalizedEnv, { appOrigin: env.APP_ORIGIN });
        const services = createApp.mock.calls[0][0];
        expect(services.shareCreation).toBeDefined();
        expect(services.driveStatus).toBeDefined();
        expect(services.uploads.drive).toBe(drive);
        // A private legacy-drive wrapper would not call the registry on this getter.
        expect(resolveAccount.mock.calls).toEqual([[null]]);
        expect(services.googleAccounts?.registry).toBeDefined();
        const database = new UploaderDatabase(env.DATABASE_PATH);
        try {
          expect(database.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all())
            .toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }]);
        } finally { database.close(); }
      } finally { vi.restoreAllMocks(); }
    });

    it('creates DB-account links through the runtime DbDriveRegistry, never the env adapter', async () => {
      const stopped = new Error('fixture stops before listen');
      const envGenerate = vi.fn();
      const envDrive = new GoogleDriveAdapter({ type: 'oauth', clientId: 'legacy', clientSecret: 'fixture', refreshToken: 'fixture' });
      vi.spyOn(envDrive, 'generateFileId').mockImplementation(envGenerate);
      vi.spyOn(envDrive, 'checkFolderAccess').mockRejectedValue(new Error('fixture env unavailable'));
      vi.spyOn(EnvDriveRegistry, 'fromEnv').mockReturnValue(new EnvDriveRegistry(envDrive));
      const generate = vi.spyOn(GoogleDriveAdapter.prototype, 'generateFileId').mockResolvedValue('db-child');
      const create = vi.spyOn(GoogleDriveAdapter.prototype, 'createFolder').mockImplementation(async input => ({ folderId: input.folderId }));
      vi.spyOn(GoogleDriveAdapter.prototype, 'checkFolderAccess').mockResolvedValue({ folderId: 'db-root', ownerPermissionId: 'db-permission', storageQuota: {} });
      vi.spyOn(GoogleDriveAdapter.prototype, 'getAboutUser').mockResolvedValue({ user: { emailAddress: 'db@example.test', displayName: 'DB',
        permissionId: 'db-permission' }, storageQuota: { limit: null, usage: '0' } });
      let work: Promise<void> | undefined;
      vi.spyOn(appModule, 'createApp').mockImplementation(options => {
        const exercise = async () => {
          const store = options.googleAccounts!.store;
          store.saveClient({ clientId: 'web-client', clientSecret: 'fixture-secret' });
          const row = store.upsertAccount({ email: 'db@example.test', displayName: 'DB', permissionId: 'db-permission',
            oauthClientId: 'web-client', refreshToken: 'db-token', rootFolderId: 'db-root' });
          store.activateAccount(row.id, row.updated_at);
          const adapter = options.driveRegistry!.forAccount(row.id, 'create');
          const share = await options.shareCreation!.create({ title: 'DB link', folderMode: 'auto', accountId: row.id }, '11111111-1111-4111-8111-111111111111');
          expect(share).toMatchObject({ account_id: row.id, folder_id: 'db-child' });
          expect(create).toHaveBeenCalledWith(expect.objectContaining({ parentFolderId: 'db-root' }));
          expect(generate).toHaveBeenCalledOnce();
          expect(envGenerate).not.toHaveBeenCalled();
          expect(adapter).not.toBe(envDrive);
          expect(options.uploads.driveForUpload({ account_id: row.id, folder_id: 'db-child' } as never)).toBe(adapter);
          await (options.driveStatus as DriveStatusCache).refresh();
          expect(options.isReady?.()).toBe(true);
          store.updateAccount(row.id, { disabled: true });
          expect(options.isReady?.()).toBe(false);
        };
        // Hold startup open until the real services finish, without binding a port or running maintenance.
        return { listen: () => {
          const server = new EventEmitter();
          work = exercise();
          void work.then(() => server.emit('error', stopped), error => server.emit('error', error));
          return server;
        } } as unknown as ReturnType<typeof appModule.createApp>;
      });
      try {
        // The fake listener rejects startup after the runtime-service assertions finish.
        await expect(main({ APP_ORIGIN: 'http://127.0.0.1:3000', DATABASE_PATH: join(directory, 'db-runtime.sqlite'),
          UPLOAD_URL_ENCRYPTION_KEY: '1'.repeat(64), ADMIN_PASSWORD: 'fixture-admin-password', SESSION_PEPPER: 'p'.repeat(32),
          DRIVE_FOLDER_ID: 'env-root', GOOGLE_CLIENT_ID: 'legacy', GOOGLE_CLIENT_SECRET: 'fixture', GOOGLE_REFRESH_TOKEN: 'fixture' })).rejects.toBe(stopped);
        await work;
      } finally { vi.restoreAllMocks(); }
    });

    it.each([false, true])('boots API-only setup without a legacy account (Web env client: %s)', async webClient => {
      const stopped = new Error('fixture stops before listen');
      const createApp = vi.spyOn(appModule, 'createApp').mockImplementation(options => {
        expect(options.isReady?.()).toBe(true);
        expect(options.shareCreation).toBeDefined();
        expect(options.shareAccountChange).toBeDefined();
        expect(options.driveStatus).toBeDefined();
        expect(options.googleAccounts?.envAccount).toBeUndefined();
        if (webClient) expect(options.googleAccounts?.store.getClient()).toMatchObject({ source: 'env', clientId: 'fixture-client' });
        else expect(options.googleAccounts?.store.getClient()).toBeUndefined();
        expect(() => options.uploads.drive).toThrow('DRIVE_AUTH_UNAVAILABLE');
        const store = options.googleAccounts!.store;
        if (!webClient) store.saveClient({ clientId: 'fixture-client', clientSecret: 'fixture-secret' });
        const account = store.upsertAccount({ email: 'fixture@example.test', displayName: 'Fixture',
          permissionId: 'fixture-permission', oauthClientId: 'fixture-client', refreshToken: 'fixture-token', rootFolderId: 'fixture-root' });
        expect(options.isReady?.()).toBe(false); // Existing, unprobed accounts are not setup-ready.
        store.activateAccount(account.id, account.updated_at);
        expect(options.isReady?.()).toBe(false); // Active alone is not a cached connected check.
        store.deleteAccount(account.id);
        expect(options.isReady?.()).toBe(true); // Deleted history does not prevent setup.
        throw stopped;
      });
      try {
        await expect(main({
          ...(webClient ? { GOOGLE_WEB_CLIENT_ID: 'fixture-client', GOOGLE_WEB_CLIENT_SECRET: 'fixture-secret' } : {}),
          APP_ORIGIN: 'http://127.0.0.1:3000', DATABASE_PATH: join(directory, 'setup.sqlite'),
          UPLOAD_URL_ENCRYPTION_KEY: '1'.repeat(64),
          ADMIN_PASSWORD: 'fixture-admin-password', SESSION_PEPPER: 'p'.repeat(32),
        })).rejects.toBe(stopped);
        expect(createApp).toHaveBeenCalledOnce();
      } finally { vi.restoreAllMocks(); }
    });

    it.each([undefined, '', ' \t '])('starts from .env.example in setup with Google placeholders %j', async blank => {
      const template = readFileSync(resolve(root, '.env.example'), 'utf8');
      const env = parse(template);
      expect(Object.keys(env).filter(name => name.startsWith('GOOGLE_') || name === 'DRIVE_FOLDER_ID')).toEqual([]);
      for (const name of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN',
        'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY', 'DRIVE_FOLDER_ID',
        'GOOGLE_WEB_CLIENT_ID', 'GOOGLE_WEB_CLIENT_SECRET']) {
        expect(template).toContain(`# ${name}=`);
        if (blank !== undefined) env[name] = blank;
      }
      Object.assign(env, {
        DATABASE_PATH: join(directory, 'template.sqlite'), ADMIN_PASSWORD: 'fixture-admin-password',
        SESSION_PEPPER: 'p'.repeat(32), UPLOAD_URL_ENCRYPTION_KEY: '1'.repeat(64),
      });
      const fromEnv = vi.spyOn(EnvDriveRegistry, 'fromEnv');
      const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Google must not be called'));
      const createApp = vi.spyOn(appModule, 'createApp').mockImplementation(options => {
        expect(options.isReady?.()).toBe(true);
        expect(options.googleAccounts?.envAccount).toBeUndefined();
        expect(options.googleAccounts?.store.getClient()).toBeUndefined();
        expect(() => options.uploads.drive).toThrow('DRIVE_AUTH_UNAVAILABLE');
        return { listen: () => {
          const server = Object.assign(new EventEmitter(), { close: (done: () => void) => done() });
          queueMicrotask(() => server.emit('listening'));
          return server;
        } } as unknown as ReturnType<typeof appModule.createApp>;
      });
      const priorHandlers = process.listeners('SIGTERM');
      let stop: NodeJS.SignalsListener | undefined;
      try {
        await expect(main(env)).resolves.toBeUndefined();
        stop = process.listeners('SIGTERM').find(handler => !priorHandlers.includes(handler));
        expect(stop).toBeDefined();
        expect(createApp).toHaveBeenCalledOnce();
        expect(fromEnv).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        stop?.('SIGTERM');
        await vi.waitFor(() => { if (stop) expect(process.listeners('SIGTERM')).not.toContain(stop); });
        vi.restoreAllMocks();
      }
    });

    it.each([
      { DRIVE_FOLDER_ID: 'fixture-root' }, { GOOGLE_CLIENT_ID: 'fixture-client' },
      { GOOGLE_SERVICE_ACCOUNT_EMAIL: 'fixture@example.test' },
      { GOOGLE_WEB_CLIENT_ID: 'fixture-client' }, { GOOGLE_WEB_CLIENT_SECRET: 'fixture-secret' },
      { GOOGLE_CLIENT_ID: 'fixture-client', DRIVE_FOLDER_ID: ' \t ' },
      { GOOGLE_WEB_CLIENT_ID: 'fixture-client', GOOGLE_WEB_CLIENT_SECRET: ' \t ' },
      { GOOGLE_WEB_CLIENT_ID: '', GOOGLE_WEB_CLIENT_SECRET: 'fixture-secret' },
      { DRIVE_FOLDER_ID: 'fixture-root', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GOOGLE_REFRESH_TOKEN: '',
        GOOGLE_SERVICE_ACCOUNT_EMAIL: 'fixture@example.test', GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: ' \t ' },
      { DRIVE_FOLDER_ID: 'fixture-root', GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: ' \t ', GOOGLE_REFRESH_TOKEN: 'fixture-token' },
      { DRIVE_FOLDER_ID: 'fixture-root', GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret' },
    ])('rejects partial Google env instead of silently entering setup: %j', async partial => {
      await expect(main({
        APP_ORIGIN: 'http://127.0.0.1:3000', DATABASE_PATH: join(directory, 'partial.sqlite'),
        UPLOAD_URL_ENCRYPTION_KEY: '1'.repeat(64),
        ADMIN_PASSWORD: 'fixture-admin-password', SESSION_PEPPER: 'p'.repeat(32), ...partial,
      })).rejects.toThrow();
    });

    it('rejects in-memory SQLite and missing secrets during server initialization', async () => {
      const validKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      // Missing or in-memory database
      await expect(main({
        PORT: '3000',
        APP_ORIGIN: 'http://127.0.0.1:3000',
        UPLOAD_URL_ENCRYPTION_KEY: validKey,
        DATABASE_PATH: ':memory:',
        DRIVE_FOLDER_ID: 'folder-id-123',
      })).rejects.toThrow(/Persistent DATABASE_PATH required/u);

      // Invalid encryption key length
      await expect(main({
        PORT: '3000',
        APP_ORIGIN: 'http://127.0.0.1:3000',
        UPLOAD_URL_ENCRYPTION_KEY: 'too-short',
        DATABASE_PATH: join(directory, 'invalid-config.sqlite'),
        DRIVE_FOLDER_ID: 'folder-id-123',
      })).rejects.toThrow(/Invalid encryption key/u);

      // Short admin password
      await expect(main({
        PORT: '3000',
        APP_ORIGIN: 'http://127.0.0.1:3000',
        UPLOAD_URL_ENCRYPTION_KEY: validKey,
        DATABASE_PATH: join(directory, 'invalid-config.sqlite'),
        DRIVE_FOLDER_ID: 'folder-id-123',
        ADMIN_PASSWORD: 'short',
        SESSION_PEPPER: 'p'.repeat(32),
      })).rejects.toThrow(/ADMIN_PASSWORD must contain at least 14 characters/u);

      // Short session pepper
      await expect(main({
        PORT: '3000',
        APP_ORIGIN: 'http://127.0.0.1:3000',
        UPLOAD_URL_ENCRYPTION_KEY: validKey,
        DATABASE_PATH: join(directory, 'invalid-config.sqlite'),
        DRIVE_FOLDER_ID: 'folder-id-123',
        ADMIN_PASSWORD: 'strong-password-1234',
        SESSION_PEPPER: 'short-pepper',
      })).rejects.toThrow(/SESSION_PEPPER must contain at least 32 bytes/u);
    });
  });
});

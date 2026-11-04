import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
        expect(restored.connection.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
      } finally { restored.close(); }

      const next = runDocumentedScript(backupScript, sourcePath, backupRoot);
      expect(next.status).toBe(0);
      expect(next.stdout.trim()).not.toBe(snapshotPath);
      expect(existsSync(snapshotPath)).toBe(true);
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

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Always run the packaging contract, even when Docker smoke tests are not enabled.
describe('Docker runtime migration packaging', () => {
  const dockerfile = readFileSync(resolve('Dockerfile'), 'utf8');
  const runtime = dockerfile.split(/^FROM[^\r\n]+\s+AS\s+runtime\s*$/imu)[1] ?? '';
  const instructions = runtime.split(/\r?\n/u).map((line) => line.trim());

  it.each(['schema.sql', 'schema-v2.sql', 'schema-v3.sql', 'schema-v4.sql'])('copies %s into the bundled-server SQL fallback directory', (file) => {
    expect(instructions).toContain(`COPY --from=build /app/server/${file} ./server/${file}`);
    expect(readFileSync(resolve('server', file), 'utf8').trim()).not.toBe('');
  });

  it('keeps the bundle working directory and non-root runtime user', () => {
    expect(instructions).toContain('WORKDIR /app');
    expect(instructions).toContain('CMD ["node", "--enable-source-maps", "dist/server/main.js"]');
    expect(instructions.filter((line) => /^USER\s/iu.test(line)).at(-1)).toMatch(/^USER\s+(?:1000:1000|node(?::node)?)$/u);
  });
});

// Explicit opt-in: build the local image first. Every container has --network none,
// fixture-only configuration and no published ports or production data mounts.
// Host bind mounts are not required by this smoke test: exercise dotenv file loading
// separately in docker-runtime.test.ts and validate real file sharing on Docker Desktop.
describe.skipIf(process.env.RUN_DOCKER_TESTS !== '1')('built Docker image (offline)', () => {
  const image = 'gdrive-team-uploader:local';
  let directory: string;
  let name: string;

  beforeEach(() => {
    directory = mkdtempSync(join(resolve('.'), '.docker-image-test-'));
    name = `uploader-offline-test-${process.pid}-${Date.now()}`;
  });
  afterEach(() => {
    // Exact disposable fixture name only, never a Compose/application container.
    spawnSync('docker', ['rm', '-f', name], { encoding: 'utf8', timeout: 10_000 });
    rmSync(directory, { recursive: true, force: true });
  }, 15_000);

  it('runs the official connector and validates supported tunnel flags without opening a tunnel', () => {
    const version = spawnSync('docker', ['run', '--rm', '--network', 'none', image, 'cloudflared', '--version'], { encoding: 'utf8', timeout: 15_000 });
    expect(version.status).toBe(0);
    expect(version.stdout).toContain('cloudflared version 2026.10.0');
    // --protocol is a hidden flag; parsing with --help verifies acceptance offline.
    const help = spawnSync('docker', ['run', '--rm', '--network', 'none', image, 'cloudflared', 'tunnel', '--no-autoupdate', '--config', '/dev/null', '--url', 'http://127.0.0.1:3000', '--protocol', 'http2', '--metrics', '127.0.0.1:0', '--loglevel', 'info', '--help'], { encoding: 'utf8', timeout: 15_000 });
    expect(help.status).toBe(0);
    for (const flag of ['--no-autoupdate', '--config', '--url', '--metrics', '--loglevel']) {
      expect(help.stdout).toContain(flag);
    }
  }, 35_000);

  it('accepts the empty connector config and reaches only the blocked network attempt', () => {
    const result = spawnSync('docker', [
      'run', '--name', name, '--network', 'none', image,
      'cloudflared', 'tunnel', '--no-autoupdate', '--config', '/dev/null',
      '--url', 'http://127.0.0.1:3000', '--protocol', 'http2',
      '--metrics', '127.0.0.1:0', '--loglevel', 'info',
    ], { encoding: 'utf8', timeout: 10_000 });
    const output = result.stdout + result.stderr;
    expect(output).toMatch(/Requesting new quick Tunnel|Failed to request quick Tunnel/iu);
    expect(output).not.toMatch(/error parsing|flag provided but not defined/iu);
    expect(output).not.toMatch(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=[\s|]|$)/u);
  }, 15_000);

  it('boots the real app non-root with a read-only filesystem and fixture env, then drains on Stop', async () => {
    const envPath = join(directory, '.env');
    const env = [
      'ENABLE_CLOUDFLARE_TUNNEL=false',
      'APP_ORIGIN=http://localhost:3000',
      'PORT=9000', // Fixed container settings take precedence over host configuration.
      'DATABASE_PATH=/invalid-host-path/uploader.sqlite',
      'DRIVE_FOLDER_ID=offline-fixture-folder',
      'GOOGLE_CLIENT_ID=offline-fixture-client',
      'GOOGLE_CLIENT_SECRET=offline-fixture-secret',
      'GOOGLE_REFRESH_TOKEN=offline-fixture-token',
      'ADMIN_PASSWORD=offline-fixture-admin-password',
      `UPLOAD_URL_ENCRYPTION_KEY=${'1'.repeat(64)}`,
      `SESSION_PEPPER=${'fixture-'.repeat(8)}`,
    ].join('\n');
    writeFileSync(envPath, env, { mode: 0o644 }); // No real secrets; UID 1000 must read the fixture.
    const started = spawnSync('docker', [
      'run', '-d', '--name', name, '--network', 'none', '--init',
      '--read-only', '--user', '1000:1000', '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges:true',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m',
      '--tmpfs', '/app/data:rw,noexec,nosuid,nodev,size=64m,uid=1000,gid=1000,mode=0700',
      '--env-file', envPath, '-e', 'PORT=3000', '-e', 'DATABASE_PATH=/app/data/uploader.sqlite', image,
    ], { encoding: 'utf8', timeout: 15_000 });
    expect(started.status, started.stderr || started.error?.message).toBe(0);
    const getLogs = () => {
      const output = spawnSync('docker', ['logs', name], { encoding: 'utf8', timeout: 5000 });
      expect(output.status).toBe(0);
      return output.stdout + output.stderr;
    };
    await expect.poll(getLogs, { timeout: 15_000 }).toContain('ADMIN URL  : http://localhost:3000/admin');
    const logs = getLogs();
    expect(logs).not.toContain('offline-fixture-secret');
    expect(logs).not.toContain('offline-fixture-token');
    expect(logs).not.toContain('offline-fixture-admin-password');
    const probe = spawnSync('docker', ['exec', name, 'node', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { existsSync, readFileSync, statSync } from 'node:fs';
      import Database from 'better-sqlite3';
      assert.equal(process.getuid(), 1000);
      assert.equal(process.cwd(), '/app');
      for (const file of ['schema.sql', 'schema-v2.sql', 'schema-v3.sql', 'schema-v4.sql']) {
        assert.ok(readFileSync('/app/server/' + file, 'utf8').trim().length > 0);
        // No SQL next to the bundle: startup must use db.ts's server/ fallback.
        assert.equal(existsSync('/app/dist/server/' + file), false);
      }
      assert.equal((await fetch('http://127.0.0.1:3000/health/live')).status, 200);
      assert.equal((await fetch('http://127.0.0.1:3000/health/ready')).status, 503);
      assert.ok(statSync('/app/data/uploader.sqlite').size > 0);
      assert.equal(statSync('/app/data/uploader.sqlite').mode & 0o077, 0);
      const database = new Database('/app/data/uploader.sqlite', { readonly: true, fileMustExist: true });
      try {
        assert.deepEqual(database.prepare('SELECT version FROM schema_migrations ORDER BY version').all(), [
          { version: 1 }, { version: 2 }, { version: 3 }, { version: 4 },
        ]);
        assert.ok(database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'share_creation_requests'").get());
      } finally {
        database.close();
      }
      console.log('offline image checks passed');
    `], { encoding: 'utf8', timeout: 10_000 });
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout).toContain('offline image checks passed');
    const stop = spawnSync('docker', ['stop', '-t', '35', name], { encoding: 'utf8', timeout: 40_000 });
    expect(stop.status).toBe(0);
    const exit = spawnSync('docker', ['inspect', '--format', '{{.State.ExitCode}}', name], { encoding: 'utf8', timeout: 5000 });
    expect(exit.stdout.trim()).toBe('0');
    expect(getLogs()).toContain('Stopping app and Cloudflare Tunnel');
    expect(readFileSync(envPath, 'utf8')).toBe(env);
  }, 90_000);
});

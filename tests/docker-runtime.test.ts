import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = resolve('.');
const runtime = join(root, 'docker/runtime.mjs');
const secret = 'fixture-secret-that-must-not-be-logged';

// All subprocesses use fixture configuration, never the user's .env or actual cloudflared.
describe('Docker runtime supervisor (offline)', () => {
  let directory: string;
  let port: number;
  let child: ChildProcess | undefined;
  let output: string;
  let exited: Promise<number | null>;

  beforeEach(async () => {
    directory = mkdtempSync(join(root, '.docker-runtime-test-'));
    output = '';
    const listener = createServer();
    await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    port = address.port;
    await new Promise<void>((done, reject) => listener.close((error) => error ? reject(error) : done()));
    writeFileSync(join(directory, '.env'), `ADMIN_PASSWORD=${secret}\nENABLE_CLOUDFLARE_TUNNEL=false\n`);
    writeFileSync(join(directory, 'app.mjs'), `
      import { createServer } from 'node:http';
      import { writeFileSync } from 'node:fs';
      writeFileSync('app.json', JSON.stringify({ origin: process.env.APP_ORIGIN, secret: process.env.ADMIN_PASSWORD }));
      const server = createServer((req, res) => {
        res.writeHead(req.url === '/health/live' ? 200 : 503);
        res.end('fixture');
      });
      server.listen(Number(process.env.PORT), '127.0.0.1');
      process.on('SIGTERM', () => { writeFileSync('app.stopped', 'yes'); server.close(); });
    `);
  });

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
    child = undefined;
    rmSync(directory, { recursive: true, force: true });
  });

  function connector(body: string) {
    const path = join(directory, 'cloudflared');
    writeFileSync(path, `#!${process.execPath}\n
      import { writeFileSync } from 'node:fs';
      writeFileSync('connector.json', JSON.stringify({ args: process.argv.slice(2), env: process.env }));
      const hold = setInterval(() => {}, 1000);
      process.on('SIGTERM', () => { writeFileSync('connector.stopped', 'yes'); clearInterval(hold); });
      ${body}
    `);
    chmodSync(path, 0o700);
  }

  function start(overrides: NodeJS.ProcessEnv = {}) {
    child = spawn(process.execPath, [runtime, process.execPath, join(directory, 'app.mjs')], {
      cwd: directory,
      env: { PATH: `${directory}:${dirname(process.execPath)}`, PORT: String(port), ...overrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (data) => { output += data.toString(); });
    child.stderr?.on('data', (data) => { output += data.toString(); });
    exited = new Promise((done, reject) => { child?.once('error', reject); child?.once('close', done); });
  }

  async function banner() {
    await expect.poll(() => output, { timeout: 4000 }).toContain('ADMIN URL');
    expect(output).not.toContain(secret);
  }

  it('starts local-only, reads mounted dotenv privately and forwards SIGTERM', async () => {
    connector('process.exit(99);');
    start();
    await banner();
    expect(output).toContain(`LOCAL URL : http://localhost:${port}`);
    expect(output).toContain(`http://localhost:${port}/admin`);
    expect(existsSync(join(directory, 'connector.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(directory, 'app.json'), 'utf8'))).toEqual({ origin: `http://localhost:${port}`, secret });
    child?.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(existsSync(join(directory, 'app.stopped'))).toBe(true);
  });

  it('reads the tunnel flag from dotenv, captures a split URL before app start and never rewrites .env', async () => {
    const original = `ENABLE_CLOUDFLARE_TUNNEL=true\nAPP_ORIGIN=http://localhost:9999\nADMIN_PASSWORD=${secret}\n`;
    writeFileSync(join(directory, '.env'), original);
    connector(`
      process.stderr.write('raw private diagnostic ${secret} https://bad.trycloudflare.com.evil.invalid\\n');
      process.stderr.write('| https://fixture-split.try');
      setTimeout(() => process.stderr.write('cloudflare.com |\\n'), 30);
    `);
    start();
    await banner();
    expect(output).toContain('PUBLIC URL : https://fixture-split.trycloudflare.com');
    expect(output).toContain('https://fixture-split.trycloudflare.com/admin');
    expect(output).not.toContain('bad.trycloudflare');
    expect(readFileSync(join(directory, '.env'), 'utf8')).toBe(original);
    expect(JSON.parse(readFileSync(join(directory, 'app.json'), 'utf8'))).toEqual({ origin: 'https://fixture-split.trycloudflare.com', secret });
    const launched = JSON.parse(readFileSync(join(directory, 'connector.json'), 'utf8'));
    expect(launched.env.ADMIN_PASSWORD).toBeUndefined();
    expect(launched.args).toContain(`http://127.0.0.1:${port}`);
    expect(launched.args).toContain('--no-autoupdate');
    expect(launched.args).toContain('/dev/null');
    child?.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(existsSync(join(directory, 'app.stopped'))).toBe(true);
    expect(existsSync(join(directory, 'connector.stopped'))).toBe(true);
  });

  it('honors process env over dotenv, preserves an explicit local origin and handles SIGINT', async () => {
    writeFileSync(join(directory, '.env'), 'ENABLE_CLOUDFLARE_TUNNEL=true\nAPP_ORIGIN=https://wrong.example.com\n');
    start({ ENABLE_CLOUDFLARE_TUNNEL: 'false', APP_ORIGIN: `http://127.0.0.1:${port}` });
    await banner();
    expect(output).toContain(`http://127.0.0.1:${port}/admin`);
    child?.kill('SIGINT');
    expect(await exited).toBe(0);
    expect(existsSync(join(directory, 'app.stopped'))).toBe(true);
  });

  it('times out without leaking raw connector logs or starting an app on the wrong origin', async () => {
    connector(`process.stderr.write('${secret}\\nhttps://bad.trycloudflare.com.evil.invalid\\n');`);
    start({ ENABLE_CLOUDFLARE_TUNNEL: 'true', TUNNEL_START_TIMEOUT_SECONDS: '1' });
    expect(await exited).toBe(1);
    expect(output).toContain('Cloudflare URL timeout');
    expect(output).not.toContain(secret);
    expect(existsSync(join(directory, 'app.json'))).toBe(false);
    expect(existsSync(join(directory, 'connector.stopped'))).toBe(true);
  });

  it('handles Stop while waiting for a tunnel URL', async () => {
    connector('');
    start({ ENABLE_CLOUDFLARE_TUNNEL: 'true' });
    await expect.poll(() => existsSync(join(directory, 'connector.json'))).toBe(true);
    child?.kill('SIGTERM');
    expect(await exited).toBe(0);
    expect(existsSync(join(directory, 'connector.stopped'))).toBe(true);
    expect(existsSync(join(directory, 'app.json'))).toBe(false);
  });

  it('stops the app when the tunnel exits instead of leaving a stale public URL', async () => {
    connector(`process.stderr.write('https://fixture.trycloudflare.com\\n'); setTimeout(() => process.exit(1), 1000);`);
    start({ ENABLE_CLOUDFLARE_TUNNEL: '1' });
    await banner();
    expect(await exited).toBe(1);
    expect(output).toContain('Cloudflare Tunnel exited');
    expect(existsSync(join(directory, 'app.stopped'))).toBe(true);
  });

  it('stops the connector when the app crashes', async () => {
    connector(`process.stderr.write('https://fixture.trycloudflare.com\\n');`);
    writeFileSync(join(directory, 'app.mjs'), 'process.exit(2);');
    start({ ENABLE_CLOUDFLARE_TUNNEL: 'true' });
    expect(await exited).toBe(1);
    expect(output).not.toContain('APP IS RUNNING');
    expect(existsSync(join(directory, 'connector.stopped'))).toBe(true);
  });

  it('fails closed when cloudflared is unavailable', async () => {
    start({ ENABLE_CLOUDFLARE_TUNNEL: 'true', PATH: directory });
    expect(await exited).toBe(1);
    expect(output).toContain('Cloudflare Tunnel could not start');
    expect(existsSync(join(directory, 'app.json'))).toBe(false);
  });

  it.each([
    { ENABLE_CLOUDFLARE_TUNNEL: 'maybe' },
    { PORT: '70000' },
    { TUNNEL_START_TIMEOUT_SECONDS: '0' },
    { APP_ORIGIN: `https://user:${secret}@example.com` },
    { APP_ORIGIN: 'https://example.com/path' },
  ])('rejects invalid configuration without logging values: %j', async (overrides) => {
    start(overrides);
    expect(await exited).toBe(1);
    expect(output).toContain('Container startup failed');
    expect(output).not.toContain(secret);
    expect(existsSync(join(directory, 'app.json'))).toBe(false);
  });

  it('passes maintenance commands straight through without launching the runtime', () => {
    const result = spawnSync('/bin/sh', [join(root, 'docker-entrypoint.sh'), process.execPath, '--version'], {
      cwd: directory, env: { ENABLE_CLOUDFLARE_TUNNEL: 'true' }, encoding: 'utf8', timeout: 3000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(process.version);
    expect(existsSync(join(directory, 'app.json'))).toBe(false);
  });
});

// Accept equivalent short/long bind mounts while requiring a read-only secret mount.
const dataMount = /(?:^\s*-\s*["']?\.\/data:\/app\/data(?::rw)?["']?\s*$|source: \.\/data\s+target: \/app\/data\s*(?:\n|$))/mu;
const secretMount = /(?:^\s*-\s*["']?\.\/\.env:\/app\/\.env:ro["']?\s*$|source: \.\/\.env\s+target: \/app\/\.env\s+read_only: true\s*(?:\n|$))/mu;

describe('Docker Desktop packaging contracts', () => {
  it.each([
    '- ./data:/app/data\n- ./.env:/app/.env:ro',
    '- "./data:/app/data:rw"\n- "./.env:/app/.env:ro"',
    '- type: bind\n  source: ./data\n  target: /app/data\n- type: bind\n  source: ./.env\n  target: /app/.env\n  read_only: true',
  ])('accepts equivalent safe volume syntax: %s', (volumes) => {
    expect(volumes).toMatch(dataMount);
    expect(volumes).toMatch(secretMount);
  });

  it.each([
    '- ./.env:/app/.env',
    '- ./.env:/app/.env:rw',
    '- type: bind\n  source: ./.env\n  target: /app/.env\n  read_only: false',
  ])('rejects writable secret mounts: %s', (volumes) => {
    expect(volumes).not.toMatch(secretMount);
  });

  it('mounts private configuration read-only and data persistently without secret interpolation', () => {
    const compose = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('gdrive-team-uploader:');
    expect(compose).toMatch(dataMount);
    expect(compose).toMatch(secretMount);
    expect(compose).not.toContain('env_file:');
    expect(compose).not.toContain('${');
    expect(compose).toContain('127.0.0.1:3000:3000');
    expect(compose).toContain('init: true');
    expect(compose).toContain('stop_grace_period: 35s');
    expect(compose).toContain('/health/ready');
    expect(compose).toContain('max-size: "10m"');
    expect(compose).toContain('driver: bridge');
    expect(compose).not.toContain('internal: true');
  });

  it('copies the official connector, CA bundle and executable entrypoint into the non-root runtime', () => {
    const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/FROM cloudflare\/cloudflared:[\d.]+ AS cloudflared/u);
    expect(dockerfile).toContain('COPY --from=cloudflared /usr/local/bin/cloudflared');
    expect(dockerfile).toContain('/etc/ssl/certs/ca-certificates.crt');
    expect(dockerfile).toContain('COPY --chmod=0555 docker-entrypoint.sh');
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]');
    expect(dockerfile).toContain('USER 1000:1000');
  });
});

import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { config } from 'dotenv';

function positiveInteger(value, fallback, maximum, name) {
  if (value === undefined) return fallback;
  if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > maximum) {
    throw new Error(`Invalid ${name}`);
  }
  return Number(value);
}

function safeOrigin(value) {
  const url = new URL(value);
  if (url.origin !== value || url.username || url.password ||
      (url.hostname !== '[::1]' && !/^[a-z0-9.-]+$/u.test(url.hostname)) ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Invalid APP_ORIGIN');
  }
  return value;
}

/** No shell evaluation, no .env rewrites, no secrets in argv or cloudflared's environment. */
export async function run(command, env = { ...process.env }) {
  const loaded = config({ path: '.env', processEnv: env, override: false, quiet: true });
  if (loaded.error && loaded.error.code !== 'ENOENT') throw new Error('Cannot read runtime .env');
  const mode = (env.ENABLE_CLOUDFLARE_TUNNEL ?? 'false').toLowerCase();
  if (!['true', 'false', '1', '0'].includes(mode)) throw new Error('Invalid ENABLE_CLOUDFLARE_TUNNEL');
  const tunnelEnabled = mode === 'true' || mode === '1';
  const port = positiveInteger(env.PORT, 3000, 65535, 'PORT');
  const timeout = positiveInteger(env.TUNNEL_START_TIMEOUT_SECONDS, 60, 300, 'TUNNEL_START_TIMEOUT_SECONDS') * 1000;
  env.APP_ORIGIN = tunnelEnabled ? '' : safeOrigin(env.APP_ORIGIN || `http://localhost:${port}`);
  env.DOTENV_CONFIG_QUIET = 'true';
  if (!command.length) throw new Error('Missing application command');

  const children = new Set();
  const timers = new Set();
  let stopping = false;
  let shutdownDeadline;
  let result = 0;
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const say = (message) => process.stdout.write(`${message}\n`);
  const finishIfStopped = () => {
    if (stopping && children.size === 0) {
      clearTimeout(shutdownDeadline);
      finish(result);
    }
  };
  const shutdown = (code, message) => {
    if (stopping) return;
    stopping = true;
    result = code;
    if (message) say(message);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    // The app has a 30-second drain deadline; Compose allows 35 seconds.
    shutdownDeadline = setTimeout(() => {
      for (const child of children) child.kill('SIGKILL');
    }, 32_000);
    for (const child of children) child.kill('SIGTERM');
    finishIfStopped();
  };
  const stop = () => shutdown(0, 'Stopping app and Cloudflare Tunnel...');
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const launch = (executable, args, options, name) => {
    const child = spawn(executable, args, options);
    children.add(child);
    child.once('error', () => shutdown(1, `${name} could not start; check runtime configuration.`));
    child.once('exit', () => {
      if (!stopping) shutdown(1, `${name} exited; stopping the container.`);
    });
    child.once('close', () => {
      children.delete(child);
      finishIfStopped();
    });
    return child;
  };

  try {
    if (tunnelEnabled) {
      say('Connecting Cloudflare Quick Tunnel (temporary public HTTPS URL)...');
      const connector = launch('cloudflared', [
        'tunnel', '--no-autoupdate', '--config', '/dev/null',
        '--url', `http://127.0.0.1:${port}`, '--protocol', 'http2',
        '--metrics', '127.0.0.1:0', '--loglevel', 'info',
      ], {
        env: { PATH: env.PATH, HOME: '/tmp' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }, 'Cloudflare Tunnel');

      let resolveOrigin;
      const originFound = new Promise((resolve) => { resolveOrigin = resolve; });
      let assigned = false;
      // Raw connector logs stay private: only an exact trycloudflare.com origin is printed.
      for (const stream of [connector.stdout, connector.stderr]) {
        let pending = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => {
          if (assigned || stopping) return;
          pending += chunk;
          let newline;
          while ((newline = pending.indexOf('\n')) !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            const match = /https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com(?=[\s|"']|$)/u.exec(line);
            if (match) {
              assigned = true;
              resolveOrigin(match[0]);
              return;
            }
          }
          pending = pending.slice(-8192);
        });
      }
      const deadline = setTimeout(() => shutdown(1, 'Cloudflare URL timeout; check outbound DNS/HTTPS and TCP 7844, then restart.'), timeout);
      timers.add(deadline);
      const origin = await Promise.race([originFound, finished]);
      clearTimeout(deadline);
      timers.delete(deadline);
      if (stopping) return await finished;
      env.APP_ORIGIN = safeOrigin(origin);
    }

    if (!stopping) {
      launch(command[0], command.slice(1), { env, stdio: 'inherit' }, 'Application');
      // Liveness only: a missing Google grant must not suppress access to the admin link.
      const appDeadline = Date.now() + 30_000;
      const announce = async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/health/live`, { signal: AbortSignal.timeout(1500) });
          await response.body?.cancel();
          if (stopping) return;
          if (!response.ok) throw new Error('Not live');
          const border = '='.repeat(78);
          say(`\n${border}\n  GDRIVE TEAM UPLOADER — APP IS RUNNING\n${border}`);
          say(`\n  ${tunnelEnabled ? 'PUBLIC URL' : 'LOCAL URL'} : ${env.APP_ORIGIN}\n\n  ADMIN URL  : ${env.APP_ORIGIN}/admin\n`);
          if (tunnelEnabled) {
            say('  Quick Tunnel URL changes on restart. Share new links and sign in again.');
            say(`  Local probe: http://localhost:${port}/health/live (use PUBLIC URL for login).`);
          }
          say('  Google readiness: /health/ready; this banner does not verify uploads.');
          say(`  Docker Desktop: Stop / Start controls both the app and tunnel.\n${border}\n`);
        } catch {
          if (stopping) return;
          if (Date.now() >= appDeadline) {
            shutdown(1, 'Application startup timeout; check runtime configuration and data permissions.');
            return;
          }
          const timer = setTimeout(() => { timers.delete(timer); void announce(); }, 250);
          timers.add(timer);
        }
      };
      void announce();
    }
    return await finished;
  } catch {
    shutdown(1, 'Container startup failed; check runtime configuration.');
    return await finished;
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    for (const timer of timers) clearTimeout(timer);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Apply to files made by both children, including SQLite/WAL, even without the shell wrapper.
  process.umask(0o077);
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write('Container startup failed; check runtime configuration (secrets omitted).\n');
    process.exitCode = 1;
  });
}

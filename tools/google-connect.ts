import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GoogleDriveAdapter, type GoogleCredentials } from '../server/google.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = '.env.google-setup';
const TIMEOUT = 5 * 60_000;
const scalar = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._~+/@=-]{1,8192}$/.test(value);
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);

type ErrorCode = 'INVALID_CLIENT' | 'INVALID_OPTIONS' | 'INVALID_FOLDER' | 'OAUTH_LISTENER_FAILED'
  | 'OAUTH_BROWSER_FAILED' | 'OAUTH_TIMEOUT' | 'OAUTH_CANCELLED' | 'OAUTH_CALLBACK_INVALID'
  | 'OAUTH_STATE_INVALID' | 'OAUTH_DENIED' | 'OAUTH_TOKEN_INVALID' | 'GOOGLE_REQUEST_FAILED'
  | 'SETUP_WRITE_FAILED' | 'SETUP_FOLDER_CREATED_REQUIRES_REVIEW' | 'SETUP_CREATE_OUTCOME_REQUIRES_REVIEW';

/** Only allowlisted codes cross the CLI boundary; never include an upstream message/body/URL. */
export class GoogleConnectError extends Error {
  constructor(public readonly code: ErrorCode) { super(code); this.name = 'GoogleConnectError'; }
}

type DesktopClient = { clientId: string; clientSecret: string };
type OAuthCredentials = Extract<GoogleCredentials, { type: 'oauth' }>;
export type OwnerAuthorization = {
  credentials: OAuthCredentials;
  accessToken: string;
  expiresAt: number;
  scope: string;
};
export type CallbackRequest = { method?: string; url?: string };
export type CallbackReply = (status: number, message: string) => void;
export type LoopbackListener = { redirectUri: string; close: () => void };
export type OAuthOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  openBrowser?: (url: string, signal: AbortSignal) => Promise<void>;
  listen?: (handler: (request: CallbackRequest, reply: CallbackReply) => void) => Promise<LoopbackListener>;
  signal?: AbortSignal;
};

export function parseDesktopClient(value: unknown): DesktopClient {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'web' in value) throw new GoogleConnectError('INVALID_CLIENT');
  const installed = (value as Record<string, unknown>).installed;
  if (!installed || typeof installed !== 'object' || Array.isArray(installed)) throw new GoogleConnectError('INVALID_CLIENT');
  const data = installed as Record<string, unknown>;
  if (!scalar(data.client_id) || !scalar(data.client_secret)) throw new GoogleConnectError('INVALID_CLIENT');
  // Ignore endpoints in downloaded JSON: authorization and token hosts are fixed below.
  return { clientId: data.client_id, clientSecret: data.client_secret };
}

async function listenLoopback(handler: (request: CallbackRequest, reply: CallbackReply) => void): Promise<LoopbackListener> {
  return new Promise((resolveListener, reject) => {
    const server = createServer((req, res) => {
      handler(req, (status, message) => {
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'", 'Referrer-Policy': 'no-referrer', Connection: 'close' });
        res.end(message);
      });
    });
    server.on('error', () => reject(new GoogleConnectError('OAUTH_LISTENER_FAILED')));
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new GoogleConnectError('OAUTH_LISTENER_FAILED')); return; }
      resolveListener({ redirectUri: `http://127.0.0.1:${address.port}/oauth2callback`, close: () => { server.close(); server.closeIdleConnections(); } });
    });
  });
}

async function openBrowser(url: string, signal: AbortSignal): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
  await new Promise<void>((resolveBrowser, reject) => {
    // Never use a shell or print a fallback URL (it contains state).
    const child = spawn(command, [url], { shell: false, stdio: 'ignore', signal });
    child.once('error', () => reject(new GoogleConnectError('OAUTH_BROWSER_FAILED')));
    child.once('exit', code => code === 0 ? resolveBrowser() : reject(new GoogleConnectError('OAUTH_BROWSER_FAILED')));
  });
}

async function googleJson(url: string, init: RequestInit, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  try {
    const response = await fetcher(url, { ...init, redirect: 'error' });
    if (!response.ok) throw new Error();
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch { throw new GoogleConnectError('GOOGLE_REQUEST_FAILED'); }
}

/** Local desktop authorization only. Importing this module never starts a listener or consent. */
export async function authorizeOwner(client: DesktopClient, options: OAuthOptions = {}): Promise<OwnerAuthorization> {
  if (!scalar(client.clientId) || !scalar(client.clientSecret)) throw new GoogleConnectError('INVALID_CLIENT');
  if (options.signal?.aborted) throw new GoogleConnectError('OAUTH_CANCELLED');
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const controller = new AbortController();
  let listener: LoopbackListener | undefined;
  let used = false;
  let stopped = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: GoogleConnectError) => void;
  const codePromise = new Promise<string>((res, rej) => { resolveCode = res; rejectCode = rej; });
  // A callback may arrive while the browser adapter is still resolving.
  void codePromise.catch(() => {});
  let rejectStop!: (error: GoogleConnectError) => void;
  const stopPromise = new Promise<never>((_, reject) => { rejectStop = reject; });
  const stop = (code: 'OAUTH_CANCELLED' | 'OAUTH_TIMEOUT') => {
    stopped = true;
    controller.abort();
    listener?.close();
    rejectStop(new GoogleConnectError(code));
  };
  const cancel = () => stop('OAUTH_CANCELLED');
  const timer = setTimeout(() => stop('OAUTH_TIMEOUT'), TIMEOUT);
  options.signal?.addEventListener('abort', cancel, { once: true });
  const operation = async (): Promise<OwnerAuthorization> => {
    try {
      listener = await (options.listen ?? listenLoopback)((request, reply) => {
        if (used || stopped) { reply(410, 'Authorization callback is closed.'); return; }
        let url: URL;
        try { url = new URL(request.url ?? '', 'http://127.0.0.1'); }
        catch { reply(400, 'Invalid callback.'); return; }
        if (request.method !== 'GET' || url.pathname !== '/oauth2callback') { reply(404, 'Not found.'); return; }
        // Consume before any asynchronous exchange: concurrent callbacks cannot redeem twice.
        used = true;
        listener?.close();
        const fail = (code: ErrorCode) => { reply(400, 'Authorization failed. Restart setup.'); rejectCode(new GoogleConnectError(code)); };
        const receivedState = url.searchParams.get('state') ?? '';
        const received = Buffer.from(receivedState);
        const expected = Buffer.from(state);
        if (url.searchParams.getAll('state').length !== 1 || received.length !== expected.length || !timingSafeEqual(received, expected)) {
          fail('OAUTH_STATE_INVALID'); return;
        }
        if (url.searchParams.has('error')) { fail('OAUTH_DENIED'); return; }
        const code = url.searchParams.get('code');
        if (url.searchParams.getAll('code').length !== 1 || !scalar(code)) { fail('OAUTH_CALLBACK_INVALID'); return; }
        reply(200, 'Authorization received. You may close this window.');
        resolveCode(code);
      });
    } catch { throw new GoogleConnectError('OAUTH_LISTENER_FAILED'); }
    if (stopped) { listener.close(); throw new GoogleConnectError('OAUTH_CANCELLED'); }
    const redirect = new URL(listener.redirectUri);
    if (redirect.protocol !== 'http:' || redirect.hostname !== '127.0.0.1' || !redirect.port
      || redirect.pathname !== '/oauth2callback' || redirect.search || redirect.hash || redirect.username || redirect.password) {
      throw new GoogleConnectError('OAUTH_LISTENER_FAILED');
    }
    const consent = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    consent.search = new URLSearchParams({ client_id: client.clientId, redirect_uri: listener.redirectUri,
      response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
      state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
    try { await (options.openBrowser ?? openBrowser)(consent.href, controller.signal); }
    catch { throw new GoogleConnectError('OAUTH_BROWSER_FAILED'); }
    if (stopped) throw new GoogleConnectError('OAUTH_CANCELLED');
    const code = await codePromise;
    const data = await googleJson('https://oauth2.googleapis.com/token', {
      method: 'POST', signal: controller.signal, body: new URLSearchParams({ grant_type: 'authorization_code',
        client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: listener.redirectUri,
        code, code_verifier: verifier }),
    }, options.fetch ?? fetch);
    if (!scalar(data.access_token) || !scalar(data.refresh_token) || data.token_type !== 'Bearer'
      || typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 60
      || typeof data.scope !== 'string' || data.scope.trim() !== SCOPE) throw new GoogleConnectError('OAUTH_TOKEN_INVALID');
    return { credentials: { type: 'oauth', ...client, refreshToken: data.refresh_token }, accessToken: data.access_token,
      expiresAt: (options.now ?? Date.now)() + data.expires_in * 1000, scope: SCOPE };
  };
  try { return await Promise.race([operation(), stopPromise]); }
  finally {
    stopped = true;
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    controller.abort();
    listener?.close();
  }
}

function validateFolderName(name: string): void {
  if (typeof name !== 'string' || !name.trim() || Array.from(name).length > 255 || /[/\\\p{Cc}]/u.test(name)) {
    throw new GoogleConnectError('INVALID_FOLDER');
  }
}

/** No implicit mutation or retry: the operator must explicitly confirm creation. */
export async function createAuthorizedFolder(input: { name: string; confirmed: boolean }, token: string,
  fetcher: typeof fetch = fetch): Promise<{ folderId: string }> {
  if (input.confirmed !== true) throw new GoogleConnectError('INVALID_OPTIONS');
  validateFolderName(input.name);
  if (!scalar(token)) throw new GoogleConnectError('OAUTH_TOKEN_INVALID');
  const data = await googleJson('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: input.name, mimeType: 'application/vnd.google-apps.folder' }), signal: AbortSignal.timeout(20_000),
  }, fetcher);
  if (!validId(data.id)) throw new GoogleConnectError('INVALID_FOLDER');
  return { folderId: data.id };
}

export type SetupValues = { GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_SECRET: string; GOOGLE_REFRESH_TOKEN: string; DRIVE_FOLDER_ID: string };

/** Fixed ignored filename only. Never overwrite .env, an existing file, or a symlink. */
export async function writeSetupEnv(outputPath: string, values: SetupValues, repoRoot = ROOT): Promise<void> {
  const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'DRIVE_FOLDER_ID'] as const;
  if (resolve(outputPath) !== join(resolve(repoRoot), OUTPUT) || keys.some(key => !scalar(values[key])) || !validId(values.DRIVE_FOLDER_ID)) {
    throw new GoogleConnectError('SETUP_WRITE_FAILED');
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(outputPath, 'wx', 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(keys.map(key => `${key}=${values[key]}\n`).join(''), 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
  } catch {
    if (handle) {
      await handle.close().catch(() => {});
      await unlink(outputPath).catch(() => {});
    }
    throw new GoogleConnectError('SETUP_WRITE_FAILED');
  }
}

export type ConnectOptions = { clientJsonPath: string; target: { folderId: string } | { name: string; confirmed: boolean } };
export function parseConnectArgs(args: string[]): ConnectOptions {
  const values = new Map<string, string>();
  let confirmed = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--confirm-create' && !confirmed) { confirmed = true; continue; }
    if (!['--client-json', '--folder-id', '--create-folder'].includes(flag) || values.has(flag)
      || !args[i + 1] || args[i + 1].startsWith('--')) throw new GoogleConnectError('INVALID_OPTIONS');
    values.set(flag, args[++i]);
  }
  const clientJsonPath = values.get('--client-json');
  const folderId = values.get('--folder-id');
  const name = values.get('--create-folder');
  if (!clientJsonPath || Boolean(folderId) === Boolean(name) || (folderId && confirmed) || (name && !confirmed)) {
    throw new GoogleConnectError('INVALID_OPTIONS');
  }
  if (folderId) {
    if (!validId(folderId)) throw new GoogleConnectError('INVALID_FOLDER');
    return { clientJsonPath, target: { folderId } };
  }
  validateFolderName(name!);
  return { clientJsonPath, target: { name: name!, confirmed } };
}

export async function connectGoogle(options: ConnectOptions, deps: OAuthOptions & { repoRoot?: string } = {}): Promise<void> {
  if ('folderId' in options.target) {
    if (!validId(options.target.folderId)) throw new GoogleConnectError('INVALID_FOLDER');
  } else {
    if (options.target.confirmed !== true) throw new GoogleConnectError('INVALID_OPTIONS');
    validateFolderName(options.target.name);
  }
  let client: DesktopClient;
  try { client = parseDesktopClient(JSON.parse(await readFile(options.clientJsonPath, 'utf8'))); }
  catch { throw new GoogleConnectError('INVALID_CLIENT'); }
  const owner = await authorizeOwner(client, deps);
  let created = false;
  let createAttempted = false;
  try {
    createAttempted = !('folderId' in options.target);
    const folderId = 'folderId' in options.target ? options.target.folderId
      : (await createAuthorizedFolder(options.target, owner.accessToken, deps.fetch)).folderId;
    created = !('folderId' in options.target);
    // A Folder ID is not permission. Gate both user-selected and freshly created folders.
    await new GoogleDriveAdapter(owner.credentials, { fetch: deps.fetch, now: deps.now }).checkFolderAccess(folderId);
    const root = deps.repoRoot ?? ROOT;
    await writeSetupEnv(join(root, OUTPUT), { GOOGLE_CLIENT_ID: client.clientId, GOOGLE_CLIENT_SECRET: client.clientSecret,
      GOOGLE_REFRESH_TOKEN: owner.credentials.refreshToken, DRIVE_FOLDER_ID: folderId }, root);
  } catch (error) {
    if (created) throw new GoogleConnectError('SETUP_FOLDER_CREATED_REQUIRES_REVIEW');
    // A lost create response may still have committed remotely. Require inspection, not a blind rerun.
    if (createAttempted) throw new GoogleConnectError('SETUP_CREATE_OUTCOME_REQUIRES_REVIEW');
    if (error instanceof GoogleConnectError) throw error;
    throw new GoogleConnectError('GOOGLE_REQUEST_FAILED');
  }
}

// Usage: npx tsx tools/google-connect.ts --client-json /private/desktop.json --folder-id ID
// Or explicitly: --client-json /private/desktop.json --create-folder 'Team uploads' --confirm-create
// Existing folders must already be authorized to this app; otherwise stop for a separate Picker setup.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await connectGoogle(parseConnectArgs(process.argv.slice(2)), { signal: controller.signal });
    process.stdout.write('Google setup saved to .env.google-setup (0600). Merge privately into runtime secrets; browser/live gate still required.\n');
  } catch (error) {
    const code = error instanceof GoogleConnectError ? error.code : 'GOOGLE_REQUEST_FAILED';
    process.stderr.write(`Google setup failed: ${code}. Restart local setup after review; never share credentials or callback URLs.\n`);
    if (code === 'OAUTH_BROWSER_FAILED') process.stderr.write('Use a trusted desktop browser environment; no consent URL is printed.\n');
    if (code === 'SETUP_FOLDER_CREATED_REQUIRES_REVIEW') process.stderr.write('A folder was created. Inspect Drive and output permissions before retrying; no automatic deletion or retry occurred.\n');
    if (code === 'SETUP_CREATE_OUTCOME_REQUIRES_REVIEW') process.stderr.write('Folder creation outcome is uncertain. Inspect Drive before retrying to avoid duplicates.\n');
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

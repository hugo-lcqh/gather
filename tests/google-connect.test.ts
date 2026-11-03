import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authorizeOwner, connectGoogle, createAuthorizedFolder, parseConnectArgs, parseDesktopClient, writeSetupEnv } from '../tools/google-connect.js';
import type { CallbackReply, CallbackRequest, OAuthOptions, SetupValues } from '../tools/google-connect.js';

const scope = 'https://www.googleapis.com/auth/drive.file';
const client = { clientId: 'desktop.apps.googleusercontent.com', clientSecret: 'test-secret' };
const desktop = { installed: { client_id: client.clientId, client_secret: client.clientSecret } };
const token = { access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600, token_type: 'Bearer', scope };
const values: SetupValues = { GOOGLE_CLIENT_ID: client.clientId, GOOGLE_CLIENT_SECRET: client.clientSecret,
  GOOGLE_REFRESH_TOKEN: token.refresh_token, DRIVE_FOLDER_ID: 'folder' };
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const directories: string[] = [];
async function temp() {
  const root = await mkdtemp(join(tmpdir(), 'google-connect-'));
  directories.push(root);
  return root;
}
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function oauth(response: unknown = token) {
  let handler!: (request: CallbackRequest, reply: CallbackReply) => void;
  let consent!: URL;
  const close = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async () => json(response));
  const browser = vi.fn(async (url: string) => { consent = new URL(url); });
  const listen = vi.fn<NonNullable<OAuthOptions['listen']>>(async callback => {
    handler = callback;
    return { redirectUri: 'http://127.0.0.1:43210/oauth2callback', close };
  });
  const options: OAuthOptions = { fetch: fetcher, now: () => 1000, openBrowser: browser, listen };
  const ready = async () => { await vi.waitFor(() => expect(browser).toHaveBeenCalledOnce()); };
  const callback = (query = `state=${consent.searchParams.get('state')}&code=test-code`, method = 'GET', path = '/oauth2callback') => {
    const reply = vi.fn<CallbackReply>();
    handler({ method, url: `${path}?${query}` }, reply);
    return reply;
  };
  return { options, ready, callback, fetcher, browser, listen, close, consent: () => consent };
}

function driveFetcher(overrides: { folder?: unknown; token?: unknown; createStatus?: number } = {}) {
  return vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).includes('oauth2.googleapis.com')) return json(overrides.token ?? token);
    if (init?.method === 'POST') return json({ id: 'folder' }, overrides.createStatus ?? 200);
    if (String(url).includes('/about?')) return json({ user: { permissionId: 'owner' }, storageQuota: {} });
    return json(overrides.folder ?? { id: 'folder', mimeType: 'application/vnd.google-apps.folder', trashed: false,
      owners: [{ permissionId: 'owner' }], capabilities: { canAddChildren: true } });
  });
}

async function clientFile(root: string) {
  const path = join(root, 'desktop.json');
  await writeFile(path, JSON.stringify(desktop));
  return path;
}

function autoConsent(base: OAuthOptions): OAuthOptions {
  let callback!: (request: CallbackRequest, reply: CallbackReply) => void;
  return { ...base,
    listen: async handler => { callback = handler; return { redirectUri: 'http://127.0.0.1:43210/oauth2callback', close: vi.fn() }; },
    openBrowser: async url => { callback({ method: 'GET', url: `/oauth2callback?state=${new URL(url).searchParams.get('state')}&code=test-code` }, vi.fn()); },
  };
}

describe('desktop OAuth boundary', () => {
  it.each([null, {}, { web: desktop.installed }, { installed: {} }, { installed: { client_id: 'x', client_secret: 'bad\nvalue' } }, { ...desktop, web: {} }])(
    'rejects malformed/non-desktop credentials without echoing their data', input => {
      expect(() => parseDesktopClient(input)).toThrow('INVALID_CLIENT');
    });
  it('uses only installed credential values, not untrusted endpoints', () => {
    expect(parseDesktopClient({ installed: { ...desktop.installed, token_uri: 'https://attacker.test' } })).toEqual(client);
  });

  it('uses 32-byte state, PKCE S256, offline consent and the identical loopback redirect for exchange', async () => {
    const mock = oauth();
    const result = authorizeOwner(client, mock.options);
    await mock.ready();
    const consent = mock.consent();
    expect(consent.origin + consent.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(consent.searchParams.get('scope')).toBe(scope);
    expect(consent.searchParams.get('access_type')).toBe('offline');
    expect(consent.searchParams.get('prompt')).toBe('consent');
    expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
    expect(Buffer.from(consent.searchParams.get('state')!, 'base64url')).toHaveLength(32);
    expect(consent.searchParams.has('client_secret')).toBe(false);
    mock.callback();
    expect(await result).toEqual({ credentials: { type: 'oauth', ...client, refreshToken: token.refresh_token },
      accessToken: token.access_token, expiresAt: 3_601_000, scope });
    const [url, init] = mock.fetcher.mock.calls[0];
    expect(url).toBe('https://oauth2.googleapis.com/token');
    expect(init?.redirect).toBe('error');
    const body = init?.body as URLSearchParams;
    expect(body.get('redirect_uri')).toBe(consent.searchParams.get('redirect_uri'));
    expect(body.get('code')).toBe('test-code');
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(Buffer.from(body.get('code_verifier')!, 'base64url')).toHaveLength(32);
    expect(createHash('sha256').update(body.get('code_verifier')!).digest('base64url')).toBe(consent.searchParams.get('code_challenge'));
    expect(mock.close).toHaveBeenCalled();
  });

  it('consumes callback synchronously and exchanges only once under replay/concurrency', async () => {
    const mock = oauth();
    const result = authorizeOwner(client, mock.options);
    await mock.ready();
    expect(mock.callback().mock.calls[0][0]).toBe(200);
    expect(mock.callback().mock.calls[0][0]).toBe(410);
    await result;
    expect(mock.fetcher).toHaveBeenCalledOnce();
    expect(mock.callback().mock.calls[0][0]).toBe(410);
  });

  it.each(['state=wrong&code=secret', 'state=&code=secret', 'code=secret'])('rejects invalid state and prevents subsequent redemption: %s', async query => {
    const mock = oauth();
    const result = authorizeOwner(client, mock.options);
    const assertion = expect(result).rejects.toThrow('OAUTH_STATE_INVALID');
    await mock.ready();
    mock.callback(query);
    expect(mock.callback().mock.calls[0][0]).toBe(410);
    await assertion;
    expect(mock.fetcher).not.toHaveBeenCalled();
    expect(mock.close).toHaveBeenCalled();
  });

  it.each(['duplicate-state', 'duplicate-code', 'denied', 'missing-code'])('rejects ambiguous/denied callback: %s', async kind => {
    const mock = oauth();
    const result = authorizeOwner(client, mock.options);
    const assertion = expect(result).rejects.toThrow(/^OAUTH_/);
    await mock.ready();
    const state = mock.consent().searchParams.get('state');
    const query = kind === 'duplicate-state' ? `state=${state}&state=${state}&code=x`
      : kind === 'duplicate-code' ? `state=${state}&code=x&code=y`
        : kind === 'denied' ? `state=${state}&error=access_denied&error_description=secret` : `state=${state}`;
    mock.callback(query);
    await assertion;
    expect(mock.fetcher).not.toHaveBeenCalled();
  });

  it('ignores other paths and non-GET requests without consuming the valid callback', async () => {
    const mock = oauth();
    const result = authorizeOwner(client, mock.options);
    await mock.ready();
    expect(mock.callback('', 'POST').mock.calls[0][0]).toBe(404);
    expect(mock.callback('', 'GET', '/favicon.ico').mock.calls[0][0]).toBe(404);
    expect(mock.fetcher).not.toHaveBeenCalled();
    mock.callback();
    await result;
  });

  it('times out after five minutes, closes the listener, and rejects late callbacks', async () => {
    vi.useFakeTimers();
    const mock = oauth();
    const result = authorizeOwner(client, mock.options);
    const assertion = expect(result).rejects.toThrow('OAUTH_TIMEOUT');
    await vi.advanceTimersByTimeAsync(299_999);
    expect(mock.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(mock.close).toHaveBeenCalled();
    expect(mock.callback().mock.calls[0][0]).toBe(410);
    expect(mock.fetcher).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts an in-flight exchange on timeout without leaking upstream errors', async () => {
    vi.useFakeTimers();
    const mock = oauth();
    mock.fetcher.mockImplementation(async () => new Promise<Response>(() => {}));
    const result = authorizeOwner(client, mock.options);
    const assertion = expect(result).rejects.toThrow('OAUTH_TIMEOUT');
    await vi.advanceTimersByTimeAsync(1);
    mock.callback();
    await vi.advanceTimersByTimeAsync(299_999);
    await assertion;
    expect(mock.fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it('cancels and closes its listener', async () => {
    const mock = oauth();
    const controller = new AbortController();
    const result = authorizeOwner(client, { ...mock.options, signal: controller.signal });
    const assertion = expect(result).rejects.toThrow('OAUTH_CANCELLED');
    await mock.ready();
    controller.abort();
    await assertion;
    expect(mock.close).toHaveBeenCalled();
    expect(mock.fetcher).not.toHaveBeenCalled();
  });

  it('fails safely when the browser cannot launch, without printing a consent URL', async () => {
    const mock = oauth();
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    mock.browser.mockRejectedValue(new Error('secret callback URL'));
    await expect(authorizeOwner(client, mock.options)).rejects.toThrow('OAUTH_BROWSER_FAILED');
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    expect(mock.close).toHaveBeenCalled();
    expect(mock.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { ...token, refresh_token: undefined }, { ...token, scope: `${scope} https://www.googleapis.com/auth/drive` },
    { ...token, scope: undefined }, { ...token, expires_in: -1 }, { ...token, access_token: 'bad\nheader' },
    { ...token, token_type: 'unknown' },
  ])('fails closed for missing refresh token, unexpected scope or malformed token metadata', async invalidToken => {
    const mock = oauth(invalidToken);
    const result = authorizeOwner(client, mock.options);
    const assertion = expect(result).rejects.toThrow('OAUTH_TOKEN_INVALID');
    await mock.ready();
    mock.callback();
    await assertion;
  });

  it('sanitizes failed token responses', async () => {
    const mock = oauth();
    mock.fetcher.mockResolvedValue(json({ error_description: 'secret-response' }, 400));
    const result = authorizeOwner(client, mock.options);
    const assertion = expect(result).rejects.toThrow('GOOGLE_REQUEST_FAILED');
    await mock.ready();
    mock.callback();
    await assertion;
  });
});

describe('explicit folder selection and secure env output', () => {
  it('parses existing-folder and confirmed-create modes without accepting secrets in arguments', () => {
    expect(parseConnectArgs(['--client-json', '/private/client.json', '--folder-id', 'folder'])).toEqual({
      clientJsonPath: '/private/client.json', target: { folderId: 'folder' } });
    expect(parseConnectArgs(['--client-json', '/private/client.json', '--create-folder', 'Ảnh nhóm', '--confirm-create']).target)
      .toEqual({ name: 'Ảnh nhóm', confirmed: true });
  });
  it.each<{ args: string[] }>([
    [], ['--client-secret', 'secret'], ['--client-json', 'file'],
    ['--client-json', 'file', '--create-folder', 'new'],
    ['--client-json', 'file', '--folder-id', 'folder', '--confirm-create'],
    ['--client-json', 'file', '--folder-id', 'folder', '--create-folder', 'new', '--confirm-create'],
    ['--client-json', 'file', '--folder-id', '../folder'],
    ['--client-json', 'file', '--create-folder', 'bad\nname', '--confirm-create'],
  ].map(args => ({ args })))('rejects invalid or implicit mutation options', ({ args }) => {
    expect(() => parseConnectArgs(args)).toThrow();
  });

  it('never creates a folder without confirmation and validates Unicode names', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json({ id: 'folder' }));
    await expect(createAuthorizedFolder({ name: 'new', confirmed: false }, 'token', fetcher)).rejects.toThrow('INVALID_OPTIONS');
    for (const name of ['', ' ', 'x'.repeat(256), 'bad\nname', 'bad/path', 'bad\\path']) {
      await expect(createAuthorizedFolder({ name, confirmed: true }, 'token', fetcher)).rejects.toThrow('INVALID_FOLDER');
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect(await createAuthorizedFolder({ name: 'Ảnh nhóm 📷', confirmed: true }, 'token', fetcher)).toEqual({ folderId: 'folder' });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ name: 'Ảnh nhóm 📷', mimeType: 'application/vnd.google-apps.folder' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('creates an exclusive 0600 env containing only four allowlisted values and no access token', async () => {
    const root = await temp();
    const output = join(root, '.env.google-setup');
    await writeSetupEnv(output, { ...values, accessToken: token.access_token } as SetupValues, root);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
    const contents = await readFile(output, 'utf8');
    expect(contents).toBe(Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
    expect(contents).not.toContain(token.access_token);
    await expect(writeSetupEnv(output, { ...values, GOOGLE_REFRESH_TOKEN: 'replacement' }, root)).rejects.toThrow('SETUP_WRITE_FAILED');
    expect(await readFile(output, 'utf8')).toBe(contents);
  });

  it('does not overwrite symlinks, .env or paths outside the fixed output', async () => {
    const root = await temp();
    const output = join(root, '.env.google-setup');
    const target = join(root, 'target');
    await writeFile(target, 'untouched');
    await symlink(target, output);
    await expect(writeSetupEnv(output, values, root)).rejects.toThrow('SETUP_WRITE_FAILED');
    expect(await readFile(target, 'utf8')).toBe('untouched');
    for (const path of [join(root, '.env'), join(root, '..', '.env.google-setup'), join(root, 'other.env')]) {
      await expect(writeSetupEnv(path, values, root)).rejects.toThrow('SETUP_WRITE_FAILED');
    }
  });

  it.each(['bad\nEVIL=1', '$(command)', 'token#comment', 'token with spaces', '"quoted"'])('rejects env injection before file creation', async refresh => {
    const root = await temp();
    await expect(writeSetupEnv(join(root, '.env.google-setup'), { ...values, GOOGLE_REFRESH_TOKEN: refresh }, root)).rejects.toThrow('SETUP_WRITE_FAILED');
    expect(await readdir(root)).toEqual([]);
  });

  it('racing writers produce exactly one successful output', async () => {
    const root = await temp();
    const output = join(root, '.env.google-setup');
    const results = await Promise.allSettled([writeSetupEnv(output, values, root), writeSetupEnv(output, values, root)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await stat(output)).mode & 0o777).toBe(0o600);
  });

  it('checks the operator-selected folder via the adapter without creating a folder', async () => {
    const root = await temp();
    const fetcher = driveFetcher();
    await connectGoogle({ clientJsonPath: await clientFile(root), target: { folderId: 'folder' } }, {
      ...autoConsent({ fetch: fetcher }), repoRoot: root,
    });
    expect(fetcher.mock.calls.some(([url, init]) => String(url).includes('/drive/v3/files?') && init?.method === 'POST')).toBe(false);
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('/files/folder?'))).toBe(true);
    expect(await readFile(join(root, '.env.google-setup'), 'utf8')).toContain('DRIVE_FOLDER_ID=folder\n');
  });

  it('rejects unowned folders and never persists credentials', async () => {
    const root = await temp();
    const fetcher = driveFetcher({ folder: { id: 'folder', owners: [{ permissionId: 'someone-else' }] } });
    await expect(connectGoogle({ clientJsonPath: await clientFile(root), target: { folderId: 'folder' } }, {
      ...autoConsent({ fetch: fetcher }), repoRoot: root,
    })).rejects.toThrow('GOOGLE_REQUEST_FAILED');
    expect(await readdir(root)).toEqual(['desktop.json']);
  });

  it('does not persist partial output when authorization lacks a refresh token', async () => {
    const root = await temp();
    const fetcher = driveFetcher({ token: { ...token, refresh_token: undefined } });
    await expect(connectGoogle({ clientJsonPath: await clientFile(root), target: { folderId: 'folder' } }, {
      ...autoConsent({ fetch: fetcher }), repoRoot: root,
    })).rejects.toThrow('OAUTH_TOKEN_INVALID');
    expect(await readdir(root)).toEqual(['desktop.json']);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('creates a confirmed folder once, validates ownership, then saves its ID', async () => {
    const root = await temp();
    const fetcher = driveFetcher();
    await connectGoogle({ clientJsonPath: await clientFile(root), target: { name: 'Ảnh nhóm', confirmed: true } }, {
      ...autoConsent({ fetch: fetcher }), repoRoot: root,
    });
    const mutations = fetcher.mock.calls.filter(([url, init]) => String(url).includes('/drive/v3/files?') && init?.method === 'POST');
    expect(mutations).toHaveLength(1);
    expect(fetcher.mock.calls.findIndex(([url]) => String(url).includes('/files/folder?')))
      .toBeGreaterThan(fetcher.mock.calls.indexOf(mutations[0]));
    expect(await readFile(join(root, '.env.google-setup'), 'utf8')).toContain('DRIVE_FOLDER_ID=folder\n');
  });

  it('does not retry a failed create request or write output', async () => {
    const root = await temp();
    const fetcher = driveFetcher({ createStatus: 503 });
    await expect(connectGoogle({ clientJsonPath: await clientFile(root), target: { name: 'new', confirmed: true } }, {
      ...autoConsent({ fetch: fetcher }), repoRoot: root,
    })).rejects.toThrow('SETUP_CREATE_OUTCOME_REQUIRES_REVIEW');
    expect(fetcher.mock.calls.filter(([url, init]) => String(url).includes('/drive/v3/files?') && init?.method === 'POST')).toHaveLength(1);
    expect(await readdir(root)).toEqual(['desktop.json']);
  });

  it('reports created-folder partial failure without deleting or retrying creation', async () => {
    const root = await temp();
    const fetcher = driveFetcher();
    await writeFile(join(root, '.env.google-setup'), 'existing-private-config');
    await expect(connectGoogle({ clientJsonPath: await clientFile(root), target: { name: 'New folder', confirmed: true } }, {
      ...autoConsent({ fetch: fetcher }), repoRoot: root,
    })).rejects.toThrow('SETUP_FOLDER_CREATED_REQUIRES_REVIEW');
    expect(fetcher.mock.calls.filter(([url, init]) => String(url).includes('/drive/v3/files?') && init?.method === 'POST')).toHaveLength(1);
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'DELETE' || init?.method === 'PATCH')).toBe(false);
    expect(await readFile(join(root, '.env.google-setup'), 'utf8')).toBe('existing-private-config');
  });
});

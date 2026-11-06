import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { createApp } from '../../server/app.js';
import { AuthService } from '../../server/auth.js';
import { UploaderDatabase } from '../../server/db.js';
import { GoogleDriveAdapter } from '../../server/google.js';
import { EnvDriveRegistry } from '../../server/drive-registry.js';
import { GoogleAccountsStore } from '../../server/google-accounts-store.js';
import { GoogleOAuthService } from '../../server/google-oauth.js';
import { SecretCipher } from '../../server/secret-cipher.js';
import { SHARE_CREATION_LEASE_MS, ShareCreationStore } from '../../server/share-creation-store.js';
import { ShareCreationService } from '../../server/share-creation.js';
import { SessionCipher } from '../../server/upload-store.js';
import { UploadService } from '../../server/uploads.js';

// Real built UI + HTTP/auth + SQLite + service + Drive adapter. Only Google HTTP is fake.
// These synthetic fixtures prove our contract, NOT Google's support for fixed-ID folders.
// Never retain browser capabilities/PINs in Playwright diagnostic artifacts.
base.use({ trace: 'off', video: 'off', screenshot: 'off' });
const ROOT = 'qa-configured-root';
const MANUAL = 'qa-authorized-manual';
const INSTANCE = 'qa-auto-subfolder';
const PASSWORD = 'qa-admin-password-only';
const SUCCESS = 'Đã tạo link chia sẻ. Sao chép link để gửi cho nhóm.';
const AUTO = 'Tự tạo thư mục con trong Team Uploads';
const MANUAL_LABEL = 'Nhập Folder ID / URL thủ công';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

type Metadata = {
  id: string; name: string; mimeType: string; parents: string[];
  appProperties: Record<string, string>;
};
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((done) => { release = done; });
  return { promise, release };
}
interface Harness {
  origin: string;
  db: UploaderDatabase;
  store: ShareCreationStore;
  google: FakeGoogle;
  restart: (root?: string) => void;
  advance: (ms: number) => void;
  close: () => Promise<void>;
}
class FakeGoogle {
  allocations = 0;
  folderPosts: Metadata[] = [];
  uploadPosts: Metadata[] = [];
  folders = new Map<string, Metadata>();
  files = new Map<string, Metadata & { size: string }>();
  folderReads: string[] = [];
  unexpected: string[] = [];
  loseFolderResponse = false;
  rejectFolder: 'quota' | 'mismatch' | null = null;
  holdFolder = false;
  gate = deferred();
  constructor(private readonly currentDb: () => UploaderDatabase) {}
  private access(id: string) {
    return { id, mimeType: FOLDER_MIME, trashed: false, owners: [{ permissionId: 'qa-owner' }], capabilities: { canAddChildren: true } };
  }
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.href === 'https://oauth2.googleapis.com/token') {
      return Response.json({ access_token: 'synthetic-server-only-token', expires_in: 3600 });
    }
    if (url.origin !== 'https://www.googleapis.com') throw new Error('Unexpected mock origin');
    if (url.pathname === '/drive/v3/about') return Response.json({ user: { permissionId: 'qa-owner' }, storageQuota: {} });
    if (url.pathname === '/drive/v3/files/generateIds') {
      this.allocations++;
      return Response.json({ ids: [`qa-allocated-${this.allocations}`] });
    }
    if (url.pathname.startsWith('/drive/v3/files/')) {
      const id = url.pathname.slice('/drive/v3/files/'.length);
      if ([ROOT, MANUAL, 'qa-new-root'].includes(id)) return Response.json(this.access(id));
      const file = this.files.get(id);
      if (file) return Response.json({ ...this.access(id), ...file });
      this.folderReads.push(id);
      const folder = this.folders.get(id);
      return folder ? Response.json({ ...this.access(id), ...folder }) : Response.json({}, { status: 404 });
    }
    if (url.pathname === '/drive/v3/files' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Metadata;
      // Assertions at the actual adapter side-effect boundary: saved before POST, no await in DB tx.
      const db = this.currentDb();
      const saved = db.connection.prepare('SELECT folder_id, parent_folder_id, state FROM share_creation_requests WHERE request_id = ?')
        .get(body.appProperties.uploaderShareRequestId);
      expect(saved).toEqual({ folder_id: body.id, parent_folder_id: body.parents[0], state: 'pending' });
      expect(db.connection.inTransaction).toBe(false);
      expect(url.search).toBe('?fields=id');
      expect(body.mimeType).toBe(FOLDER_MIME);
      expect(body.parents).toHaveLength(1);
      expect(body.appProperties.uploaderInstanceId).toBe(INSTANCE);
      this.folderPosts.push(body);
      if (this.holdFolder) await this.gate.promise;
      if (this.rejectFolder === 'quota') return Response.json({ error: { errors: [{ reason: 'storageQuotaExceeded' }] } }, { status: 403 });
      this.folders.set(body.id, this.rejectFolder === 'mismatch' ? { ...body, parents: ['unrelated-parent'] } : body);
      if (this.loseFolderResponse) {
        this.loseFolderResponse = false;
        throw new TypeError('Synthetic response lost after folder persisted upstream');
      }
      return Response.json({ id: body.id });
    }
    if (url.pathname === '/upload/drive/v3/files' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Metadata;
      this.uploadPosts.push(body);
      this.files.set(body.id, { ...body, size: new Headers(init.headers).get('X-Upload-Content-Length')! });
      return new Response(null, { status: 200, headers: { Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${body.id}` } });
    }
    this.unexpected.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    throw new Error('Unexpected Google endpoint (including permissions/name search)');
  };
}

function seedV2(path: string) {
  const legacy = new Database(path);
  try {
    legacy.exec(readFileSync(resolve('server/schema.sql'), 'utf8'));
    legacy.exec(readFileSync(resolve('server/schema-v2.sql'), 'utf8'));
    legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
    for (const version of [1, 2]) legacy.prepare('INSERT INTO schema_migrations VALUES (?, ?)').run(version, '2026-11-01T00:00:00.000Z');
    legacy.prepare('INSERT INTO shares (id,slug,title,folder_id,created_at) VALUES (?,?,?,?,?)')
      .run('legacy-share', 'legacy-share', 'Legacy v2 campaign', MANUAL, '2026-11-01T00:00:00.000Z');
    legacy.prepare(`INSERT INTO uploads
      (id,share_id,idempotency_key,request_hash,drive_file_id,uploader_name,file_name,file_size,mime_type,status,
       google_offset,reserved_bytes,lease_expires_at,created_at,updated_at,completed_at,sender_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('legacy-upload', 'legacy-share', 'legacy-key', 'legacy-hash', 'legacy-file', 'Legacy sender', 'legacy.jpg', 8,
        'image/jpeg', 'completed', 8, 0, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', null);
  } finally { legacy.close(); }
}
async function startApp(path: string, legacy = false): Promise<Harness> {
  mkdirSync(dirname(path), { recursive: true });
  if (legacy) seedV2(path);
  let offset = 0;
  const clock = () => Date.now() + offset;
  const dbClock = () => new Date(clock());
  const db = new UploaderDatabase(path, dbClock);
  const server = createServer();
  await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const google = new FakeGoogle(() => app.db);
  function wire(root = ROOT) {
    const auth = new AuthService({ shares: app.db, adminPassword: PASSWORD, sessionPepper: 'qa-subfolder-session-pepper-at-least-32-bytes', clock });
    const drive = new GoogleDriveAdapter({ type: 'oauth', clientId: 'synthetic-client', clientSecret: 'synthetic-secret', refreshToken: 'synthetic-refresh' }, { fetch: google.fetch, appOrigin: origin, now: clock });
    const uploads = new UploadService({ db: app.db, drive, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 31)]]), 1), instanceId: INSTANCE, clock: dbClock });
    const shareCreation = new ShareCreationService({ store: app.store, drive, rootFolderId: root, instanceId: INSTANCE });
    const registry = new EnvDriveRegistry(drive);
    const accounts = new GoogleAccountsStore(app.db, new SecretCipher(new Map([[1, Buffer.alloc(32, 31)]]), 1), {
      envAccountConfigured: true, envWebClient: { clientId: 'synthetic-client', clientSecret: 'synthetic-secret' },
    });
    const oauth = new GoogleOAuthService(accounts, { connect: async () => { throw new Error('OAuth outside env-only regression'); } }, { appOrigin: origin, fetch: google.fetch });
    server.on('request', createApp({ appOrigin: origin, auth, uploads, shareCreation, driveRegistry: registry,
      googleAccounts: { store: accounts, oauth, registry, fetch: google.fetch, envAccount: () => ({
        id: 'env', email: 'env@example.test', displayName: 'Environment', status: 'active', isDefault: true,
        rootFolderId: root, shareCount: app.db.listShares().length, quota: null,
      }) }, staticDir: resolve('dist/web'), isReady: () => true }));
  }
  const app: Harness = {
    origin, db, store: new ShareCreationStore(db, dbClock), google,
    advance: (ms) => { offset += ms; },
    restart: (root = ROOT) => {
      server.removeAllListeners('request');
      app.db.close();
      app.db = new UploaderDatabase(path, dbClock);
      app.store = new ShareCreationStore(app.db, dbClock);
      wire(root);
    },
    close: async () => {
      google.gate.release();
      await new Promise<void>((yes, no) => { server.close((error) => error ? no(error) : yes()); server.closeAllConnections(); });
      app.db.close();
      expect(google.unexpected).toEqual([]);
    },
  };
  wire();
  return app;
}
const test = base.extend<{ app: Harness }>({
  app: async ({ browserName }, use, info) => {
    info.annotations.push({ type: 'boundary', description: `${browserName}; Google HTTP mocked; no live Google writes` });
    const app = await startApp(info.outputPath('app.sqlite'));
    try { await use(app); } finally { await app.close(); }
  },
});
async function login(page: Page, app: Harness) {
  await page.goto(`${app.origin}/admin`);
  await page.getByLabel('Mật khẩu Admin').fill(PASSWORD);
  await page.getByRole('button', { name: 'Đăng nhập Admin', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tạo link mới' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true })).toBeEnabled();
  // Single env identity retains automatic/manual choices without an account picker.
  await expect(page.getByLabel('Tài khoản Google lưu file')).toHaveCount(0);
  await expect(page.getByText('Biến môi trường', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tắt env@example.test', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Bí mật ứng dụng (Client Secret)')).toHaveCount(0);
}
async function session(page: Page, app: Harness) {
  const response = await page.request.post(`${app.origin}/api/auth/login`, { headers: { Origin: app.origin }, data: { password: PASSWORD } });
  expect(response.status()).toBe(200);
  return (await response.json() as { csrfToken: string }).csrfToken;
}
function post(page: Page, app: Harness, csrf: string, body: object, key?: string) {
  return page.request.post(`${app.origin}/api/admin/shares`, { headers: {
    Origin: app.origin, 'X-CSRF-Token': csrf, ...(key ? { 'Idempotency-Key': key } : {}),
  }, data: body });
}
async function upload(page: Page, app: Harness, slug: string, pin?: string) {
  let mediaPuts = 0;
  await page.route('https://www.googleapis.com/upload/drive/v3/files?*', async (route) => {
    mediaPuts++;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await page.goto(`${app.origin}/s/${slug}`);
  await page.getByLabel('Tên người gửi').fill('QA synthetic sender');
  if (pin) await page.getByLabel('Mã PIN', { exact: true }).fill(pin);
  await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Xin chào, QA synthetic sender.', exact: true })).toBeVisible();
  await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles({ name: 'qa-child.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(128, 1) });
  await expect(page.locator('.file-row').filter({ hasText: 'qa-child.jpg' })).toContainText('Đã lưu vào Drive');
  expect(mediaPuts).toBe(1);
}

// AC1/2/6/7: destination assertions cross every real layer, not a fulfilled fake create-share response.
test('default auto: Unicode child metadata, verification gate, locked form and upload to child, not root', async ({ page, app }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page, app);
  const group = page.getByRole('group', { name: 'Nơi lưu trên Google Drive' });
  await expect(group).toBeVisible();
  await expect(page.getByRole('radio', { name: AUTO })).toBeChecked();
  await expect(page.getByLabel('Google Drive Folder ID / URL')).toHaveCount(0);
  await page.getByRole('radio', { name: AUTO }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: MANUAL_LABEL })).toBeChecked();
  await page.getByLabel('Google Drive Folder ID / URL').fill(MANUAL);
  await page.keyboard.press('Shift+Tab');
  await page.getByRole('radio', { name: AUTO }).check();
  const title = 'Ngày hội 👨‍👩‍👧 "QA"';
  await page.getByLabel('Tên link', { exact: true }).fill('  Ngày hội 👨‍👩‍👧 "QA"  ');
  await page.getByPlaceholder('Ít nhất 4 ký tự').fill('qa-pin-4826');
  await expect(page.getByText(`Team Uploads / ${title}`, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  app.google.holdFolder = true;
  const sent = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/api/admin/shares'));
  await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
  const request = await sent;
  expect(request.postDataJSON()).toEqual({ title, folderMode: 'auto', maxFileBytes: 10 * 1024 ** 3, passcode: 'qa-pin-4826', accountId: 'env' });
  const key = request.headers()['idempotency-key'];
  expect(key).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  await expect.poll(() => app.google.folderPosts.length).toBe(1);
  for (const input of [page.getByLabel('Tên link', { exact: true }), page.getByPlaceholder('Ít nhất 4 ký tự'), page.getByLabel('Hạn mức mỗi file (GB)'), page.getByRole('radio', { name: AUTO }), page.getByRole('radio', { name: MANUAL_LABEL })]) await expect(input).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Đang tạo thư mục và link…', exact: true })).toBeDisabled();
  expect(app.db.listShares()).toEqual([]);
  const pending = app.store.get(key)!;
  expect((await page.request.get(`${app.origin}/api/shares/${pending.share_slug}`)).status()).toBe(404);
  app.google.gate.release();
  await expect(page.getByText(SUCCESS, { exact: true })).toBeVisible();
  const share = app.db.listShares()[0];
  expect(share.folder_id).not.toBe(ROOT);
  expect(app.google.folderPosts).toEqual([{ id: share.folder_id, name: title, mimeType: FOLDER_MIME, parents: [ROOT], appProperties: { uploaderShareRequestId: pending.request_id, uploaderInstanceId: INSTANCE } }]);
  expect(app.google.folderReads.filter((id) => id === share.folder_id)).toHaveLength(2);
  expect(app.store.get(key)?.state).toBe('completed');
  await expect(page.getByRole('radio', { name: AUTO })).toBeChecked();
  await expect(page.getByPlaceholder('Ít nhất 4 ký tự')).toHaveValue('');
  const publicResponse = await page.request.get(`${app.origin}/api/shares/${share.slug}`);
  expect(publicResponse.headers()['cache-control']).toBe('no-store');
  expect(await publicResponse.text()).not.toMatch(/folderId|qa-configured-root|synthetic-server-only-token/);
  await upload(page, app, share.slug, 'qa-pin-4826');
  expect(app.google.uploadPosts[0].parents).toEqual([share.folder_id]);
  expect(app.db.listUploads(share.id)[0]).toMatchObject({ status: 'completed', reserved_bytes: 0 });
});

for (const value of [MANUAL, `https://drive.google.com/drive/u/0/folders/${MANUAL}?usp=sharing`]) {
  test(`manual UI parses ${value.startsWith('https') ? 'URL' : 'ID'}, rejects invalid URL and never provisions a folder`, async ({ page, app }) => {
    await login(page, app);
    await page.getByRole('radio', { name: MANUAL_LABEL }).check();
    await page.getByLabel('Tên link', { exact: true }).fill('Manual / legacy title');
    await page.getByLabel('Google Drive Folder ID / URL').fill('https://attacker.invalid/folders/injected');
    await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('Folder chưa hợp lệ');
    expect(app.google.allocations).toBe(0);
    expect(app.db.listShares()).toEqual([]);
    await page.getByLabel('Google Drive Folder ID / URL').fill(value);
    await page.getByRole('radio', { name: AUTO }).check();
    await page.getByRole('radio', { name: MANUAL_LABEL }).check();
    await expect(page.getByLabel('Google Drive Folder ID / URL')).toHaveValue(value);
    const sent = page.waitForRequest((req) => req.method() === 'POST' && req.url().endsWith('/api/admin/shares'));
    await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
    expect((await sent).postDataJSON()).toEqual({ title: 'Manual / legacy title', folderMode: 'manual', folderId: MANUAL, maxFileBytes: 10 * 1024 ** 3, accountId: 'env' });
    await expect(page.getByText(SUCCESS, { exact: true })).toBeVisible();
    expect(app.google.folderPosts).toEqual([]);
    expect(app.google.allocations).toBe(0);
    expect(app.db.listShares()[0].folder_id).toBe(MANUAL);
    await upload(page, app, app.db.listShares()[0].slug);
    expect(app.google.uploadPosts[0].parents).toEqual([MANUAL]);
  });
}

test('legacy manual no-key API remains usable without auto provisioning', async ({ page, app }) => {
  const csrf = await session(page, app);
  const response = await post(page, app, csrf, { title: 'Legacy / title', folderId: MANUAL });
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject({ folderId: MANUAL });
  expect(app.google.allocations).toBe(0);
  expect(app.google.folderPosts).toEqual([]);
  expect(app.db.connection.prepare('SELECT * FROM share_creation_requests').all()).toEqual([]);
});

test('concurrent same-key work conflicts; replay is identical; equal title with a new key gets a distinct child', async ({ page, app }) => {
  const csrf = await session(page, app);
  const key = randomUUID();
  const body = { title: 'Same campaign', folderMode: 'auto' };
  app.google.holdFolder = true;
  const first = post(page, app, csrf, body, key);
  await expect.poll(() => app.google.folderPosts.length).toBe(1);
  const busy = await post(page, app, csrf, body, key);
  expect(busy.status()).toBe(409);
  expect(await busy.json()).toMatchObject({ error: { code: 'CONFLICT', retryable: true, retryAfterMs: 2000 } });
  const mismatch = await post(page, app, csrf, { ...body, title: 'Changed' }, key);
  expect(mismatch.status()).toBe(409);
  expect(await mismatch.json()).toMatchObject({ error: { code: 'CONFLICT', retryable: false } });
  expect(app.db.listShares()).toEqual([]);
  expect(app.google.allocations).toBe(1);
  app.google.gate.release();
  const created = await first;
  expect(created.status()).toBe(201);
  const dto = await created.json();
  const replay = await post(page, app, csrf, body, key);
  expect(replay.status()).toBe(201);
  expect(await replay.json()).toEqual(dto);
  const distinct = await post(page, app, csrf, body, randomUUID());
  expect(distinct.status()).toBe(201);
  const other = await distinct.json();
  expect(other.id).not.toBe(dto.id);
  expect(other.folderId).not.toBe(dto.folderId);
  expect(app.google.folderPosts).toHaveLength(2);
  expect(app.google.allocations).toBe(2);
  expect(app.db.listShares()).toHaveLength(2);
});

test('lost Google POST response: explicit UI retry respects delay and preserves key, payload, PIN and fixed child', async ({ page, app }) => {
  await login(page, app);
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  const attempts: { key: string; body: object }[] = [];
  page.on('request', (req) => { if (req.method() === 'POST' && req.url().endsWith('/api/admin/shares')) attempts.push({ key: req.headers()['idempotency-key'], body: req.postDataJSON() }); });
  app.google.loseFolderResponse = true;
  await page.getByLabel('Tên link', { exact: true }).fill('Recover lost upstream response');
  await page.getByPlaceholder('Ít nhất 4 ký tự').fill('qa-retry-4826');
  await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Chưa thể hoàn tất');
  expect(app.db.listShares()).toEqual([]);
  expect(app.google.folders.size).toBe(1);
  const retry = page.getByRole('button', { name: 'Thử lại tạo link', exact: true });
  await expect(retry).toBeDisabled();
  await expect(page.getByLabel('Tên link', { exact: true })).toBeDisabled();
  await page.clock.runFor(1999);
  await expect(retry).toBeDisabled();
  expect(attempts).toHaveLength(1);
  await page.clock.runFor(1);
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page.getByText(SUCCESS, { exact: true })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(app.google.allocations).toBe(1);
  expect(app.google.folderPosts).toHaveLength(1);
  expect(app.db.listShares()).toHaveLength(1);
  expect(app.db.listShares()[0].folder_id).toBe(app.google.folderPosts[0].id);
  const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(storage).not.toMatch(/qa-retry-4826|synthetic-server-only-token|synthetic-refresh|upload_id=/);
});

test('lost browser 201 response replays the completed share and renders one list row without another Google call', async ({ page, app }) => {
  await login(page, app);
  const attempts: { key: string; body: object }[] = [];
  await page.route('**/api/admin/shares', async (route) => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    attempts.push({ key: route.request().headers()['idempotency-key'], body: route.request().postDataJSON() });
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    if (attempts.length === 1) await route.abort('connectionfailed');
    else await route.fulfill({ response });
  });
  await page.getByLabel('Tên link', { exact: true }).fill('Lost browser response');
  await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Thử lại tạo link', exact: true })).toBeEnabled();
  expect(app.db.listShares()).toHaveLength(1);
  await page.getByRole('button', { name: 'Làm mới danh sách', exact: true }).click();
  await expect(page.locator('.link-list li')).toHaveCount(1);
  expect(attempts).toHaveLength(1);
  await page.getByRole('button', { name: 'Thử lại tạo link', exact: true }).click();
  await expect(page.getByText(SUCCESS, { exact: true })).toBeVisible();
  expect(attempts[1]).toEqual(attempts[0]);
  await expect(page.locator('.link-list li')).toHaveCount(1);
  expect(app.google.allocations).toBe(1);
  expect(app.google.folderPosts).toHaveLength(1);
});

test('final DB failure rolls back the share and recovery verifies the existing child without another POST', async ({ page, app }) => {
  const csrf = await session(page, app);
  const key = randomUUID();
  const body = { title: 'Final commit recovery', folderMode: 'auto' };
  app.db.connection.exec(`CREATE TRIGGER qa_fail_completion BEFORE UPDATE OF state ON share_creation_requests
    WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'synthetic commit failure'); END`);
  const failed = await post(page, app, csrf, body, key);
  expect(failed.status()).toBe(503);
  expect(await failed.json()).toMatchObject({ error: { code: 'DRIVE_UNAVAILABLE', retryable: true } });
  expect(app.db.listShares()).toEqual([]);
  expect(app.store.get(key)).toMatchObject({ state: 'pending', lease_token: null });
  expect(app.google.folders.size).toBe(1);
  app.db.connection.exec('DROP TRIGGER qa_fail_completion');
  const recovered = await post(page, app, csrf, body, key);
  expect(recovered.status()).toBe(201);
  expect(app.store.get(key)?.state).toBe('completed');
  expect(app.db.listShares()).toHaveLength(1);
  expect(app.google.folderPosts).toHaveLength(1);
  expect(app.google.allocations).toBe(1);
});

test('reopened services recover a persisted ID only after lease expiry, using the saved root rather than new config', async ({ page, app }) => {
  const key = randomUUID();
  const body = { title: 'Crash before POST', folderMode: 'auto' };
  app.store.reserve({ idempotency_key: key, folder_mode: 'auto', title: body.title, parent_folder_id: ROOT });
  const claim = app.store.claim(key)!;
  app.store.saveFolderId(key, claim.lease_token!, 'qa-persisted-child');
  app.restart('qa-new-root');
  const csrf = await session(page, app);
  const busy = await post(page, app, csrf, body, key);
  expect(busy.status()).toBe(409);
  expect(app.google.folderPosts).toEqual([]);
  app.advance(SHARE_CREATION_LEASE_MS);
  const recovered = await post(page, app, csrf, body, key);
  expect(recovered.status()).toBe(201);
  expect(await recovered.json()).toMatchObject({ folderId: 'qa-persisted-child' });
  expect(app.google.folderPosts[0].parents).toEqual([ROOT]);
  expect(app.google.allocations).toBe(0);
  expect(app.db.listShares()).toHaveLength(1);
});

test('reopened services recover after upstream creation and a completed replay remains Google-independent', async ({ page, app }) => {
  let csrf = await session(page, app);
  const key = randomUUID();
  const body = { title: 'Crash after POST', folderMode: 'auto' };
  app.google.loseFolderResponse = true;
  expect((await post(page, app, csrf, body, key)).status()).toBe(503);
  const saved = app.store.get(key)!;
  app.restart('qa-new-root');
  csrf = await session(page, app);
  const recovered = await post(page, app, csrf, body, key);
  expect(recovered.status()).toBe(201);
  expect(await recovered.json()).toMatchObject({ id: saved.share_id, slug: saved.share_slug, folderId: saved.folder_id });
  expect(app.google.folderPosts).toHaveLength(1);
  expect(app.google.allocations).toBe(1);
  app.restart();
  csrf = await session(page, app);
  const reads = app.google.folderReads.length;
  expect((await post(page, app, csrf, body, key)).status()).toBe(201);
  expect(app.google.folderReads).toHaveLength(reads);
  expect(app.google.folderPosts).toHaveLength(1);
});

test('invalid empty, oversized, ambiguous and path input has zero allocation or reservation', async ({ page, app }) => {
  const csrf = await session(page, app);
  for (const body of [
    { title: '   ', folderMode: 'auto' }, { title: 'x'.repeat(201), folderMode: 'auto' },
    { title: '../campaign', folderMode: 'auto' }, { title: 'Ambiguous', folderMode: 'auto', folderId: MANUAL },
  ]) {
    const rejected = await post(page, app, csrf, body, randomUUID());
    expect(rejected.status()).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
  }
  expect((await post(page, app, csrf, { title: 'x'.repeat(17 * 1024), folderMode: 'auto' }, randomUUID())).status()).toBe(413);
  expect(app.google.allocations).toBe(0);
  expect(app.google.folderPosts).toEqual([]);
  expect(app.db.connection.prepare('SELECT * FROM share_creation_requests').all()).toEqual([]);
  expect(app.db.listShares()).toEqual([]);
});

for (const failure of ['quota', 'mismatch'] as const) {
  test(`${failure} fails closed without publishing or offering a blind retry; explicit new request warns about recovery`, async ({ page, app }) => {
    await login(page, app);
    app.google.rejectFolder = failure;
    await page.getByLabel('Tên link', { exact: true }).fill('Rejected campaign');
    await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Bắt đầu yêu cầu mới', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Thử lại tạo link', exact: true })).toHaveCount(0);
    expect(app.db.listShares()).toEqual([]);
    expect(app.google.folderPosts).toHaveLength(1);
    const text = await page.getByRole('alert').innerText();
    expect(text).not.toMatch(/qa-configured-root|qa-allocated-|synthetic-/);
    await page.getByRole('button', { name: 'Bắt đầu yêu cầu mới', exact: true }).click();
    await expect(page.getByText('Yêu cầu cũ có thể đã tạo thư mục hoặc link. Hãy làm mới danh sách và kiểm tra Drive trước khi tạo lại.', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Tên link', { exact: true })).toBeEnabled();
    await expect(page.getByLabel('Tên link', { exact: true })).toBeFocused();
  });
}

test('v2 migration and reopen preserve legacy share/upload; legacy destination and new auto creation both work', async ({ page }, info) => {
  const app = await startApp(info.outputPath('v2.sqlite'), true);
  try {
    const share = app.db.getShare('legacy-share');
    const oldUpload = app.db.getUpload('legacy-upload');
    expect(share).toMatchObject({ title: 'Legacy v2 campaign', folder_id: MANUAL });
    expect(oldUpload).toMatchObject({ status: 'completed', sender_id: null, reserved_bytes: 0, google_offset: 8 });
    const migrations = app.db.connection.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    expect(migrations).toEqual([
      { version: 1, applied_at: '2026-11-01T00:00:00.000Z' },
      { version: 2, applied_at: '2026-11-01T00:00:00.000Z' },
      { version: 3, applied_at: expect.any(String) },
      { version: 4, applied_at: expect.any(String) },
    ]);
    await upload(page, app, 'legacy-share');
    expect(app.google.uploadPosts[0].parents).toEqual([MANUAL]);
    const csrf = await session(page, app);
    expect((await post(page, app, csrf, { title: 'Post-migration auto', folderMode: 'auto' }, randomUUID())).status()).toBe(201);
    app.restart();
    expect(app.db.getShare('legacy-share')).toEqual(share);
    expect(app.db.getUpload('legacy-upload')).toEqual(oldUpload);
    expect(app.db.connection.prepare('SELECT * FROM schema_migrations ORDER BY version').all()).toEqual(migrations);
    expect(app.db.connection.pragma('foreign_key_check')).toEqual([]);
    expect(app.db.listShares()).toHaveLength(2);
    expect(app.db.listUploads()).toHaveLength(2);
  } finally { await app.close(); }
});

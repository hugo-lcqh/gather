import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { createApp } from '../../server/app.js';
import { AuthService } from '../../server/auth.js';
import { UploaderDatabase } from '../../server/db.js';
import { DbDriveRegistry } from '../../server/drive-registry.js';
import { DriveStatusCache } from '../../server/drive-status.js';
import { GoogleAccountProvisioningService } from '../../server/google-account-provisioning.js';
import { GoogleAccountsStore } from '../../server/google-accounts-store.js';
import { GOOGLE_DRIVE_SCOPE, GoogleOAuthService } from '../../server/google-oauth.js';
import { SecretCipher } from '../../server/secret-cipher.js';
import { ShareAccountChangeService } from '../../server/share-account-change.js';
import { ShareCreationStore } from '../../server/share-creation-store.js';
import { ShareCreationService } from '../../server/share-creation.js';
import { SessionCipher } from '../../server/upload-store.js';
import { UploadService } from '../../server/uploads.js';

// Built UI + real HTTP/auth/SQLite/services/adapters. Both server Google HTTP and
// browser OAuth/media are synthetic. This is NOT live evidence of Google behavior.
// Do not retain OAuth state, cookies, upload capabilities or setup secrets in artifacts.
base.use({ trace: 'off', screenshot: 'off', video: 'off' });
// Playwright 1.64 also snapshots textarea values in error-context.md by default.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
const PASSWORD = 'qa-multi-google-password';
const INSTANCE = 'qa-multi-google';
const MIME = 'application/vnd.google-apps.folder';
type Identity = 'alpha' | 'beta';
const email = (identity: Identity) => `${identity}@example.test`;
type Metadata = { id: string; name: string; mimeType: string; parents?: string[]; appProperties: Record<string, string> };
type StoredFile = Metadata & { identity: Identity; size?: string };

class FakeGoogle {
  identity: Identity = 'alpha';
  allocations = 0;
  posts: StoredFile[] = [];
  sessions: StoredFile[] = [];
  files = new Map<string, StoredFile>();
  unexpected: string[] = [];
  loseChildResponse = false;
  rejectRefresh = new Set<Identity>();
  constructor(private readonly db: UploaderDatabase) {}
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init?.body));
      const identity = (body.get('grant_type') === 'authorization_code' ? body.get('code') : body.get('refresh_token')?.replace('refresh-', '')) as Identity;
      expect(['alpha', 'beta']).toContain(identity);
      if (body.get('grant_type') !== 'authorization_code' && this.rejectRefresh.has(identity)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: `access-${identity}`, refresh_token: `refresh-${identity}`, expires_in: 3600, token_type: 'Bearer', scope: GOOGLE_DRIVE_SCOPE });
    }
    if (url.href === 'https://oauth2.googleapis.com/revoke') return new Response(null, { status: 200 });
    if (url.origin !== 'https://www.googleapis.com') return this.unexpectedRequest(url);
    const identity = new Headers(init?.headers).get('Authorization')?.replace('Bearer access-', '') as Identity;
    expect(['alpha', 'beta']).toContain(identity);
    const access = { trashed: false, owners: [{ permissionId: `owner-${identity}` }], capabilities: { canAddChildren: true } };
    if (url.pathname === '/drive/v3/about') return Response.json({ user: { permissionId: `owner-${identity}`, emailAddress: email(identity), displayName: identity }, storageQuota: identity === 'alpha' ? { limit: '10737418240', usage: '1024' } : { usage: '9007199254740993' } });
    if (url.pathname === '/drive/v3/files/generateIds') return Response.json({ ids: [`qa-${identity}-${++this.allocations}`] });
    if (url.pathname.startsWith('/drive/v3/files/')) {
      const file = this.files.get(url.pathname.slice('/drive/v3/files/'.length));
      return file?.identity === identity ? Response.json({ ...file, ...access }) : Response.json({}, { status: 404 });
    }
    if (url.pathname === '/drive/v3/files' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Metadata;
      expect(this.db.connection.inTransaction).toBe(false);
      expect(body.mimeType).toBe(MIME);
      if (!body.parents) {
        // D2: the root ID is durable before the upstream POST, without leases.
        expect(this.db.connection.prepare('SELECT root_folder_id FROM google_accounts WHERE permission_id = ?').get(`owner-${identity}`)).toEqual({ root_folder_id: body.id });
        expect(body.name).toBe('Gather Uploads');
      } else {
        expect(body.parents).toHaveLength(1);
        expect(this.files.get(body.parents[0])?.identity).toBe(identity);
      }
      const file = { ...body, identity };
      this.posts.push(file); this.files.set(file.id, file);
      if (body.parents && this.loseChildResponse) {
        this.loseChildResponse = false;
        throw new TypeError('Synthetic lost child response');
      }
      return Response.json({ id: body.id });
    }
    if (url.pathname === '/upload/drive/v3/files' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Metadata;
      expect(this.files.get(body.parents![0])?.identity).toBe(identity);
      const file = { ...body, identity, size: new Headers(init.headers).get('X-Upload-Content-Length')! };
      this.sessions.push(file); this.files.set(file.id, file);
      return new Response(null, { headers: { Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${file.id}` } });
    }
    return this.unexpectedRequest(url);
  };
  private unexpectedRequest(url: URL): never {
    this.unexpected.push(`${url.origin}${url.pathname}`);
    throw new Error('Unexpected Google mock endpoint; no network fallback');
  }
}
interface Harness { origin: string; db: UploaderDatabase; store: GoogleAccountsStore; google: FakeGoogle; }
const test = base.extend<{ app: Harness }>({
  app: async ({ browserName }, use, info) => {
    info.annotations.push({ type: 'boundary', description: `${browserName}: synthetic Google HTTP/OAuth/media only; no live Google evidence` });
    // Keep OAuth state and encrypted credentials out of retained test artifacts.
    const db = new UploaderDatabase(':memory:');
    const key = new Map([[1, Buffer.alloc(32, 47)]]);
    // No env account or OAuth client: the browser must perform initial setup.
    const store = new GoogleAccountsStore(db, new SecretCipher(key, 1));
    const google = new FakeGoogle(db);
    const server = createServer();
    await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = new AuthService({ shares: db, adminPassword: PASSWORD, sessionPepper: 'qa-multi-google-pepper-at-least-32-bytes' });
    const registry = new DbDriveRegistry(store, undefined, { appOrigin: origin, fetch: google.fetch });
    const oauth = new GoogleOAuthService(store, new GoogleAccountProvisioningService(store, { instanceId: INSTANCE, fetch: google.fetch }), { appOrigin: origin, fetch: google.fetch });
    const uploads = new UploadService({ db, driveRegistry: registry, cipher: new SessionCipher(key, 1), instanceId: INSTANCE });
    const status = new DriveStatusCache({ registry, shares: db, accounts: () => store.listAccounts().map(account => {
      const row = store.getAccount(account.id)!;
      return { id: row.id, rootFolderId: row.root_folder_id, revision: row.updated_at, usable: row.status === 'active' };
    }) });
    server.on('request', createApp({ appOrigin: origin, auth, uploads, driveRegistry: registry, driveStatus: status,
      shareCreation: new ShareCreationService({ store: new ShareCreationStore(db), registry, instanceId: INSTANCE }),
      shareAccountChange: new ShareAccountChangeService({ db, registry, instanceId: INSTANCE }),
      googleAccounts: { store, oauth, registry, driveStatus: status, fetch: google.fetch }, staticDir: resolve('dist/web'), isReady: () => status.isReady() }));
    try { await use({ origin, db, store, google }); }
    finally {
      await status.close();
      await new Promise<void>((yes, no) => { server.close(error => error ? no(error) : yes()); server.closeAllConnections(); });
      db.close();
      expect(google.unexpected).toEqual([]);
    }
  },
});
async function mockBrowserGoogle(page: Page, app: Harness) {
  // Intercept the complete Google browser surface: even an unexpected request is
  // aborted, never passed through to Google. OAuth's synthetic redirect exercises
  // our callback, not Google's consent UI or real cross-site cookie behavior.
  await page.context().route(/^https:\/\/(?:[^/]+\.)?(?:googleapis\.com|google\.com|googleusercontent\.com|gstatic\.com)\//u, async route => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://accounts.google.com' && url.pathname === '/o/oauth2/v2/auth') {
      expect(url.searchParams.get('scope')).toBe(GOOGLE_DRIVE_SCOPE);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      const callback = new URL('/api/admin/google/callback', app.origin);
      callback.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: app.google.identity }).toString();
      await route.fulfill({ status: 302, headers: { Location: callback.href }, body: '' });
    } else if (url.origin === 'https://www.googleapis.com' && url.pathname === '/upload/drive/v3/files' && route.request().method() === 'PUT') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    } else {
      app.google.unexpected.push(`browser ${url.origin}${url.pathname}`);
      await route.abort();
    }
  });
}
const panel = (page: Page) => page.getByRole('region', { name: 'Tài khoản Google', exact: true });
const card = (page: Page, identity: Identity) => panel(page).getByRole('article', { name: email(identity), exact: true });
const accountPicker = (page: Page) => page.getByRole('group', { name: 'Lưu vào tài khoản', exact: true });
const accountRadio = (page: Page, identity: Identity) => accountPicker(page).getByRole('radio', { name: email(identity), exact: true });
async function tab(page: Page, name: 'Link chia sẻ' | 'Hoạt động' | 'Tài khoản Google') {
  const nav = page.getByRole('navigation', { name: 'Quản trị', exact: true });
  await nav.getByRole('link', { name, exact: true }).click();
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(nav.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
}
async function login(page: Page, app: Harness) {
  await mockBrowserGoogle(page, app);
  await page.goto(`${app.origin}/admin`);
  await page.getByLabel('Mật khẩu Admin').fill(PASSWORD);
  await page.getByRole('button', { name: 'Đăng nhập Admin', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tạo link mới', exact: true })).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
}
const clientJson = (app: Harness) => JSON.stringify({ web: {
  client_id: 'qa-web-client', client_secret: 'qa-synthetic-client-secret',
  redirect_uris: [`${app.origin}/api/admin/google/callback`],
} });
async function setup(page: Page, app: Harness) {
  await login(page, app);
  await expect(page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true })).toBeDisabled();
  await tab(page, 'Tài khoản Google');
  await expect(page.getByRole('list', { name: 'Quy trình thiết lập Google Drive' }).getByRole('listitem')).toHaveCount(3);
  await expect(page.getByRole('heading', { name: 'Lưu ứng dụng Web', exact: true })).toBeVisible();
  await expect(page.getByLabel('URI chuyển hướng')).toHaveValue(`${app.origin}/api/admin/google/callback`);
  await expect(page.getByRole('button', { name: 'Kết nối tài khoản Google', exact: true })).toBeDisabled();
  expect((await page.request.get(`${app.origin}/health/ready`)).status()).toBe(200);
  await expect(page.getByRole('radio', { name: 'Tệp JSON', exact: true })).toBeChecked();
  const input = page.getByLabel('Chọn tệp JSON của ứng dụng Web', { exact: true });
  await expect(input).toHaveAttribute('accept', '.json,application/json');
  await input.focus();
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  await (await chooser).setFiles({ name: 'synthetic-web.json', mimeType: 'application/json', buffer: Buffer.from(clientJson(app)) });
  await expect(page.getByLabel('Nội dung JSON của ứng dụng Web')).toHaveValue(/\S/u);
  await expect(input).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Kết nối tài khoản Google', exact: true })).toBeDisabled();
  await page.getByLabel('Mật khẩu quản trị hiện tại').fill(PASSWORD);
  await page.getByRole('button', { name: 'Lưu cấu hình', exact: true }).click();
  await expect(page.getByText('Đã lưu cấu hình ứng dụng OAuth.', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Nội dung JSON của ứng dụng Web')).toHaveCount(0);
  await expect(page.getByLabel('Mật khẩu quản trị hiện tại')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Tài khoản Google', exact: true })).toBeFocused();
}
async function connect(page: Page, app: Harness, identity: Identity, reconnect = false) {
  app.google.identity = identity;
  await page.getByRole('button', { name: reconnect ? `Kết nối lại ${email(identity)}` : 'Kết nối tài khoản Google', exact: true }).click();
  await expect(card(page, identity)).toContainText('Hoạt động');
  await expect(page).toHaveURL(`${app.origin}/admin/google`);
  await expect(page.getByRole('status').filter({ hasText: 'Đã kết nối tài khoản Google. Đăng nhập nếu cần để xem tài khoản.' })).toBeVisible();
}
async function twoAccounts(page: Page, app: Harness) {
  await setup(page, app);
  await connect(page, app, 'alpha');
  await expect(card(page, 'alpha')).toContainText('★ Mặc định');
  await connect(page, app, 'beta');
  await expect(panel(page).getByRole('article')).toHaveCount(2);
  await expect(panel(page).getByRole('button', { name: /Còn 8 chỗ/u })).toBeVisible();
  await expect(card(page, 'alpha')).toContainText('Còn');
  await expect(card(page, 'beta')).toContainText('Không có hạn mức dung lượng công bố');
  await expect(card(page, 'beta')).not.toContainText('Dung lượng: chưa biết');
}
async function create(page: Page, title: string) {
  await page.getByLabel('Tên link', { exact: true }).fill(title);
  await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
}
async function upload(page: Page, app: Harness, slug: string, name: string) {
  await page.goto(`${app.origin}/s/${slug}`);
  await expect(page.getByRole('combobox', { name: 'Tài khoản Google lưu file' })).toHaveCount(0);
  await page.getByLabel('Tên người gửi').fill('Synthetic sender');
  await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles({ name, mimeType: 'image/jpeg', buffer: Buffer.alloc(128, 1) });
  await expect(page.locator('.file-row').filter({ hasText: name })).toContainText('Đã lưu vào Drive');
}

test('zero-config setup, two accounts, default/create/switch and upload provenance through keyboard UI', async ({ page, app }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 360, height: 900 });
  await twoAccounts(page, app);
  for (const width of [360, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  const beta = app.store.listAccounts().find(row => row.email === email('beta'))!;
  const alpha = app.store.listAccounts().find(row => row.email === email('alpha'))!;
  const defaultButton = page.getByRole('button', { name: `Đặt mặc định ${email('beta')}`, exact: true });
  await defaultButton.focus(); await page.keyboard.press('Enter');
  await expect(card(page, 'beta')).toContainText('★ Mặc định');
  await expect(card(page, 'alpha')).not.toContainText('★ Mặc định');
  await tab(page, 'Link chia sẻ');
  await expect(panel(page)).toHaveCount(0);
  await expect(accountRadio(page, 'beta')).toBeChecked();
  await accountRadio(page, 'beta').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(accountRadio(page, 'alpha')).toBeChecked();
  await page.keyboard.press('ArrowRight');
  await expect(accountRadio(page, 'beta')).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công' })).toHaveCount(0);
  await create(page, 'Multi account campaign');
  let share = app.db.listShares()[0];
  expect(share.account_id).toBe(beta.id);
  const oldFolder = share.folder_id;
  await upload(page, app, share.slug, 'before-switch.jpg');
  const oldUpload = app.db.listUploads(share.id)[0];
  expect(oldUpload).toMatchObject({ account_id: beta.id, folder_id: oldFolder, status: 'completed' });
  await page.goto(`${app.origin}/admin`);
  const transferButton = page.getByRole('button', { name: 'Chuyển tài khoản cho link Multi account campaign', exact: true });
  await transferButton.focus(); await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('group', { name: 'File mới sẽ vào', exact: true }).getByRole('radio', { name: email('alpha'), exact: true })).toBeFocused();
  await expect(dialog.locator('.admin-dialog-description')).toContainText('Đang lưu vào');
  await expect(dialog.locator('.admin-dialog-description .google-account-identity')).toContainText(email('beta'));
  await expect(dialog).toContainText(`File mới sẽ vào thư mục được tạo trong Gather Uploads của ${email('alpha')}.`);
  await expect(dialog).toContainText('File cũ vẫn ở tài khoản cũ, không bị di chuyển hoặc xóa.');
  await dialog.getByRole('button', { name: 'Chuyển tài khoản', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('radio', { name: email('alpha'), exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Chuyển tài khoản', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0); await expect(transferButton).toBeFocused();
  await page.keyboard.press('Enter');
  const sent = page.waitForRequest(req => req.url().endsWith(`/api/admin/shares/${share.id}/account`));
  await dialog.getByRole('button', { name: 'Chuyển tài khoản', exact: true }).focus();
  await page.keyboard.press('Enter');
  expect((await sent).postDataJSON()).toEqual({ accountId: alpha.id, expectedAccountId: beta.id });
  await expect(dialog).toHaveCount(0);
  share = app.db.listShares()[0];
  expect(share.account_id).toBe(alpha.id); expect(share.folder_id).not.toBe(oldFolder);
  // D3: completed upload provenance survives local soft-delete after its link moves.
  await tab(page, 'Tài khoản Google');
  const deleteButton = page.getByRole('button', { name: `Xóa ${email('beta')}`, exact: true });
  await deleteButton.click();
  await expect(dialog.getByRole('heading')).toBeFocused();
  await expect(dialog).toContainText('Nếu cùng tài khoản Google này đang dùng trong biến môi trường, quyền đó cũng có thể bị thu hồi.');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(deleteButton).toBeFocused();
  expect(app.db.connection.prepare('SELECT token_ciphertext IS NOT NULL AS retained FROM google_accounts WHERE id = ?').get(beta.id)).toEqual({ retained: 1 });
  await page.keyboard.press('Enter');
  let releaseDelete!: () => void;
  const deletionGate = new Promise<void>(resolve => { releaseDelete = resolve; });
  let deleteRequests = 0;
  await page.route(`**/api/admin/google/accounts/${beta.id}`, async route => {
    if (route.request().method() !== 'DELETE') { await route.continue(); return; }
    deleteRequests++;
    await deletionGate;
    await route.continue();
  });
  try {
    await dialog.getByRole('button', { name: 'Xóa tài khoản', exact: true }).click();
    await expect(dialog).toHaveAttribute('aria-busy', 'true');
    await expect(dialog.getByRole('button', { name: 'Xóa tài khoản', exact: true })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Hủy', exact: true })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    expect(deleteRequests).toBe(1);
  } finally { releaseDelete(); }
  await expect(dialog).toHaveCount(0);
  await expect(card(page, 'beta')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Tài khoản Google', exact: true })).toBeFocused();
  expect(app.db.connection.prepare('SELECT status, token_ciphertext, key_version FROM google_accounts WHERE id = ?').get(beta.id))
    .toEqual({ status: 'deleted', token_ciphertext: null, key_version: null });
  await upload(page, app, share.slug, 'after-switch.jpg');
  expect(app.google.sessions.map(row => row.identity)).toEqual(['beta', 'alpha']);
  expect(app.db.listUploads(share.id).find(row => row.id === oldUpload.id)).toMatchObject({ account_id: beta.id, folder_id: oldFolder });
  expect(app.google.files.has(oldFolder)).toBe(true);
  expect(errors).toEqual([]);
});

test('lost-response retry pins account/key; disabled, delete 409 and reauth have no account fallback', async ({ page, app }) => {
  await twoAccounts(page, app);
  const alpha = app.store.listAccounts().find(row => row.email === email('alpha'))!;
  const attempts: { key: string; body: unknown }[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/admin/shares')) attempts.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() });
  });
  app.google.loseChildResponse = true;
  await tab(page, 'Link chia sẻ');
  await page.getByLabel('Tên link', { exact: true }).fill('Retry campaign');
  await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Thử lại tạo link', exact: true })).toBeVisible();
  await expect(accountRadio(page, 'alpha')).toBeDisabled();
  await expect(accountRadio(page, 'beta')).toBeDisabled();
  await tab(page, 'Tài khoản Google');
  await page.getByRole('button', { name: `Đặt mặc định ${email('beta')}`, exact: true }).click();
  await expect(card(page, 'beta')).toContainText('★ Mặc định');
  await tab(page, 'Link chia sẻ');
  await expect(accountRadio(page, 'alpha')).toBeChecked();
  await expect(page.getByLabel('Tên link', { exact: true })).toHaveValue('Retry campaign');
  await page.getByRole('button', { name: 'Thử lại tạo link', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Retry campaign', exact: true })).toBeVisible();
  expect(attempts).toHaveLength(2); expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0].body).toMatchObject({ accountId: alpha.id });
  expect(app.google.posts.filter(row => row.name === 'Retry campaign')).toHaveLength(1);
  const share = app.db.listShares()[0];
  await tab(page, 'Tài khoản Google');
  await page.getByRole('button', { name: `Xóa ${email('alpha')}`, exact: true }).click();
  const dialog = page.getByRole('dialog');
  const deletion = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().endsWith(`/accounts/${alpha.id}`));
  await dialog.getByRole('button', { name: 'Xóa tài khoản', exact: true }).click();
  expect((await deletion).status()).toBe(409);
  await expect(dialog).toHaveAccessibleName(`Chưa thể xóa ${email('alpha')}`);
  await expect(dialog.getByRole('alert')).toContainText('Tài khoản còn link hoặc lượt tải lên chưa hoàn tất');
  await dialog.getByRole('button', { name: 'Tắt tài khoản', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card(page, 'alpha')).toContainText('Đã tắt');
  await expect(page.getByRole('button', { name: `Đặt mặc định ${email('alpha')}`, exact: true })).toBeDisabled();
  const sessionsBefore = app.google.sessions.length;
  await page.goto(`${app.origin}/s/${share.slug}`);
  await page.getByLabel('Tên người gửi').fill('Disabled sender');
  await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles({ name: 'disabled.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(128, 1) });
  await expect(page.locator('.file-row')).toContainText('Chưa tải lên được');
  expect(app.google.sessions).toHaveLength(sessionsBefore);
  await page.goto(`${app.origin}/admin`);
  await tab(page, 'Tài khoản Google');
  await page.getByRole('button', { name: `Bật ${email('alpha')}`, exact: true }).click();
  await expect(card(page, 'alpha')).toContainText('Hoạt động');
  // Force the next real adapter refresh to see a synthetic invalid_grant.
  app.google.rejectRefresh.add('alpha');
  await page.getByRole('button', { name: `Kiểm tra ${email('alpha')}`, exact: true }).click();
  await expect(panel(page).getByRole('alert')).toContainText('Không thể truy cập Drive');
  await page.getByRole('button', { name: 'Làm mới tài khoản', exact: true }).click();
  await expect(card(page, 'alpha')).toContainText('Cần cấp quyền lại');
  await expect(page.getByRole('button', { name: `Đặt mặc định ${email('alpha')}`, exact: true })).toBeDisabled();
  app.google.rejectRefresh.delete('alpha');
  await connect(page, app, 'alpha', true);
  expect(app.store.listAccounts()).toHaveLength(2);
  expect(app.store.getAccount(alpha.id)?.root_folder_id).toBe(alpha.rootFolderId);
  expect(app.google.posts.filter(row => !row.parents)).toHaveLength(2);
});

test('callback replaces history once, cleans sensitive query and survives auth without replay', async ({ page, app }) => {
  await mockBrowserGoogle(page, app);
  const resources: string[] = [];
  page.on('request', request => {
    if (/\/api\/admin\/(google|shares|analytics|uploads|uploaders|drive-status)(?:\/|\?|$)/u.test(request.url())) resources.push(new URL(request.url()).pathname);
  });
  // Seed only harmless history metadata; do not retain the callback or OAuth state in artifacts.
  await page.addInitScript(() => {
    if (!location.search.includes('google=')) return;
    history.replaceState({ qa: 'keep' }, '', location.href);
    const historyLength = history.length;
    Object.defineProperty(window, '__qaHistoryLength', { value: historyLength });
  });
  await page.goto(`${app.origin}/admin?keep=1&google=error&code=OAUTH_DENIED&state=synthetic&error=untrusted&error_description=untrusted#setup`);
  const denied = page.getByRole('alert').filter({ hasText: 'Bạn đã hủy cấp quyền Google. Có thể kết nối lại khi sẵn sàng.' });
  await expect(denied).toBeVisible();
  await expect(page).toHaveURL(`${app.origin}/admin/google?keep=1#setup`);
  expect(await page.evaluate(() => ({ state: history.state, noPush: history.length === Reflect.get(window, '__qaHistoryLength') }))).toEqual({ state: { qa: 'keep' }, noPush: true });
  await expect(page.getByText('untrusted', { exact: false })).toHaveCount(0);
  expect(resources).toEqual([]);
  await page.getByLabel('Mật khẩu Admin').fill(PASSWORD);
  await page.getByRole('button', { name: 'Đăng nhập Admin', exact: true }).click();
  await expect(panel(page)).toBeVisible();
  await expect(denied).toBeVisible();
  await tab(page, 'Link chia sẻ');
  await expect(page).toHaveURL(`${app.origin}/admin`);
  await expect(panel(page)).toHaveCount(0);
  await expect(denied).toBeVisible();
  await page.getByRole('button', { name: 'Đóng thông báo Google', exact: true }).click();
  await expect(page).toHaveURL(`${app.origin}/admin`);
  await page.goBack(); await expect(page).toHaveURL(`${app.origin}/admin/google?keep=1#setup`);
  await expect(panel(page)).toBeVisible();
  await page.goForward(); await expect(page).toHaveURL(`${app.origin}/admin`);
  await page.reload();
  await expect(denied).toHaveCount(0);
  for (const query of ['google=error&code=__proto__', 'google=error&code=OAUTH_DENIED&code=DRIVE_UNAVAILABLE']) {
    await page.goto(`${app.origin}/admin?${query}`);
    await expect(page.getByRole('alert').filter({ hasText: 'Không thể hoàn tất kết nối Google. Hãy bắt đầu kết nối lại.' })).toBeVisible();
    await expect(page).toHaveURL(`${app.origin}/admin/google`);
  }
  await page.goto(`${app.origin}/admin?google=connected&google=error&code=OAUTH_DENIED`);
  await expect(page.getByRole('heading', { name: 'Tạo link mới', exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${app.origin}/admin`);
  await expect(page.getByRole('button', { name: 'Đóng thông báo Google', exact: true })).toHaveCount(0);
  const share = app.db.createShare({ title: 'Sender boundary', folder_id: 'synthetic-folder', max_file_bytes: 1024 });
  resources.length = 0;
  await page.goto(`${app.origin}/s/${share.slug}?google=connected&state=synthetic`);
  await expect(page.getByLabel('Tên người gửi')).toBeVisible();
  await expect(page).toHaveURL(`${app.origin}/s/${share.slug}?google=connected&state=synthetic`);
  expect(resources).toEqual([]);
});

test('stale transfer CAS never recomputes its source or silently retries', async ({ page, app }) => {
  await twoAccounts(page, app);
  const alpha = app.store.listAccounts().find(row => row.email === email('alpha'))!;
  const beta = app.store.listAccounts().find(row => row.email === email('beta'))!;
  await tab(page, 'Link chia sẻ');
  await create(page, 'Concurrent transfer');
  const share = app.db.listShares()[0];
  const trigger = page.getByRole('button', { name: 'Chuyển tài khoản cho link Concurrent transfer', exact: true });
  await trigger.click();
  // Another administrator wins a real HTTP CAS while this dialog keeps its snapshot.
  const csrfToken = await page.evaluate(async () => (await (await fetch('/api/auth/session')).json()).csrfToken as string);
  const winner = await page.request.post(`${app.origin}/api/admin/shares/${share.id}/account`, {
    headers: { Origin: app.origin, 'X-CSRF-Token': csrfToken }, data: { accountId: beta.id, expectedAccountId: alpha.id },
  });
  expect(winner.status()).toBe(200);
  const posts = app.google.posts.length;
  let attempts = 0;
  page.on('request', request => { if (request.url().endsWith(`/shares/${share.id}/account`)) attempts++; });
  const dialog = page.getByRole('dialog');
  const stale = page.waitForResponse(response => response.url().endsWith(`/shares/${share.id}/account`));
  await dialog.getByRole('button', { name: 'Chuyển tài khoản', exact: true }).click();
  const response = await stale;
  expect(response.status()).toBe(409);
  expect(response.request().postDataJSON()).toEqual({ accountId: beta.id, expectedAccountId: alpha.id });
  await expect(dialog.getByRole('alert')).toContainText('Tài khoản của link đã thay đổi');
  await expect(dialog.getByRole('button', { name: 'Thử lại chuyển tài khoản', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('radio', { name: email('beta'), exact: true })).toBeDisabled();
  expect(attempts).toBe(1);
  expect(app.google.posts).toHaveLength(posts);
  expect(app.db.listShares()[0].account_id).toBe(beta.id);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.getByRole('button', { name: 'Làm mới danh sách', exact: true }).click();
  await expect(page.locator('.share-account-destination')).toContainText(email('beta'));
});

test('file validation, mode/tab clearing and replacement cancel never replay setup secrets', async ({ page, app }) => {
  await login(page, app);
  await tab(page, 'Tài khoản Google');
  const input = page.getByLabel('Chọn tệp JSON của ứng dụng Web', { exact: true });
  const json = page.getByRole('textbox', { name: 'Nội dung JSON của ứng dụng Web', exact: true });
  let puts = 0;
  page.on('request', request => { if (request.method() === 'PUT' && request.url().endsWith('/api/admin/google/client')) puts++; });
  for (const invalid of [
    { name: 'empty.json', buffer: Buffer.alloc(0), message: 'Chọn tệp .json không rỗng' },
    { name: 'wrong.txt', buffer: Buffer.from('{}'), message: 'Chọn tệp .json không rỗng' },
    { name: 'large.json', buffer: Buffer.alloc(16 * 1024 + 1, 32), message: 'Tệp JSON vượt giới hạn 16 KiB.' },
  ]) {
    await input.setInputFiles({ name: invalid.name, mimeType: 'application/json', buffer: invalid.buffer });
    await expect(panel(page).getByRole('alert')).toContainText(invalid.message);
    await expect(json).toBeEmpty();
  }
  await json.fill('é'.repeat(8193));
  await page.getByLabel('Mật khẩu quản trị hiện tại').fill(PASSWORD);
  await page.getByRole('button', { name: 'Lưu cấu hình', exact: true }).click();
  await expect(panel(page).getByRole('alert')).toContainText('Nội dung JSON vượt giới hạn 16 KiB.');
  expect(puts).toBe(0);
  await page.getByRole('radio', { name: 'Mã & bí mật', exact: true }).focus();
  await page.keyboard.press('Space');
  await expect(page.getByLabel('Mật khẩu quản trị hiện tại')).toBeEmpty();
  await page.getByLabel('Mã ứng dụng (Client ID)').fill('synthetic-discard');
  await page.getByLabel('Bí mật ứng dụng (Client Secret)').fill('synthetic-discard');
  await tab(page, 'Link chia sẻ');
  await tab(page, 'Tài khoản Google');
  await expect(page.getByRole('radio', { name: 'Tệp JSON', exact: true })).toBeChecked();
  await expect(json).toBeEmpty();
  await expect(page.getByLabel('Mật khẩu quản trị hiện tại')).toBeEmpty();
  await input.setInputFiles({ name: 'valid.json', mimeType: 'application/json', buffer: Buffer.from(clientJson(app)) });
  await expect(json).toHaveValue(/\S/u);
  await page.getByLabel('Mật khẩu quản trị hiện tại').fill(PASSWORD);
  await page.getByRole('button', { name: 'Lưu cấu hình', exact: true }).click();
  await expect(page.getByText('Đã lưu cấu hình ứng dụng OAuth.', { exact: false })).toBeVisible();
  await connect(page, app, 'alpha');
  await page.getByRole('button', { name: 'Thay cấu hình ứng dụng', exact: true }).click();
  await json.fill(clientJson(app));
  await page.getByLabel('Mật khẩu quản trị hiện tại').fill(PASSWORD);
  await page.getByRole('button', { name: 'Lưu cấu hình', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Thay mã ứng dụng?', exact: true });
  await expect(dialog).toContainText('1 tài khoản đã lưu sẽ cần kết nối lại');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(json).toBeEmpty();
  await expect(page.getByLabel('Mật khẩu quản trị hiện tại')).toBeEmpty();
  expect(puts).toBe(1);
  await page.getByRole('button', { name: 'Hủy thay đổi', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Thay cấu hình ứng dụng', exact: true })).toBeFocused();
  const credentialLeaks = await page.evaluate(() => {
    const values = [location.href, ...Object.values(localStorage), ...Object.values(sessionStorage)];
    return values.some(value => /qa-synthetic-client-secret|synthetic-discard|qa-multi-google-password/u.test(String(value)));
  });
  expect(credentialLeaks).toBe(false);
});

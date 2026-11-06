import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createApp } from '../../server/app.js';
import { AuthService, hashPin } from '../../server/auth.js';
import { UploaderDatabase } from '../../server/db.js';
import type { ShareRecord, UploadRecord } from '../../server/db.js';
import { DriveStatusCache } from '../../server/drive-status.js';
import { DashboardStore } from '../../server/dashboard-store.js';
import { GoogleDriveError } from '../../server/google.js';
import { EnvDriveRegistry } from '../../server/drive-registry.js';
import { GoogleAccountsStore } from '../../server/google-accounts-store.js';
import { GoogleOAuthService } from '../../server/google-oauth.js';
import { SecretCipher } from '../../server/secret-cipher.js';
import type { UploadMetadata } from '../../server/google.js';
import type { GoogleAccountDto } from '../../shared/contracts.js';
import { SessionCipher } from '../../server/upload-store.js';
import { UploadService } from '../../server/uploads.js';
import { UploadTelemetryStore } from '../../server/upload-telemetry.js';

// Real built React UI, HTTP middleware, auth, SQLite, scheduler and telemetry.
// Only Google is mocked. No live credentials, external media or performance benchmark.
// Auth, upload capabilities and setup credentials must never enter retained artifacts.
base.use({ trace: 'off', screenshot: 'off', video: 'off' });
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';
base.beforeEach(async ({ context }) => {
  // Individual media mocks override this catch-all; anything else fails closed.
  await context.route(/^https:\/\/(?:[^/]+\.)?(?:googleapis\.com|google\.com|googleusercontent\.com|gstatic\.com)\//u, route => route.abort());
});
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((yes) => { release = yes; });
  return { promise, release };
}
interface Harness {
  origin: string;
  db: UploaderDatabase;
  auth: AuthService;
  password: string;
  metadata: Map<string, UploadMetadata>;
  verification: ReturnType<typeof deferred>;
  verifying: Set<string>;
  holdVerification: boolean;
  advance: (ms: number) => void;
  share: (title?: string, folder?: string) => ShareRecord;
}
const test = base.extend<{ app: Harness }>({
  app: async ({ browserName }, use) => {
    test.info().annotations.push({ type: 'browser', description: browserName });
    let offset = 0;
    const clock = () => Date.now() + offset;
    const db = new UploaderDatabase(':memory:', () => new Date(clock()));
    const metadata = new Map<string, UploadMetadata>();
    const verification = deferred();
    const verifying = new Set<string>();
    const password = 'v2-acceptance-password-only';
    const auth = new AuthService({ shares: db, adminPassword: password, sessionPepper: 'v2-qa-session-pepper-at-least-32-bytes', clock });
    const drive = {
      checkFolderAccess: async (folderId: string) => {
        if (folderId === 'forbidden-folder') throw new GoogleDriveError('INVALID_FOLDER');
        return { folderId, ownerPermissionId: 'qa-owner', storageQuota: {} };
      },
      getAboutUser: async () => ({ user: { permissionId: 'qa-owner', emailAddress: 'env@example.test', displayName: 'Environment' }, storageQuota: { limit: null, usage: null } }),
      createFolder: async () => { throw new Error('Folder creation outside v2 regression'); },
      createAppRootFolder: async () => { throw new Error('Root creation outside v2 regression'); },
      generateFileId: async () => `qa-${randomUUID()}`,
      createResumableUploadSession: async (meta: UploadMetadata) => {
        metadata.set(meta.uploadId, meta);
        return { fileId: meta.fileId, uploadUrl: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${meta.uploadId}&uploadType=resumable` };
      },
      verifyFile: async (meta: UploadMetadata) => {
        verifying.add(meta.uploadId);
        if (app.holdVerification) await verification.promise;
        return { id: meta.fileId, name: meta.name, mimeType: meta.mimeType, size: String(meta.sizeBytes), parents: [meta.folderId], owners: [{ permissionId: 'qa-owner' }], trashed: false, appProperties: { uploaderUploadId: meta.uploadId, uploaderInstanceId: 'v2-qa' } };
      },
    };
    const uploads = new UploadService({ db, drive, cipher: new SessionCipher(new Map([[1, Buffer.alloc(32, 19)]]), 1), instanceId: 'v2-qa', clock: () => new Date(clock()) });
    const driveStatus = new DriveStatusCache({ drive, defaultFolderId: 'default-folder', shares: db, clock });
    const server = createServer();
    await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const app: Harness = { origin, db, auth, password, metadata, verification, verifying, holdVerification: false,
      advance: (ms) => { offset += ms; },
      share: (title = 'QA synthetic share', folder = 'qa-folder') => db.createShare({ title, folder_id: folder, max_file_bytes: 10 * 1024 ** 2 }),
    };
    const telemetry = new UploadTelemetryStore({ clock });
    const dashboard = new DashboardStore(db, { clock: () => new Date(clock()), telemetry });
    const registry = new EnvDriveRegistry(drive);
    const accounts = new GoogleAccountsStore(db, new SecretCipher(new Map([[1, Buffer.alloc(32, 19)]]), 1), {
      envAccountConfigured: true, envWebClient: { clientId: 'synthetic-env-client', clientSecret: 'synthetic-env-secret' },
    });
    const noGoogle: typeof fetch = async () => { throw new Error('External Google request outside v2 regression'); };
    const oauth = new GoogleOAuthService(accounts, { connect: async () => { throw new Error('OAuth outside v2 regression'); } }, { appOrigin: origin, fetch: noGoogle });
    server.on('request', createApp({ appOrigin: origin, auth, uploads, telemetry, dashboard, driveStatus, driveRegistry: registry,
      googleAccounts: { store: accounts, oauth, registry, fetch: noGoogle, envAccount: () => ({
        id: 'env', email: 'env@example.test', displayName: 'Environment', status: 'active', isDefault: true,
        rootFolderId: 'default-folder', shareCount: db.listShares().length, quota: null,
      }) }, staticDir: resolve('dist/web'), isReady: () => true }));
    try { await use(app); }
    finally {
      verification.release();
      await driveStatus.close();
      await new Promise<void>((yes, no) => { server.close((error) => error ? no(error) : yes()); server.closeAllConnections(); });
      db.close();
    }
  },
});
test('design: segmented themes, responsive screens, SPA history and activity-only polling', async ({ page, app }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const share = app.share('Hậu trường buổi chụp');
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(`${app.origin}/s/${share.slug}`);
  await expect(page.getByRole('group', { name: 'Giao diện', exact: true })).toBeVisible();
  await expect(page.locator('.tile')).toHaveCount(4);
  await expect(page.locator('.brand-mark')).toHaveCSS('width', '13px');
  await expect(page.locator('.upload-panel h2')).toHaveCSS('font-size', '40px');
  for (const width of [768, 600, 400, 360]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.app')).toHaveCSS('background-color', 'rgb(17, 20, 18)');
  await page.getByRole('button', { name: 'Sáng', exact: true }).click();
  await expect(page.locator('.app')).toHaveCSS('background-color', 'rgb(239, 238, 232)');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sáng', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Tự động', exact: true }).click();
  await expect(page.locator('.app')).toHaveCSS('background-color', 'rgb(17, 20, 18)');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('.app')).toHaveCSS('background-color', 'rgb(239, 238, 232)');
  await page.setViewportSize({ width: 1280, height: 1000 });
  await enter(page, app, share, 'Minh Anh');
  await expect(page.locator('.destination-chip')).toHaveText(share.title);
  await expect(page.locator('.batch-percent')).toHaveCSS('font-size', '96px');
  await expect(page.locator('.batch-summary')).toHaveCSS('background-color', 'rgb(17, 20, 18)');
  await page.goto(`${app.origin}/admin`);
  await page.getByLabel('Mật khẩu Admin').fill(app.password);
  await page.getByRole('button', { name: 'Đăng nhập Admin', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tạo link mới' })).toBeVisible();
  await expect(page.locator('.site-header').getByRole('button', { name: 'Đăng xuất' })).toBeVisible();
  for (const width of [768, 600, 400, 360]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.getByRole('link', { name: 'Hoạt động', exact: true }).click();
  await expect(page).toHaveURL(`${app.origin}/admin/activity`);
  await expect(stat(page, 'Tổng file')).toHaveText('0');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Tổng quan upload' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Tạo link mới' })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Tổng quan upload' })).toBeVisible();
  await page.clock.install();
  await page.getByRole('link', { name: 'Link chia sẻ', exact: true }).click();
  let polls = 0;
  page.on('request', (request) => { if (/\/api\/admin\/(analytics|uploaders|uploads|drive-status)/u.test(request.url())) polls++; });
  await page.clock.runFor(30_000);
  expect(polls).toBe(0);
  let googleReads = 0;
  page.on('request', request => { if (/\/api\/admin\/google\/(client|accounts)(?:\?|$)/u.test(request.url())) googleReads++; });
  const googleTab = page.getByRole('link', { name: 'Tài khoản Google', exact: true });
  await expect(googleTab).toHaveAttribute('href', '/admin/google');
  await googleTab.click();
  await expect(page).toHaveURL(`${app.origin}/admin/google`);
  await expect(page.getByRole('heading', { name: 'Ứng dụng OAuth', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Quản trị' }).locator('[aria-current="page"]')).toHaveCount(1);
  await expect(googleTab).toHaveAttribute('aria-current', 'page');
  await expect.poll(() => googleReads).toBe(2);
  await page.clock.runFor(30_000);
  expect(googleReads).toBe(2);
  expect(polls).toBe(0);
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Tạo link mới', exact: true })).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Tài khoản Google', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Hoạt động', exact: true }).click();
  await expect.poll(() => polls).toBeGreaterThanOrEqual(4);
  await expect(stat(page, 'Tổng file')).toHaveText('0');
  await page.getByRole('link', { name: 'Tài khoản Google', exact: true }).click();
  const stoppedPolls = polls;
  await page.clock.runFor(30_000);
  expect(polls).toBe(stoppedPolls);
  await page.getByRole('link', { name: 'Hoạt động', exact: true }).click();
  await expect(stat(page, 'Tổng file')).toHaveText('0');
  await page.getByRole('button', { name: 'Tối', exact: true }).click();
  for (const theme of ['Sáng', 'Tối']) {
    await page.getByRole('button', { name: theme, exact: true }).click();
    const contrasts = await page.locator('.app').evaluate((element) => {
      const luminance = (color: string) => {
        const channels = color.match(/\d+/gu)!.slice(0, 3).map(Number).map((value) => {
          const c = value / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
        });
        return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
      };
      return ['.admin-insights header h1', '.admin-insights header .muted', '.admin-stats dd', '.admin-stats dt', '.tabs a[aria-current]', '.admin-drive-state', '.admin-panel:has(#drive-heading) > .muted'].map((selector) => {
        const node = element.querySelector(selector)!;
        let surface: Element | null = node;
        let background = 'rgba(0, 0, 0, 0)';
        while (surface && background === 'rgba(0, 0, 0, 0)') { background = getComputedStyle(surface).backgroundColor; surface = surface.parentElement; }
        const foreground = luminance(getComputedStyle(node).color);
        const back = luminance(background);
        return { selector, ratio: (Math.max(foreground, back) + .05) / (Math.min(foreground, back) + .05) };
      });
    });
    for (const { selector, ratio } of contrasts) expect(ratio, `${theme}: ${selector}`).toBeGreaterThanOrEqual(4.5);
  }
  for (const width of [768, 600, 400, 360]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  expect(errors).toEqual([]);
});

test('Google tab supports direct URLs, trailing slash and browser refresh', async ({ page, app }) => {
  await login(page, app);
  for (const path of ['/admin/google', '/admin/google/']) {
    const response = await page.request.get(`${app.origin}${path}`);
    expect.soft(response.status(), `SPA entry point ${path}`).toBe(200);
    expect.soft(response.headers()['content-type'], `HTML entry point ${path}`).toContain('text/html');
  }
  await page.getByRole('link', { name: 'Tài khoản Google', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tài khoản Google', exact: true })).toBeVisible();
  const refreshed = await page.reload();
  expect(refreshed?.status(), 'Refreshing the Google tab must serve the SPA').toBe(200);
  await expect(page.getByRole('heading', { name: 'Tài khoản Google', exact: true })).toBeVisible();
});

async function assertContrast(page: Page, selectors: string[], appearance: string) {
  const values = await page.evaluate((targets) => {
    const luminance = (color: string) => {
      const channels = color.match(/[\d.]+/gu)!.slice(0, 3).map(Number).map(value => {
        const channel = value / 255;
        return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
      });
      return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
    };
    return targets.flatMap(selector => {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (!nodes.length) throw new Error(`Missing contrast target: ${selector}`);
      return nodes.map(node => {
        let surface: Element | null = node;
        let background = 'rgba(0, 0, 0, 0)';
        while (surface && background === 'rgba(0, 0, 0, 0)') {
          background = getComputedStyle(surface).backgroundColor;
          surface = surface.parentElement;
        }
        const foreground = luminance(getComputedStyle(node).color);
        const back = luminance(background);
        return { selector, ratio: (Math.max(foreground, back) + .05) / (Math.min(foreground, back) + .05) };
      });
    });
  }, selectors);
  for (const { selector, ratio } of values) expect(ratio, `${appearance}: ${selector}`).toBeGreaterThanOrEqual(4.5);
}
async function responsiveGoogle(page: Page, dialog = false) {
  for (const width of [360, 400, 600, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `overflow at ${width}px`).toBe(true);
    if (dialog) {
      const bounds = await page.getByRole('dialog').boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(800);
      expect(await page.getByRole('dialog').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
  }
}
const appearances = [
  { theme: 'Sáng', colorScheme: 'light' }, { theme: 'Tối', colorScheme: 'light' },
  { theme: 'Tự động', colorScheme: 'light' }, { theme: 'Tự động', colorScheme: 'dark' },
] as const;

test('Google cards, dark OAuth island, native radios and delete dialog meet AA across all themes and breakpoints', async ({ page, app }) => {
  const longEmail = `${'long-account-'.repeat(12)}@example.test`;
  const accounts: GoogleAccountDto[] = [
    { id: 'env', email: 'env@example.test', displayName: 'Environment', status: 'active', isDefault: true, rootFolderId: 'env-root', shareCount: 0, quota: null },
    { id: '00000000-0000-4000-8000-000000000001', email: longEmail, displayName: 'Nhiếp ảnh 🎥 · 東京 · ế'.repeat(5), status: 'active', isDefault: false, rootFolderId: 'db-root', shareCount: 0, quota: { limit: '18446744073709551615', usage: '9007199254740993' } },
    { id: '00000000-0000-4000-8000-000000000002', email: 'reauth@example.test', displayName: 'Needs consent', status: 'needs_reauth', isDefault: false, rootFolderId: null, shareCount: 0, quota: { limit: '0', usage: '0' }, health: { state: 'error', errorCode: 'DRIVE_AUTH_UNAVAILABLE' } },
  ];
  await page.route('**/api/admin/google/accounts', route => route.fulfill({ json: { accounts } }));
  await page.route('**/api/admin/google/client', route => route.fulfill({ json: {
    configured: true, source: 'env', clientIdHint: 'synthetic…hint',
    redirectUri: `${app.origin}/${'very-long-redirect-segment/'.repeat(12)}callback`,
  } }));
  await login(page, app);
  for (const appearance of appearances) {
    const label = `${appearance.theme}/${appearance.colorScheme}`;
    await page.emulateMedia({ colorScheme: appearance.colorScheme });
    await page.getByRole('button', { name: appearance.theme, exact: true }).click();
    await page.getByRole('link', { name: 'Tài khoản Google', exact: true }).click();
    await expect(page.getByRole('article', { name: longEmail, exact: true })).toBeVisible();
    const env = page.getByRole('article', { name: 'env@example.test', exact: true });
    await expect(env.getByRole('button')).toHaveCount(1);
    await expect(env.getByRole('button', { name: 'Kiểm tra env@example.test', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Thay cấu hình ứng dụng', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Còn 8 chỗ/u })).toBeVisible();
    await expect(page.locator('.google-settings')).not.toContainText(/NaN|Infinity/u);
    await expect(env.getByRole('progressbar')).toHaveCount(0);
    await expect(page.getByRole('progressbar', { name: 'Dung lượng đã dùng của reauth@example.test', exact: true })).toHaveAttribute('value', '100');
    await assertContrast(page, ['.gs-intro .muted', '.gs-account-identity h4', '.gs-badges .chip', '.google-account-quota > p', '.gs-warning', '.gs-oauth h3', '.gs-oauth dt', '.gs-oauth dd', '.gs-oauth .gs-dark-note', '.gs-oauth input', '.gs-oauth button', '.gs-icon.gs-delete'], label);
    await responsiveGoogle(page);
    const trigger = page.getByRole('button', { name: `Xóa ${longEmail}`, exact: true });
    const size = await trigger.boundingBox();
    expect(size!.width).toBeGreaterThanOrEqual(44); expect(size!.height).toBeGreaterThanOrEqual(44);
    await trigger.focus(); await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading')).toBeFocused();
    await assertContrast(page, ['.admin-dialog h2', '.admin-dialog li', '.admin-dialog .gs-warning', '.admin-dialog .google-danger'], label);
    await responsiveGoogle(page, true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0); await expect(trigger).toBeFocused();
    await page.getByRole('link', { name: 'Link chia sẻ', exact: true }).click();
    const picker = page.getByRole('group', { name: 'Lưu vào tài khoản', exact: true });
    await expect(picker.getByRole('radio', { name: 'env@example.test', exact: true })).toBeChecked();
    await expect(picker.getByRole('radio', { name: 'reauth@example.test', exact: true })).toBeDisabled();
    await expect(picker.getByRole('radio', { name: 'reauth@example.test', exact: true })).toHaveAccessibleDescription(/Cần cấp quyền lại trước khi nhận file mới/u);
    await assertContrast(page, ['.create-panel .google-account-radio-group > legend', '.create-panel .google-account-radio-text strong', '.create-panel .google-account-radio-text > span', '.share-account-warning p', '.share-account-warning a'], label);
    await responsiveGoogle(page);
  }
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  const radio = page.getByRole('radio', { name: 'env@example.test', exact: true });
  await radio.focus(); await page.keyboard.press('Space');
  await expect(radio).toBeFocused(); await expect(radio).toBeChecked();
  await expect(page.locator('.google-account-radio-card').first()).toHaveCSS('outline-style', 'solid');
  await expect(page.locator('.google-account-radio-card').first()).toHaveCSS('transition-duration', '0s');
  await page.getByRole('link', { name: 'Tài khoản Google', exact: true }).click();
  await expect(page.locator('.google-account-quota progress').first()).toHaveCSS('border-top-style', 'solid');
  await responsiveGoogle(page);
});

test('Google JSON setup dark-island contrast, keyboard modes and clipboard rejection across themes', async ({ page, app }) => {
  await page.route('**/api/admin/google/client', route => route.fulfill({ json: {
    configured: false, source: null, clientIdHint: null, redirectUri: `${app.origin}/api/admin/google/callback`,
  } }));
  await page.route('**/api/admin/google/accounts', route => route.fulfill({ json: { accounts: [] } }));
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('Synthetic clipboard rejection')) } }));
  await login(page, app);
  await page.getByRole('link', { name: 'Tài khoản Google', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Lưu ứng dụng Web', exact: true })).toBeVisible();
  const consoleLink = page.getByRole('link', { name: /Mở Google Cloud Console.*mở tab mới/u });
  await expect(consoleLink).toHaveAttribute('target', '_blank');
  await expect(consoleLink).toHaveAttribute('rel', 'noreferrer');
  await page.getByRole('button', { name: 'Sao chép URI', exact: true }).click();
  await expect(page.getByLabel('URI chuyển hướng')).toBeFocused();
  expect(await page.getByLabel('URI chuyển hướng').evaluate((node: HTMLInputElement) => node.selectionEnd! - node.selectionStart!)).toBe(`${app.origin}/api/admin/google/callback`.length);
  for (const appearance of appearances) {
    await page.emulateMedia({ colorScheme: appearance.colorScheme });
    await page.getByRole('button', { name: appearance.theme, exact: true }).click();
    await page.getByRole('radio', { name: 'Tệp JSON', exact: true }).check();
    await assertContrast(page, ['.gs-guide h4', '.gs-steps p', '.gs-client-form h3', '.gs-client-form .muted', '.gs-client-form legend', '.gs-input-mode label', '.gs-file-drop strong', '.gs-file-drop > span', '.gs-client-form .gs-dark-note', '.gs-client-form button'], `${appearance.theme}/${appearance.colorScheme}`);
    await responsiveGoogle(page);
    await page.getByRole('radio', { name: 'Tệp JSON', exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByRole('radio', { name: 'Mã & bí mật', exact: true })).toBeChecked();
    await expect(page.getByLabel('Bí mật ứng dụng (Client Secret)')).toHaveAttribute('type', 'password');
    await expect(page.getByLabel('Mật khẩu quản trị hiện tại')).toHaveAttribute('autocomplete', 'current-password');
    await responsiveGoogle(page);
  }
});

const mediaPattern = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=*';
const file = (name: string, bytes = 1024) => ({ name, mimeType: name.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg', buffer: Buffer.alloc(bytes, 1) });
async function googleOK(page: Page) {
  await page.route(mediaPattern, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
}
async function login(page: Page, app: Harness) {
  await page.goto(`${app.origin}/admin`);
  await page.getByLabel('Mật khẩu Admin').fill(app.password);
  await page.getByRole('button', { name: 'Đăng nhập Admin', exact: true }).click();
  await page.getByRole('link', { name: 'Hoạt động', exact: true }).click();
  await expect(page).toHaveURL(`${app.origin}/admin/activity`);
  await expect(page.getByRole('heading', { name: 'Tổng quan upload' })).toBeVisible();
}
async function enter(page: Page, app: Harness, share: ShareRecord, name = 'QA sender', pin?: string) {
  await page.goto(`${app.origin}/s/${share.slug}`);
  await page.getByLabel('Tên người gửi').fill(name);
  if (pin) await page.getByLabel('Mã PIN', { exact: true }).fill(pin);
  const unlocked = page.waitForResponse((response) => response.url().endsWith('/unlock') && response.ok());
  await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  const { csrfToken } = await (await unlocked).json() as { csrfToken: string };
  await expect(page.getByRole('heading', { name: `Xin chào, ${name}.`, exact: true })).toBeVisible();
  return csrfToken;
}
const summary = (page: Page) => page.getByRole('region', { name: 'Tiến độ tổng thể', exact: true });
const overall = (page: Page) => page.getByRole('progressbar', { name: 'Tiến độ tổng thể', exact: true });
const monitor = (page: Page) => page.getByRole('region', { name: 'Bảng giám sát upload', exact: true });
const stat = (page: Page, label: string) => page.locator('.admin-stats > div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd');
async function noOverflow(page: Page) {
  expect(await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))).toEqual({ width: 360, scroll: 360 });
}
function seed(app: Harness, share: ShareRecord, name: string, senderId: string | null, state: 'completed' | 'failed' | 'ready' = 'completed', mime = 'image/jpeg', completedAt?: string): UploadRecord {
  let row = app.db.createUpload({ share_id: share.id, sender_id: senderId, idempotency_key: randomUUID(), drive_file_id: `seed-${randomUUID()}`, uploader_name: name, file_name: `synthetic-${randomUUID()}.${mime === 'video/mp4' ? 'mp4' : 'jpg'}`, mime_type: mime, file_size: 1024 });
  row = app.db.updateUpload(row.id, 'allocating', 'initiating')!;
  row = app.db.updateUpload(row.id, 'initiating', 'ready')!;
  if (state === 'failed') row = app.db.updateUpload(row.id, 'ready', 'failed')!;
  if (state === 'completed') {
    row = app.db.updateUpload(row.id, 'ready', 'verifying')!;
    row = app.db.updateUpload(row.id, 'verifying', 'completed')!;
    if (completedAt) app.db.connection.prepare('UPDATE uploads SET completed_at = ? WHERE id = ?').run(completedAt, row.id);
  }
  return row;
}

test('AC-A1/A2: full DB totals, duplicate identities, legacy, date/share filters and both pagers', async ({ page, app }) => {
  const share = app.share('Main scope');
  const other = app.share('Other scope');
  const from = new Date('2026-11-01T00:00').toISOString();
  const to = new Date('2026-11-02T00:00').toISOString();
  for (let index = 0; index < 101; index++) seed(app, share, index < 2 ? 'Trùng tên' : `Synthetic ${index}`, `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, 'completed', index % 2 ? 'video/mp4' : 'image/jpeg', index === 100 ? to : from);
  seed(app, share, 'Legacy synthetic', null, 'completed', 'image/jpeg', from);
  seed(app, other, 'Other A', randomUUID()); seed(app, other, 'Other B', randomUUID());
  seed(app, share, 'Active only', randomUUID(), 'ready'); seed(app, share, 'Failed only', randomUUID(), 'failed');
  await login(page, app);
  await expect(stat(page, 'Tổng file')).toHaveText('104');
  await expect(stat(page, 'Ảnh')).toHaveText('54');
  await expect(stat(page, 'Video')).toHaveText('50');
  await expect(stat(page, 'File khác')).toHaveText('0');
  const uploaders = page.getByRole('region', { name: 'Bảng người upload' });
  await expect(uploaders.locator('tbody tr')).toHaveCount(50);
  await expect(uploaders.getByText('Trùng tên', { exact: false })).toHaveCount(2);
  await expect(uploaders.getByText('Dữ liệu cũ — nhóm theo tên, có thể gồm nhiều người')).toBeVisible();
  await page.getByRole('button', { name: 'Trang sau người upload', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Phân trang người upload' })).toContainText('Trang 2');
  await expect(stat(page, 'Tổng file')).toHaveText('104');
  await page.getByRole('combobox', { name: 'Danh sách upload', exact: true }).selectOption('terminal');
  await expect(monitor(page).locator('tbody tr')).toHaveCount(50);
  await page.getByRole('button', { name: 'Trang sau upload', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Phân trang upload', exact: true })).toContainText('Trang 2');
  await page.getByLabel('Phạm vi link').selectOption(share.id);
  await page.getByRole('button', { name: 'Áp dụng bộ lọc' }).click();
  await expect(stat(page, 'Tổng file')).toHaveText('102');
  await expect(page.getByRole('button', { name: 'Trang trước người upload', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Trang trước upload', exact: true })).toBeDisabled();
  await page.getByLabel('Hoàn tất từ').fill('2026-11-01T00:00');
  await page.getByRole('button', { name: 'Áp dụng bộ lọc' }).click();
  await expect(page.getByRole('alert')).toContainText('Chọn đủ thời gian');
  await page.getByLabel('Hoàn tất trước').fill('2026-11-02T00:00');
  const response = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/admin/analytics' && new URL(res.url()).searchParams.has('from'));
  await page.getByRole('button', { name: 'Áp dụng bộ lọc' }).click();
  const data = await (await response).json();
  expect(data.completed).toEqual({ files: 101, bytes: 101 * 1024, byKind: { image: 51, video: 50, other: 0 }, senderGroups: 101 });
  expect(data.scope).toEqual({ shareId: share.id, from, to });
  expect(data.current).toMatchObject({ active: 1, failed: 1 });
  await expect(stat(page, 'Tổng file')).toHaveText('101');
  await expect(page.getByText(/Hiện tại \(không lọc ngày\):/)).toContainText('1 đang xử lý · 1 thất bại');
});

test('AC-S1/S2: six deferred files, default three, live concurrency change, isolated failure, verify gate and retry', async ({ page, app }) => {
  const share = app.share();
  const media = deferred();
  app.holdVerification = true;
  const started = new Set<string>();
  const failed = new Set<string>();
  await page.route(mediaPattern, async (route) => {
    const id = new URL(route.request().url()).searchParams.get('upload_id')!;
    const meta = app.metadata.get(id)!;
    started.add(id);
    await media.promise;
    const fail = meta.name === 'six-2.jpg' && !failed.has(id);
    if (fail) failed.add(id);
    await route.fulfill({ status: fail ? 400 : 200, body: '{}' });
  });
  try {
    await enter(page, app, share);
    await expect(page.getByRole('button', { name: '3 luồng', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles(Array.from({ length: 6 }, (_, i) => file(`six-${i}.jpg`)));
    await expect.poll(() => started.size).toBe(3);
    await expect(summary(page).getByLabel('Số file theo trạng thái')).toContainText('Đang chờ: 3');
    await page.getByRole('button', { name: '1 luồng', exact: true }).click();
    expect(started.size).toBe(3);
    await page.getByRole('button', { name: '4 luồng', exact: true }).click();
    await expect.poll(() => started.size).toBe(4);
    media.release();
    // The client-failed file retains its server reservation; three verifying files fill the sender cap of four.
    await expect.poll(() => app.verifying.size).toBe(3);
    await expect(page.locator('.file-row').filter({ hasText: 'six-2.jpg' })).toContainText('Chưa tải lên được');
    await expect(overall(page)).not.toHaveAttribute('aria-valuenow', '100');
    await expect(page.getByRole('button', { name: 'Xóa đợt đã kết thúc' })).toBeDisabled();
    expect(app.db.listUploads().filter((row) => row.status === 'completed')).toHaveLength(0);
    app.verification.release();
    await expect(summary(page)).toContainText('Đã lưu: 5');
    await expect(summary(page)).toContainText('Lỗi: 1');
    await expect(overall(page)).not.toHaveAttribute('aria-valuenow', '100');
    await page.getByRole('button', { name: 'Thử lại six-2.jpg', exact: true }).click();
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '100');
    expect(app.db.listUploads()).toHaveLength(6);
    expect(app.db.reservedBytes()).toBe(0);
    await page.getByRole('button', { name: 'Bỏ khỏi danh sách six-0.jpg', exact: true }).click();
    await expect(page.locator('.file-row')).toHaveCount(5);
    await expect(summary(page)).toContainText('Đã lưu: 6');
    await page.getByRole('button', { name: 'Xóa đợt đã kết thúc' }).click();
    await expect(page.locator('.file-row')).toHaveCount(0);
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '0');
    expect(app.db.listUploads()).toHaveLength(6);
  } finally { media.release(); app.verification.release(); }
});

test('AC-A3/SEC1: sender to admin observation, spoof rejection, stale/missing and verified history', async ({ page, app, browser }) => {
  const share = app.share();
  const media = deferred();
  await page.route(mediaPattern, async (route) => { await media.promise; await route.fulfill({ status: 200, body: '{}' }); });
  const admin = await page.context().newPage();
  await admin.clock.install();
  await admin.clock.pauseAt(new Date());
  const outsider = await browser.newContext();
  try {
    await login(admin, app);
    const csrf = await enter(page, app, share, 'Same name');
    await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles(file('observed.jpg'));
    await expect.poll(() => app.db.listUploads().length).toBe(1);
    const upload = app.db.listUploads()[0];
    await expect.poll(() => app.db.getUpload(upload.id)?.status).toBe('ready');
    const sent = await page.evaluate(async ({ id, csrfToken }) => {
      const response = await fetch(`/api/uploads/${id}/progress`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ sequence: 10000, observedBytes: 1024, phase: 'verifying' }) });
      return { status: response.status, body: await response.json() };
    }, { id: upload.id, csrfToken: csrf });
    expect(sent).toMatchObject({ status: 200, body: { accepted: true } });
    await admin.clock.runFor(2000);
    await expect(monitor(admin).getByRole('progressbar', { name: 'Tiến trình observed.jpg' })).toHaveAttribute('value', '99');
    expect(app.db.getUpload(upload.id)).toMatchObject({ status: 'ready', google_offset: 0, completed_at: null, reserved_bytes: 1024 });
    const stranger = await outsider.newPage();
    const strangerCsrf = await enter(stranger, app, share, 'Same name');
    const denied = await stranger.evaluate(async ({ id, csrfToken }) => (await fetch(`/api/uploads/${id}/progress`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify({ sequence: 10001, observedBytes: 1024, phase: 'uploading' }) })).status, { id: upload.id, csrfToken: strangerCsrf });
    expect(denied).toBe(404);
    expect((await outsider.request.get(`${app.origin}/api/admin/analytics`)).status()).toBe(401);
    seed(app, share, 'No signal', randomUUID(), 'ready');
    app.advance(11_001);
    await admin.clock.runFor(2000);
    await expect(monitor(admin)).toContainText('Tín hiệu cũ');
    await expect(monitor(admin)).toContainText('Chưa có tín hiệu');
    media.release();
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '100');
    await admin.clock.runFor(2000);
    await expect(monitor(admin).getByRole('row').filter({ hasText: 'observed.jpg' })).toHaveCount(0);
    await admin.getByRole('combobox', { name: 'Danh sách upload', exact: true }).selectOption('terminal');
    await expect(monitor(admin)).toContainText('observed.jpg');
    await expect(monitor(admin)).toContainText('✓ Đã xác minh · 100%');
  } finally { media.release(); await outsider.close(); await admin.close(); }
});

test('AC-S2: 1 MiB plus 9 MiB is byte weighted, sequentially chunked and capped until verification', async ({ page, app }) => {
  const firstLarge = deferred();
  const finalLarge = deferred();
  const ranges: string[] = [];
  await page.route(mediaPattern, async (route) => {
    const id = new URL(route.request().url()).searchParams.get('upload_id')!;
    if (app.metadata.get(id)!.name === 'large.mp4') {
      const range = route.request().headers()['content-range'];
      ranges.push(range);
      if (ranges.length === 1) {
        await firstLarge.promise;
        await route.fulfill({ status: 308, headers: { Range: `bytes=0-${8 * 1024 ** 2 - 1}`, 'Access-Control-Allow-Origin': app.origin, 'Access-Control-Expose-Headers': 'Range' }, body: '' });
        return;
      }
      await finalLarge.promise;
    }
    await route.fulfill({ status: 200, body: '{}' });
  });
  try {
    await enter(page, app, app.share());
    await page.getByRole('button', { name: '2 luồng', exact: true }).click();
    await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles([file('small.jpg', 1024 ** 2), file('large.mp4', 9 * 1024 ** 2)]);
    await expect(page.locator('.file-row').filter({ hasText: 'small.jpg' })).toContainText('Đã lưu vào Drive');
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '10');
    firstLarge.release();
    await expect.poll(() => ranges.length).toBe(2);
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '90');
    app.holdVerification = true;
    finalLarge.release();
    await expect(page.locator('.file-row').filter({ hasText: 'large.mp4' })).toContainText('Đang xác minh');
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '99');
    await expect(summary(page)).toContainText('Đang xác minh');
    app.verification.release();
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '100');
    expect(ranges).toEqual(['bytes 0-8388607/9437184', 'bytes 8388608-9437183/9437184']);
  } finally { firstLarge.release(); finalLarge.release(); app.verification.release(); }
});

test('AC-A3: real browser reporter plus foreground polling exposes observed state within five fake seconds', async ({ page, app }) => {
  const media = deferred();
  const admin = await page.context().newPage();
  await page.clock.install(); await page.clock.pauseAt(new Date());
  await admin.clock.install(); await admin.clock.pauseAt(new Date());
  let reported = 0;
  page.on('response', (response) => { if (response.url().endsWith('/progress') && response.ok()) reported++; });
  await page.route(mediaPattern, async (route) => { await media.promise; await route.fulfill({ status: 200, body: '{}' }); });
  try {
    await login(admin, app);
    await enter(page, app, app.share());
    await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles(file('reporter.jpg'));
    await expect.poll(() => app.metadata.size).toBe(1);
    await page.clock.runFor(2000);
    await expect.poll(() => reported).toBeGreaterThan(0);
    await admin.clock.runFor(2000);
    await expect(monitor(admin)).toContainText('reporter.jpg');
    await expect(monitor(admin)).toContainText('Tín hiệu trực tiếp');
    await expect(monitor(admin).getByRole('progressbar', { name: 'Tiến trình reporter.jpg' })).toBeVisible();
    expect(app.db.listUploads()[0]).toMatchObject({ status: 'ready', completed_at: null, google_offset: 0 });
    media.release();
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '100');
  } finally { media.release(); await admin.close(); }
});

test('AC-S3: fifty files finish through four slots without legacy issue limit; telemetry outage is nonblocking', async ({ page, app }) => {
  await googleOK(page);
  await page.route('**/api/uploads/*/progress', (route) => route.abort('connectionfailed'));
  await enter(page, app, app.share());
  await page.getByRole('button', { name: '4 luồng', exact: true }).click();
  await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles(Array.from({ length: 50 }, (_, i) => file(`batch-${i}.jpg`, 8)));
  await expect(overall(page)).toHaveAttribute('aria-valuenow', '100', { timeout: 20_000 });
  await expect(summary(page)).toContainText('Đã lưu: 50');
  expect(app.db.listUploads()).toHaveLength(50);
  expect(app.db.listUploads().every((row) => row.status === 'completed')).toBe(true);
  expect(app.db.reservedBytes()).toBe(0);
});

test('AC-S2/UX1: empty, invalid/zero/oversize/51 selection atomicity, duplicate warning and 200-entry bound', async ({ page, app }) => {
  const share = app.share();
  app.db.updateShare(share.id, { max_file_bytes: 2048 });
  const media = deferred();
  await page.route(mediaPattern, async (route) => { await media.promise; await route.fulfill({ status: 200, body: '{}' }); });
  try {
    await enter(page, app, share);
    await expect(overall(page)).toHaveAttribute('aria-valuemin', '0');
    await expect(overall(page)).toHaveAttribute('aria-valuemax', '100');
    await expect(overall(page)).toHaveAttribute('aria-valuenow', '0');
    await expect(summary(page)).toContainText('— MB/s');
    const picker = page.getByLabel('Chọn ảnh và video', { exact: true });
    for (const invalid of [[file('zero.jpg', 0)], [file('too-big.jpg', 2049)], [{ name: 'blocked.zip', mimeType: 'application/zip', buffer: Buffer.from('x') }], Array.from({ length: 51 }, (_, i) => file(`invalid-${i}.jpg`, 1))]) {
      await picker.setInputFiles(invalid);
      await expect(page.getByRole('alert')).toContainText('Chọn tối đa 50');
      await expect(page.locator('.file-row')).toHaveCount(0);
      expect(app.db.listUploads()).toHaveLength(0);
    }
    for (let wave = 0; wave < 4; wave++) await picker.setInputFiles(Array.from({ length: 50 }, (_, i) => file(`duplicate-${i}.jpg`, 1)));
    await expect(page.locator('.file-row')).toHaveCount(200);
    await picker.setInputFiles(file('overflow.jpg', 1));
    await expect(page.getByRole('alert')).toContainText('Tối đa 200');
    await expect(page.locator('.file-row')).toHaveCount(200);
    await expect(page.getByRole('button', { name: 'Xóa đợt đã kết thúc' })).toBeDisabled();
    await expect(summary(page)).not.toContainText(/NaN|Infinity/u);
  } finally { media.release(); }
});

test('AC-S1/SEC1: pause/resume/cancel retains one upload ID and cancellation stays unconfirmed', async ({ page, app }) => {
  const media = deferred();
  await page.route(mediaPattern, async (route) => { await media.promise; await route.fulfill({ status: 200, body: '{}' }).catch(() => {}); });
  try {
    await enter(page, app, app.share());
    await page.getByRole('button', { name: '1 luồng', exact: true }).click();
    await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles([file('pause.jpg'), file('cancel.jpg')]);
    await expect.poll(() => app.metadata.size).toBe(1);
    await page.getByRole('button', { name: 'Tạm dừng pause.jpg', exact: true }).click();
    await expect(page.locator('.file-row').filter({ hasText: 'pause.jpg' })).toContainText('Đã tạm dừng');
    await expect.poll(() => app.metadata.size).toBe(2);
    await page.getByRole('button', { name: 'Tiếp tục pause.jpg', exact: true }).click();
    await page.getByRole('button', { name: 'Hủy cancel.jpg', exact: true }).click();
    await expect.poll(() => app.db.listUploads().find((row) => row.file_name === 'cancel.jpg')?.status).toBe('cancel_requested');
    await expect(page.getByRole('button', { name: 'Xóa đợt đã kết thúc' })).toBeDisabled();
    const cancelled = app.db.listUploads().find((row) => row.file_name === 'cancel.jpg')!;
    app.db.updateUpload(cancelled.id, 'cancel_requested', 'cancelled');
    await page.getByRole('button', { name: 'Kiểm tra hủy cancel.jpg', exact: true }).click();
    await expect(page.locator('.file-row').filter({ hasText: 'cancel.jpg' })).toContainText('Phiên Google đã cấp có thể vẫn còn hiệu lực');
    media.release();
    await expect(summary(page)).toContainText('Đã lưu: 1');
    await expect(summary(page)).toContainText('Đã hủy: 1');
    await expect(overall(page)).not.toHaveAttribute('aria-valuenow', '100');
    expect(app.db.listUploads()).toHaveLength(2);
  } finally { media.release(); }
});

test('AC-S1: lost final network response probes original session instead of reallocating/retransmitting', async ({ page, app }) => {
  let puts = 0; let probes = 0;
  await page.route(mediaPattern, async (route) => {
    if (route.request().headers()['content-range']?.startsWith('bytes */')) { probes++; await route.fulfill({ status: 200, body: '{}' }); }
    else { puts++; await route.abort('timedout'); }
  });
  await enter(page, app, app.share());
  await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles(file('lost-final.jpg'));
  await expect(overall(page)).toHaveAttribute('aria-valuenow', '100');
  expect({ puts, probes, allocations: app.db.listUploads().length }).toEqual({ puts: 1, probes: 1, allocations: 1 });
});

test('AC-A4/UX1: 360px keyboard, light/dark, reduced motion/forced colors and scoped Drive permission failure', async ({ page, app }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' });
  const denied = app.share('Permission denied scope', 'forbidden-folder');
  seed(app, denied, '<script>synthetic sender</script>', randomUUID());
  await login(page, app);
  await page.getByRole('button', { name: 'Sáng', exact: true }).click();
  await noOverflow(page);
  await page.getByRole('button', { name: 'Tối', exact: true }).click();
  await noOverflow(page);
  await expect(page.getByText(/Thư mục mặc định \(không phải mọi link\)/)).toBeVisible();
  await expect(page.getByText(/Dung lượng đã dùng \/ còn lại: chưa biết/)).toBeVisible();
  await page.getByLabel('Phạm vi link').selectOption(denied.id);
  await page.getByRole('button', { name: 'Áp dụng bộ lọc' }).click();
  // Initial cache read may be unknown; the next foreground poll reads the completed probe.
  await expect(page.getByText(/Không có quyền thư mục/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Bảng người upload' })).toContainText('<script>synthetic sender</script>');
  await expect(page.locator('.admin-insights script')).toHaveCount(0);
  await noOverflow(page);
  const sender = app.share('Mobile sender');
  await enter(page, app, sender);
  const concurrency = page.getByRole('button', { name: '2 luồng', exact: true });
  await concurrency.focus();
  await concurrency.press('Enter');
  await expect(concurrency).toBeFocused();
  await expect(concurrency).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('status', { name: 'Trạng thái đợt tải' })).toHaveAttribute('aria-live', 'polite');
  await expect(overall(page)).toHaveAttribute('aria-valuetext', /0%/u);
  await noOverflow(page);
});

test('AC-UX1/A3: loading vs empty, refresh network failure retains totals, manual retry and expiry stop all polls', async ({ page, app }) => {
  seed(app, app.share(), 'Synthetic sender', randomUUID());
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  const initial = deferred();
  let fail = false; let requests = 0;
  await page.route('**/api/admin/**', async (route) => {
    if (/\/(analytics|uploads|uploaders|drive-status)(\?|$)/u.test(route.request().url())) requests++;
    if (route.request().url().endsWith('/analytics')) { await initial.promise; if (fail) { await route.abort('connectionfailed'); return; } }
    await route.continue();
  });
  try {
    await login(page, app);
    await expect(page.getByRole('status').filter({ hasText: 'Đang tải thống kê' })).toBeVisible();
    initial.release();
    await expect(stat(page, 'Tổng file')).toHaveText('1');
    await expect(page.getByText('Không có upload đang xử lý.', { exact: true })).toBeVisible();
    fail = true;
    await page.clock.runFor(10_000);
    await expect(page.getByText(/Dữ liệu cũ — chưa thể cập nhật/)).toBeVisible();
    await expect(stat(page, 'Tổng file')).toHaveText('1');
    fail = false;
    await page.getByRole('button', { name: 'Thử lại thống kê', exact: true }).click();
    await expect(page.getByText(/Dữ liệu cũ — chưa thể cập nhật/)).toHaveCount(0);
    app.advance(8 * 60 * 60_000 + 1); // Expire the real server idle deadline without waiting eight hours.
    await page.clock.runFor(2000);
    await expect(page.getByRole('alert')).toContainText('Phiên Admin đã hết hạn');
    const stoppedAt = requests;
    await page.clock.runFor(60_000);
    expect(requests).toBe(stoppedAt);
    await expect(page.getByRole('link', { name: 'Đăng nhập lại', exact: true })).toHaveAttribute('href', '/admin');
  } finally { initial.release(); }
});

test('AC-S1/S3 regression: long allocation rate deadline pauses rather than retrying after 60 seconds', async ({ page, app }) => {
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  let creates = 0;
  await page.route('**/api/shares/*/uploads', async (route) => {
    creates++;
    await route.fulfill({ status: 429, headers: { 'Retry-After': '2400' }, contentType: 'application/json', body: JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Request rejected', retryable: true, requestId: randomUUID(), retryAfterMs: 2_400_000 } }) });
  });
  await enter(page, app, app.share());
  await page.getByLabel('Chọn ảnh và video', { exact: true }).setInputFiles(file('rate-limited.jpg'));
  await expect.poll(() => creates).toBe(1);
  await expect.soft(page.locator('.file-row').filter({ hasText: 'rate-limited.jpg' })).toContainText('Đã tạm dừng', { timeout: 1000 });
  await page.clock.runFor(60_001);
  await expect.soft.poll(() => creates, { timeout: 1000 }).toBe(1);
});

test('AC-C1/SEC1: protected PIN share retains public flow and duplicate files remain distinct', async ({ page, app }) => {
  const share = app.share();
  app.db.updateShare(share.id, { passcode_hash: await hashPin('4321') });
  await googleOK(page);
  await enter(page, app, share, 'Tên Unicode — QA', '4321');
  // A synthetic drop preserves equal lastModified, exercising the duplicate warning deterministically.
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    for (let index = 0; index < 2; index++) transfer.items.add(new File(['same bytes'], 'duplicate.jpg', { type: 'image/jpeg', lastModified: 1 }));
    document.querySelector('.dropzone')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.getByText(/Có file trùng trong lần chọn này/)).toBeVisible();
  await expect(overall(page)).toHaveAttribute('aria-valuenow', '100');
  expect(app.db.listUploads()).toHaveLength(2);
  expect(new Set(app.db.listUploads().map((row) => row.id)).size).toBe(2);
});

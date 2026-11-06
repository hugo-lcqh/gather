import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createApp } from '../../server/app.js';
import { AuthService, hashPin } from '../../server/auth.js';
import { UploaderDatabase } from '../../server/db.js';
import type { ShareRecord, UploadRecord } from '../../server/db.js';
import { DbDriveRegistry } from '../../server/drive-registry.js';
import { DriveStatusCache } from '../../server/drive-status.js';
import { DashboardStore } from '../../server/dashboard-store.js';
import { GoogleAccountProvisioningService } from '../../server/google-account-provisioning.js';
import { GoogleAccountsStore } from '../../server/google-accounts-store.js';
import { GoogleDriveAdapter, GoogleDriveError } from '../../server/google.js';
import type { UploadMetadata } from '../../server/google.js';
import { GOOGLE_DRIVE_SCOPE, GoogleOAuthService } from '../../server/google-oauth.js';
import { SecretCipher } from '../../server/secret-cipher.js';
import { ShareAccountChangeService } from '../../server/share-account-change.js';
import { ShareCreationStore } from '../../server/share-creation-store.js';
import { ShareCreationService } from '../../server/share-creation.js';
import { SessionCipher } from '../../server/upload-store.js';
import { UploadService } from '../../server/uploads.js';
import { UploadTelemetryStore } from '../../server/upload-telemetry.js';

// Opt-in documentation assets, never golden-image assertions in the ordinary E2E run.
// Build dist/web first. Run: CAPTURE_SCREENSHOTS=1 npm run test:e2e -- tests/e2e/screenshots.spec.ts
// Google-only assets: add --grep 'README: Google'. All identities/credentials are fictional.
const captureTime = new Date('2026-11-04T09:42:00.000Z');
const viewport = { width: 1280, height: 800 };
const imageDirectory = resolve('docs/images');
const maxPngBytes = 600_000;
const password = 'screenshots-synthetic-password-only';
const syntheticServerEnvironment: Record<string, string> = {
  GOOGLE_CLIENT_ID: '',
  GOOGLE_CLIENT_SECRET: '',
  GOOGLE_REFRESH_TOKEN: '',
  GOOGLE_SERVICE_ACCOUNT_EMAIL: '',
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: '',
  GOOGLE_WEB_CLIENT_ID: '',
  GOOGLE_WEB_CLIENT_SECRET: '',
  DRIVE_FOLDER_ID: '',
  ADMIN_PASSWORD: password,
};
const screenshotTest = base.extend<{ syntheticEnvironment: void }>({
  syntheticEnvironment: [async ({ browserName }, use, info) => {
    // dotenv may already have loaded .env in this worker. Never inherit any Google
    // setting, including future GOOGLE_* keys, when constructing either server.
    info.annotations.push({ type: 'credentials', description: `${browserName}: all Google env settings overridden; fake admin password` });
    const keys = new Set([...Object.keys(process.env).filter(name => name.startsWith('GOOGLE_')), ...Object.keys(syntheticServerEnvironment)]);
    const previous = new Map([...keys].map(name => [name, process.env[name]]));
    for (const name of keys) process.env[name] = syntheticServerEnvironment[name] ?? '';
    try {
      for (const name of keys) expect(process.env[name], `${name} must not come from .env`).toBe(syntheticServerEnvironment[name] ?? '');
      await use();
    } finally {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, { auto: true }],
});

// Copied from v2.spec.ts: real React, HTTP, auth, in-memory SQLite and telemetry;
// only Google is mocked. Keeping the copy local leaves the acceptance tests unchanged.
function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((yes) => { release = yes; });
  return { promise, release };
}
interface Harness {
  origin: string;
  db: UploaderDatabase;
  password: string;
  metadata: Map<string, UploadMetadata>;
  verification: ReturnType<typeof deferred>;
  verifying: Set<string>;
  holdVerification: boolean;
  telemetry: UploadTelemetryStore;
  advance: (ms: number) => void;
  share: (title: string, slug: string) => ShareRecord;
}
const test = screenshotTest.extend<{ app: Harness }>({
  app: async ({ browserName, page }, use) => {
    test.info().annotations.push({ type: 'browser', description: browserName });
    let offset = 0;
    const clock = () => captureTime.getTime() + offset;
    const db = new UploaderDatabase(':memory:', () => new Date(clock()));
    const metadata = new Map<string, UploadMetadata>();
    const verification = deferred();
    const verifying = new Set<string>();
    const auth = new AuthService({ shares: db, adminPassword: password, sessionPepper: 'screenshots-synthetic-pepper-at-least-32-bytes', clock });
    const drive = {
      checkFolderAccess: async (folderId: string) => {
        if (folderId === 'forbidden-folder') throw new GoogleDriveError('INVALID_FOLDER');
        return { folderId, ownerPermissionId: 'qa-owner', storageQuota: {} };
      },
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
    const telemetry = new UploadTelemetryStore({ clock });
    const dashboard = new DashboardStore(db, { clock: () => new Date(clock()), telemetry });
    const server = createServer();
    await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const app: Harness = {
      origin, db, password, metadata, verification, verifying, holdVerification: false, telemetry,
      advance: (ms) => { offset += ms; },
      share: (title, slug) => db.createShare({ title, slug, folder_id: `qa-${slug}`, max_file_bytes: 10 * 1024 ** 3 }),
    };
    server.on('request', createApp({ appOrigin: origin, auth, uploads, telemetry, dashboard, driveStatus, staticDir: resolve('dist/web'), isReady: () => true }));
    await page.route('**/*', async (route) => {
      if (new URL(route.request().url()).origin === origin) await route.continue();
      else await route.abort('blockedbyclient');
    });
    try { await use(app); }
    finally {
      verification.release();
      await driveStatus.close();
      await new Promise<void>((yes, no) => { server.close((error) => error ? no(error) : yes()); server.closeAllConnections(); });
      db.close();
    }
  },
});

// Minimal local copy of multi-google.spec.ts's fail-closed Google transport.
// Real services/adapters still provision account roots and link folders in SQLite.
type GoogleIdentity = 'minh-anh' | 'quoc-bao' | 'env';
const googlePeople: Record<GoogleIdentity, { email: string; displayName: string }> = {
  'minh-anh': { email: 'minh.anh@example.com', displayName: 'Minh Anh' },
  'quoc-bao': { email: 'quoc.bao@example.com', displayName: 'Quốc Bảo' },
  env: { email: 'nhom.sang.tao@example.com', displayName: 'Nhóm Sáng Tạo' },
};
type GoogleMetadata = { id: string; name: string; mimeType: string; parents?: string[]; appProperties: Record<string, string> };
type GoogleFolder = GoogleMetadata & { identity: GoogleIdentity };
class ScreenshotGoogle {
  identity: GoogleIdentity = 'minh-anh';
  allocations = 0;
  files = new Map<string, GoogleFolder>([['synthetic-env-root', { id: 'synthetic-env-root', name: 'Team Uploads', mimeType: 'application/vnd.google-apps.folder', appProperties: {}, identity: 'env' }]]);
  unexpected: string[] = [];
  constructor(private readonly db: UploaderDatabase) {}
  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init?.body));
      const identity = (body.get('grant_type') === 'authorization_code' ? body.get('code') : body.get('refresh_token')?.replace('refresh-', '')) as GoogleIdentity;
      expect(Object.keys(googlePeople)).toContain(identity);
      expect(body.get('client_id')).toBe('screenshots-web-client');
      expect(body.get('client_secret')).toBe('screenshots-fake-client-secret');
      return Response.json({ access_token: `access-${identity}`, refresh_token: `refresh-${identity}`, expires_in: 3600, token_type: 'Bearer', scope: GOOGLE_DRIVE_SCOPE });
    }
    if (url.origin !== 'https://www.googleapis.com') return this.unexpectedRequest(url);
    const identity = new Headers(init?.headers).get('Authorization')?.replace('Bearer access-', '') as GoogleIdentity;
    expect(Object.keys(googlePeople)).toContain(identity);
    const person = googlePeople[identity];
    const access = { trashed: false, owners: [{ permissionId: `owner-${identity}` }], capabilities: { canAddChildren: true } };
    if (url.pathname === '/drive/v3/about') return Response.json({
      user: { permissionId: `owner-${identity}`, emailAddress: person.email, displayName: person.displayName },
      storageQuota: { limit: '107374182400', usage: identity === 'env' ? '21474836480' : '25769803776' },
    });
    if (url.pathname === '/drive/v3/files/generateIds') return Response.json({ ids: [`qa-${identity}-${++this.allocations}`] });
    if (url.pathname.startsWith('/drive/v3/files/')) {
      const folder = this.files.get(url.pathname.slice('/drive/v3/files/'.length));
      return folder?.identity === identity ? Response.json({ ...folder, ...access }) : Response.json({}, { status: 404 });
    }
    if (url.pathname === '/drive/v3/files' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as GoogleMetadata;
      expect(this.db.connection.inTransaction).toBe(false);
      expect(body.mimeType).toBe('application/vnd.google-apps.folder');
      if (!body.parents) {
        expect(this.db.connection.prepare('SELECT root_folder_id FROM google_accounts WHERE permission_id = ?').get(`owner-${identity}`)).toEqual({ root_folder_id: body.id });
        expect(body.name).toBe('Gather Uploads');
      } else {
        expect(body.parents).toHaveLength(1);
        expect(this.files.get(body.parents[0])?.identity).toBe(identity);
      }
      this.files.set(body.id, { ...body, identity });
      return Response.json({ id: body.id });
    }
    return this.unexpectedRequest(url);
  };
  private unexpectedRequest(url: URL): never {
    this.unexpected.push(`${url.origin}${url.pathname}`);
    throw new Error('Unexpected screenshot Google endpoint; no network fallback');
  }
}
interface GoogleHarness extends Pick<Harness, 'origin' | 'password' | 'db' | 'telemetry' | 'advance' | 'share'> {
  store: GoogleAccountsStore;
  google: ScreenshotGoogle;
}
const googleTest = screenshotTest.extend<{ googleApp: GoogleHarness; envAccountConfigured: boolean }>({
  envAccountConfigured: [false, { option: true }],
  googleApp: async ({ browserName, envAccountConfigured }, use, info) => {
    info.annotations.push({ type: 'boundary', description: `${browserName}: synthetic Google HTTP/OAuth only; no live Google evidence` });
    let offset = 0;
    const clock = () => captureTime.getTime() + offset;
    const db = new UploaderDatabase(':memory:', () => new Date(clock()));
    const key = new Map([[1, Buffer.alloc(32, 47)]]);
    const store = new GoogleAccountsStore(db, new SecretCipher(key, 1), { envAccountConfigured, clock: () => new Date(clock()) });
    const google = new ScreenshotGoogle(db);
    const server = createServer();
    await new Promise<void>((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes); });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = new AuthService({ shares: db, adminPassword: password, sessionPepper: 'screenshots-synthetic-pepper-at-least-32-bytes' });
    // The optional env card is an explicit synthetic adapter/projection, NOT fromEnv().
    const envDrive = envAccountConfigured ? new GoogleDriveAdapter({ type: 'oauth', clientId: 'screenshots-web-client', clientSecret: 'screenshots-fake-client-secret', refreshToken: 'refresh-env' }, { appOrigin: origin, fetch: google.fetch }) : undefined;
    const registry = new DbDriveRegistry(store, envDrive, { appOrigin: origin, fetch: google.fetch });
    const instanceId = 'screenshots-google';
    const oauth = new GoogleOAuthService(store, new GoogleAccountProvisioningService(store, { instanceId, fetch: google.fetch }), { appOrigin: origin, fetch: google.fetch });
    const uploads = new UploadService({ db, driveRegistry: registry, cipher: new SessionCipher(key, 1), instanceId, clock: () => new Date(clock()) });
    const telemetry = new UploadTelemetryStore({ clock });
    const dashboard = new DashboardStore(db, { clock: () => new Date(clock()), telemetry });
    const status = new DriveStatusCache({ registry, shares: db, clock, defaultFolderId: envAccountConfigured ? 'synthetic-env-root' : undefined, defaultAccountId: () => store.getDefaultAccountId() ?? undefined,
      accounts: () => [
        ...(envAccountConfigured ? [{ id: 'env', rootFolderId: 'synthetic-env-root', revision: 'synthetic-env', usable: true }] : []),
        ...store.listAccounts().map(account => {
          const row = store.getAccount(account.id)!;
          return { id: row.id, rootFolderId: row.root_folder_id, revision: row.updated_at, usable: row.status === 'active' };
        }),
      ],
    });
    server.on('request', createApp({ appOrigin: origin, auth, uploads, driveRegistry: registry, telemetry, dashboard, driveStatus: status,
      shareCreation: new ShareCreationService({ store: new ShareCreationStore(db), registry, rootFolderId: envAccountConfigured ? 'synthetic-env-root' : undefined, instanceId }),
      shareAccountChange: new ShareAccountChangeService({ db, registry, rootFolderId: envAccountConfigured ? 'synthetic-env-root' : undefined, instanceId }),
      googleAccounts: { store, oauth, registry, driveStatus: status, fetch: google.fetch,
        envAccount: envAccountConfigured ? () => ({ id: 'env', email: null, displayName: '', status: 'active', isDefault: false, rootFolderId: 'synthetic-env-root', shareCount: db.listShares().filter(share => share.account_id === null).length, quota: null }) : undefined,
      }, staticDir: resolve('dist/web'), isReady: () => status.isReady(),
    }));
    try {
      if (envAccountConfigured) await status.refreshAccount('env');
      await use({ origin, password, db, store, google, telemetry,
        advance: (ms) => { offset += ms; },
        share: (title, slug) => {
          const share = db.createShare({ title, slug, folder_id: `qa-${slug}`, max_file_bytes: 10 * 1024 ** 3 });
          google.files.set(share.folder_id, { id: share.folder_id, name: title, mimeType: 'application/vnd.google-apps.folder', parents: ['synthetic-env-root'], appProperties: {}, identity: 'env' });
          return share;
        },
      });
    } finally {
      await status.close();
      await new Promise<void>((yes, no) => { server.close(error => error ? no(error) : yes()); server.closeAllConnections(); });
      db.close();
      expect(google.unexpected).toEqual([]);
    }
  },
});

screenshotTest.use({ viewport, deviceScaleFactor: 2, colorScheme: 'light', reducedMotion: 'reduce', locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
screenshotTest.skip(process.env.CAPTURE_SCREENSHOTS !== '1', 'README screenshots are opt-in: CAPTURE_SCREENSHOTS=1');

screenshotTest.beforeEach(async ({ page }) => {
  await page.clock.install({ time: captureTime });
});

async function mockGoogleBrowser(page: Page, googleApp: GoogleHarness) {
  // Copy the synthetic OAuth redirect from multi-google.spec.ts, while blocking
  // every other external browser request (no Google consent page or media).
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === googleApp.origin) { await route.continue(); return; }
    if (url.origin === 'https://accounts.google.com' && url.pathname === '/o/oauth2/v2/auth') {
      expect(url.searchParams.get('scope')).toBe(GOOGLE_DRIVE_SCOPE);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      const callback = new URL('/api/admin/google/callback', googleApp.origin);
      callback.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: googleApp.google.identity }).toString();
      await route.fulfill({ status: 302, headers: { Location: callback.href }, body: '' });
    } else {
      googleApp.google.unexpected.push(`browser ${url.origin}${url.pathname}`);
      await route.abort('blockedbyclient');
    }
  });
}

async function capture(page: Page, name: string, fullPage: boolean, cropAfter?: string) {
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.mouse.move(0, 0);
  await mkdir(imageDirectory, { recursive: true });
  // Capture admin pages beyond the viewport, but end activity just after its
  // monitor: keep every requested panel without the unrelated Drive/footer tail.
  const clip = cropAfter ? await page.locator(cropAfter).evaluate((element) => ({ x: 0, y: 0, width: window.innerWidth, height: Math.ceil(element.getBoundingClientRect().bottom + window.scrollY + 32) })) : undefined;
  const options = { path: resolve(imageDirectory, name), fullPage, clip, animations: 'disabled' as const, caret: 'hide' as const };
  let png = await page.screenshot(options);
  // Keep the CSS viewport unchanged; lower raster density only when necessary.
  if (png.byteLength >= maxPngBytes) {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1.5, mobile: false });
      // Playwright's fullPage capture restores its context's original scale, so
      // use the same Chromium screenshot API directly after changing raster density.
      const fallbackClip = clip ?? await page.evaluate((full) => ({ x: full ? 0 : window.scrollX, y: full ? 0 : window.scrollY, width: window.innerWidth, height: full ? document.documentElement.scrollHeight : window.innerHeight }), fullPage);
      const result = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...fallbackClip, scale: 1 } });
      png = Buffer.from(result.data, 'base64');
      await writeFile(options.path, png);
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.detach();
    }
  }
  expect(png.byteLength, `${name}: PNG budget after optional 1.5x fallback`).toBeLessThan(maxPngBytes);
  const dimensions = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
  const description = `docs/images/${name}: ${png.byteLength} bytes, ${dimensions}`;
  test.info().annotations.push({ type: 'screenshot', description });
  console.log(description);
  await test.info().attach(name, { body: png, contentType: 'image/png' });
}

async function enter(page: Page, app: Harness, share: ShareRecord) {
  await page.goto(`${app.origin}/s/${share.slug}`);
  await page.getByLabel('Tên người gửi').fill('Minh Anh');
  await page.getByRole('button', { name: 'Tiếp tục', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Xin chào, Minh Anh.', exact: true })).toBeVisible();
}
async function login(page: Page, app: Pick<Harness, 'origin' | 'password'>) {
  await page.goto(`${app.origin}/admin`);
  await page.getByLabel('Mật khẩu Admin').fill(app.password);
  await page.getByRole('button', { name: 'Đăng nhập Admin', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tạo link mới', exact: true })).toBeVisible();
}
const googlePanel = (page: Page) => page.getByRole('region', { name: 'Tài khoản Google', exact: true });
const googleCard = (page: Page, identity: GoogleIdentity) => googlePanel(page).getByRole('article', { name: googlePeople[identity].email, exact: true });
const accountPicker = (page: Page) => page.getByRole('group', { name: 'Lưu vào tài khoản', exact: true });
async function adminTab(page: Page, name: 'Link chia sẻ' | 'Hoạt động' | 'Tài khoản Google') {
  const nav = page.getByRole('navigation', { name: 'Quản trị', exact: true });
  await expect(nav.getByRole('link')).toHaveCount(3);
  await nav.getByRole('link', { name, exact: true }).click();
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(nav.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
}
async function openGoogle(page: Page, app: GoogleHarness) {
  await mockGoogleBrowser(page, app);
  await login(page, app);
  await adminTab(page, 'Tài khoản Google');
  await expect(page).toHaveURL(`${app.origin}/admin/google`);
  await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
}
async function connectScreenshotAccounts(page: Page, app: GoogleHarness) {
  await openGoogle(page, app);
  const clientJson = JSON.stringify({ web: {
    client_id: 'screenshots-web-client', client_secret: 'screenshots-fake-client-secret',
    redirect_uris: [`${app.origin}/api/admin/google/callback`],
  } });
  await page.getByLabel('Chọn tệp JSON của ứng dụng Web', { exact: true }).setInputFiles({ name: 'ung-dung-web-mau.json', mimeType: 'application/json', buffer: Buffer.from(clientJson) });
  await expect(page.getByRole('textbox', { name: 'Nội dung JSON của ứng dụng Web', exact: true })).toHaveValue(clientJson);
  await page.getByLabel('Mật khẩu quản trị hiện tại', { exact: true }).fill(app.password);
  await page.getByRole('button', { name: 'Lưu cấu hình', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ứng dụng OAuth', exact: true })).toBeVisible();
  await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
  for (const identity of ['minh-anh', 'quoc-bao'] as const) {
    app.google.identity = identity;
    // The add-account tile shares this text; select the toolbar/empty-state button.
    await page.getByRole('button', { name: 'Kết nối tài khoản Google', exact: true }).click();
    await expect(page).toHaveURL(`${app.origin}/admin/google`);
    await expect(googleCard(page, identity)).toContainText('Hoạt động');
    await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
  }
  const primary = app.store.listAccounts().find(account => account.email === googlePeople['minh-anh'].email)!;
  app.store.setDefault(primary.id);
  // Revisit after setup to clear OAuth feedback and render quota for the new revision.
  await page.reload();
  await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
  await page.getByRole('button', { name: `Kiểm tra ${googlePeople['minh-anh'].email}`, exact: true }).click();
  await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
  await expect(googleCard(page, 'minh-anh')).toContainText('Đã dùng 24 GiB / 100 GiB · Còn 76 GiB');
  await page.reload();
  await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
  await expect(googleCard(page, 'minh-anh')).toContainText('★ Mặc định');
  await expect(googleCard(page, 'minh-anh')).toContainText('Đã dùng 24 GiB / 100 GiB · Còn 76 GiB');
}
async function createScreenshotLink(page: Page, app: GoogleHarness) {
  await connectScreenshotAccounts(page, app);
  await adminTab(page, 'Link chia sẻ');
  await expect(accountPicker(page).getByRole('radio')).toHaveCount(2);
  await expect(accountPicker(page).getByRole('radio', { name: googlePeople['minh-anh'].email, exact: true })).toBeChecked();
  await page.getByLabel('Tên link', { exact: true }).fill('Hậu trường buổi chụp');
  await page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true }).click();
  const link = page.locator('.link-list > .link').filter({ has: page.getByRole('heading', { name: 'Hậu trường buổi chụp', exact: true }) });
  await expect(link).toBeVisible();
  await expect(link.locator('.share-account-destination')).toContainText('Lưu vào');
  await expect(link.locator('.share-account-destination').getByText(googlePeople['minh-anh'].email, { exact: true })).toBeVisible();
  // The current UI shows the account email only; folder provenance below is real,
  // but this fixture must not inject the missing “· thư mục” into product markup.
  const share = app.db.listShares()[0];
  expect(app.google.files.get(share.folder_id)?.name).toBe('Hậu trường buổi chụp');
  expect(app.google.files.get(share.folder_id)?.identity).toBe('minh-anh');
  await expect(page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true })).toBeEnabled();
  return link;
}
const row = (page: Page, name: string) => page.locator('.file-row').filter({ hasText: name });
const summary = (page: Page) => page.getByRole('region', { name: 'Tiến độ tổng thể', exact: true });
const overall = (page: Page) => page.getByRole('progressbar', { name: 'Tiến độ tổng thể', exact: true });
const mediaPattern = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=*';
const file = (name: string, mib = 2) => ({ name, mimeType: name.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg', buffer: Buffer.alloc(mib * 1024 ** 2, 1) });

test('README: sender identification', async ({ page, app }) => {
  const share = app.share('Hậu trường buổi chụp', 'hau-truong-buoi-chup');
  await page.goto(`${app.origin}/s/${share.slug}`);
  await expect(page.getByRole('heading', { name: 'Bạn là ai?', exact: true })).toBeVisible();
  await expect(page.locator('.editorial-tiles .tile')).toHaveCount(4);
  await capture(page, 'sender-identify.png', false);
});

test('README: mixed sender queue and intermediate progress, light and dark', async ({ page, app }) => {
  const media = deferred();
  await page.route(mediaPattern, async (route) => {
    const id = new URL(route.request().url()).searchParams.get('upload_id')!;
    const meta = app.metadata.get(id)!;
    if (meta.name === 'anh-can-gui-lai.jpg') {
      await route.fulfill({ status: 400, body: '{}' });
      return;
    }
    if (meta.name === 'video-hau-truong.mp4' && route.request().headers()['content-range']?.startsWith('bytes 0-')) {
      await route.fulfill({ status: 308, headers: { Range: `bytes=0-${8 * 1024 ** 2 - 1}`, 'Access-Control-Allow-Origin': app.origin, 'Access-Control-Expose-Headers': 'Range' }, body: '' });
      return;
    }
    if (meta.name === 'video-hau-truong.mp4' || meta.name === 'anh-chon-loc.jpg') await media.promise;
    await route.fulfill({ status: 200, body: '{}' }).catch(() => { /* A paused XHR was deliberately aborted. */ });
  });
  try {
    await enter(page, app, app.share('Hậu trường buổi chụp', 'hau-truong-buoi-chup'));
    await page.getByRole('button', { name: '1 luồng', exact: true }).click();
    const picker = page.getByLabel('Chọn ảnh và video', { exact: true });
    await picker.setInputFiles(file('khoanh-khac-mo-dau.jpg', 4));
    await expect(row(page, 'khoanh-khac-mo-dau.jpg')).toContainText('Đã lưu vào Drive');
    await picker.setInputFiles(file('anh-chon-loc.jpg'));
    await expect.poll(() => app.metadata.size).toBe(2);
    await page.getByRole('button', { name: 'Tạm dừng anh-chon-loc.jpg', exact: true }).click();
    await expect(row(page, 'anh-chon-loc.jpg')).toContainText('Đã tạm dừng');
    await picker.setInputFiles(file('anh-can-gui-lai.jpg'));
    await expect(row(page, 'anh-can-gui-lai.jpg')).toContainText('Chưa tải lên được');
    app.holdVerification = true;
    await picker.setInputFiles(file('anh-tap-the.jpg', 4));
    await expect(row(page, 'anh-tap-the.jpg')).toContainText('Đang xác minh');
    await page.getByRole('button', { name: '2 luồng', exact: true }).click();
    await picker.setInputFiles([file('video-hau-truong.mp4', 10), file('anh-san-khau.jpg')]);
    await expect(row(page, 'video-hau-truong.mp4')).toContainText('Đang tải lên');
    await expect(page.getByRole('progressbar', { name: 'Tiến trình video-hau-truong.mp4', exact: true })).toHaveAttribute('aria-valuenow', '80');
    // A held verification and a held second video chunk own both worker slots.
    await expect(row(page, 'anh-san-khau.jpg')).toContainText('Đang chờ');
    await expect(summary(page).getByLabel('Số file theo trạng thái')).toHaveText(/Đã lưu: 1.*Đang tải: 2.*Lỗi: 1.*Đang chờ: 1.*Tạm dừng: 1/u);
    const percent = Number(await overall(page).getAttribute('aria-valuenow'));
    expect(percent).toBeGreaterThan(20);
    expect(percent).toBeLessThan(90);
    await page.clock.pauseAt(new Date(captureTime.getTime() + 60_000));
    // Browser-style zoom frames the existing tall summary + all six queue rows
    // in one 1280x800 viewport. No DOM content, application layout rules or state is replaced.
    await page.evaluate(() => { document.documentElement.style.zoom = '0.58'; });
    await page.evaluate(() => {
      const top = document.querySelector('.batch-summary')!.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, top - 16);
    });
    await expect(summary(page)).toBeInViewport({ ratio: 1 });
    await expect(row(page, 'anh-san-khau.jpg')).toBeInViewport({ ratio: 1 });
    await capture(page, 'sender-upload.png', false);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('.app')).toHaveCSS('background-color', 'rgb(17, 20, 18)');
    await expect(overall(page)).toHaveAttribute('aria-valuenow', String(percent));
    await capture(page, 'sender-upload-dark.png', false);
  } finally { media.release(); app.verification.release(); }
});

function seedUpload(app: Pick<Harness, 'db'>, share: ShareRecord, sender: { name: string; id: string }, name: string, mib: number, state: 'completed' | 'ready' | 'failed' = 'completed'): UploadRecord {
  let upload = app.db.createUpload({ share_id: share.id, sender_id: sender.id, idempotency_key: randomUUID(), drive_file_id: `seed-${randomUUID()}`, uploader_name: sender.name, file_name: name, file_size: mib * 1024 ** 2, mime_type: name.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg' });
  upload = app.db.updateUpload(upload.id, 'allocating', 'initiating')!;
  upload = app.db.updateUpload(upload.id, 'initiating', 'ready')!;
  if (state === 'failed') upload = app.db.updateUpload(upload.id, 'ready', 'failed', { last_error_code: 'UPLOAD_MISMATCH' })!;
  if (state === 'completed') {
    upload = app.db.updateUpload(upload.id, 'ready', 'verifying')!;
    upload = app.db.updateUpload(upload.id, 'verifying', 'completed')!;
  }
  return upload;
}

googleTest.describe('README: env-only admin', () => {
  googleTest.use({ envAccountConfigured: true });
  googleTest('README: named links and populated activity, light and dark', async ({ page, googleApp: app }) => {
    const backstage = app.share('Hậu trường buổi chụp', 'hau-truong-buoi-chup');
    app.advance(1000);
    const launch = app.share('Sự kiện ra mắt', 'su-kien-ra-mat');
    app.db.updateShare(launch.id, { passcode_hash: await hashPin('2468') });
    app.advance(1000);
    const team = app.share('Ảnh team-building', 'anh-team-building');
    const minhAnh = { name: 'Minh Anh', id: '00000000-0000-4000-8000-000000000001' };
    const quocBao = { name: 'Quốc Bảo', id: '00000000-0000-4000-8000-000000000002' };
    for (let index = 1; index <= 8; index++) seedUpload(app, backstage, minhAnh, `hau-truong-${String(index).padStart(2, '0')}.jpg`, 6);
    seedUpload(app, backstage, minhAnh, 'nhat-ky-buoi-chup.mp4', 240);
    for (let index = 1; index <= 6; index++) seedUpload(app, launch, quocBao, `su-kien-${String(index).padStart(2, '0')}.jpg`, 8);
    seedUpload(app, team, quocBao, 'team-building.mp4', 180);
    seedUpload(app, launch, quocBao, 'san-khau-can-gui-lai.jpg', 8, 'failed');
    app.db.updateShare(team.id, { expires_at: '2026-11-03T16:00:00.000Z' });
    const active = seedUpload(app, backstage, minhAnh, 'video-hau-truong.mp4', 160, 'ready');
    const paused = seedUpload(app, launch, quocBao, 'anh-san-khau.jpg', 8, 'ready');
    const verifying = seedUpload(app, backstage, minhAnh, 'anh-tap-the.jpg', 12, 'ready');
    app.db.updateUpload(verifying.id, 'ready', 'verifying');
    // Seed only the in-memory telemetry store; observations never claim verification.
    for (const [upload, bytes, phase] of [
      [active, 96 * 1024 ** 2, 'uploading'], [paused, 2 * 1024 ** 2, 'paused'], [verifying, 12 * 1024 ** 2, 'verifying'],
    ] as const) expect(app.telemetry.record(upload, { sequence: 1, observedBytes: bytes, phase }).accepted).toBe(true);
    await page.clock.setFixedTime(new Date(captureTime.getTime() + 2000));
    await mockGoogleBrowser(page, app);
    await login(page, app);
    expect(app.store.listAccounts()).toEqual([]);
    await expect(accountPicker(page).getByRole('radio')).toHaveCount(1);
    await expect(accountPicker(page).getByRole('radio', { name: googlePeople.env.email, exact: true })).toBeChecked();
    await expect(page.locator('.link-list > .link')).toHaveCount(3);
    await expect(page.locator('.link-list')).toContainText('Có mã PIN');
    await expect(page.locator('.link-list')).toContainText('Đã hết hạn');
    for (const share of [backstage, launch, team]) {
      const destination = page.locator('.link-list > .link').filter({ has: page.getByRole('heading', { name: share.title, exact: true }) }).locator('.share-account-destination');
      await expect(destination).toContainText('Lưu vào');
      await expect(destination.getByText(googlePeople.env.email, { exact: true })).toBeVisible();
    }
    await capture(page, 'admin-links.png', true);
    await adminTab(page, 'Hoạt động');
    await expect(page).toHaveURL(`${app.origin}/admin/activity`);
    const stat = (label: string) => page.locator('.admin-stats > div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd');
    await expect(stat('Tổng file')).toHaveText('16');
    await expect(stat('Ảnh')).toHaveText('14');
    await expect(stat('Video')).toHaveText('2');
    await expect(stat('Nhóm người gửi')).toHaveText('2');
    await expect(page.getByRole('region', { name: 'Bảng người upload', exact: true }).locator('tbody tr')).toHaveCount(2);
    const monitor = page.getByRole('region', { name: 'Bảng giám sát upload', exact: true });
    await expect(monitor.locator('tbody tr')).toHaveCount(3);
    await expect(monitor.getByRole('progressbar', { name: 'Tiến trình video-hau-truong.mp4', exact: true })).toHaveAttribute('value', '60');
    await expect(page.locator('.admin-drive-state')).toContainText('Có quyền truy cập thư mục', { timeout: 15_000 });
    await page.clock.pauseAt(new Date(captureTime.getTime() + 60_000));
    await page.evaluate(() => window.scrollTo(0, 0));
    await capture(page, 'admin-activity.png', true, '.admin-panel:has(#monitor-heading)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('.app')).toHaveCSS('background-color', 'rgb(17, 20, 18)');
    await capture(page, 'admin-activity-dark.png', true, '.admin-panel:has(#monitor-heading)');
  });
});

googleTest('README: Google first-run setup with JSON file', async ({ page, googleApp }) => {
  await openGoogle(page, googleApp);
  const panel = googlePanel(page);
  await expect(page.getByRole('list', { name: 'Quy trình thiết lập Google Drive', exact: true }).getByRole('listitem')).toHaveCount(3);
  await expect(page.getByRole('heading', { name: 'Lưu ứng dụng Web', exact: true })).toBeVisible();
  await expect(panel.getByText('Bước 4 · Trong Gather', { exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Tệp JSON', exact: true })).toBeChecked();
  await expect(page.getByRole('textbox', { name: 'Nội dung JSON của ứng dụng Web', exact: true })).toBeEmpty();
  await expect(page.getByLabel('Mật khẩu quản trị hiện tại', { exact: true })).toBeEmpty();
  await expect(page.getByRole('heading', { name: 'Chưa có tài khoản Google', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Kết nối tài khoản Google', exact: true })).toBeDisabled();
  expect(googleApp.store.getClient()).toBeUndefined();
  expect(googleApp.store.listAccounts()).toEqual([]);
  await capture(page, 'google-setup.png', true);
});

googleTest.describe('README: Google configured accounts', () => {
  googleTest.use({ envAccountConfigured: true });
  googleTest('README: Google accounts with quota and reauthorization, light and dark', async ({ page, googleApp }) => {
    await connectScreenshotAccounts(page, googleApp);
    const secondary = googleApp.store.listAccounts().find(account => account.email === googlePeople['quoc-bao'].email)!;
    expect(googleApp.store.markNeedsReauth(secondary.id, googleApp.store.getAccount(secondary.id)!.updated_at)).toBe(true);
    await page.reload();
    await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
    await expect(googlePanel(page).getByRole('article')).toHaveCount(3);
    await expect(googleCard(page, 'minh-anh')).toContainText('★ Mặc định');
    await expect(googleCard(page, 'minh-anh')).toContainText('Hoạt động');
    await expect(googleCard(page, 'minh-anh')).toContainText('Đã dùng 24 GiB / 100 GiB · Còn 76 GiB');
    await expect(googleCard(page, 'quoc-bao')).toContainText('Cần cấp quyền lại');
    await expect(googleCard(page, 'quoc-bao').getByRole('button', { name: `Kết nối lại ${googlePeople['quoc-bao'].email}`, exact: true })).toBeEnabled();
    await expect(googleCard(page, 'env')).toContainText('Biến môi trường');
    await expect(googleCard(page, 'env')).toContainText('Đã dùng 20 GiB / 100 GiB · Còn 80 GiB');
    const oauth = page.getByRole('complementary', { name: 'Ứng dụng OAuth', exact: true });
    await expect(oauth).toContainText('Đã cấu hình');
    await expect(oauth).toContainText('Trang quản trị, đã mã hóa');
    const accountsBounds = await page.locator('.gs-account-section').boundingBox();
    const oauthBounds = await oauth.boundingBox();
    expect(accountsBounds).not.toBeNull();
    expect(oauthBounds).not.toBeNull();
    expect(oauthBounds!.x).toBeGreaterThanOrEqual(accountsBounds!.x + accountsBounds!.width);
    await capture(page, 'google-accounts.png', true);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('.app')).toHaveCSS('background-color', 'rgb(17, 20, 18)');
    await expect(googlePanel(page)).toHaveAttribute('aria-busy', 'false');
    await capture(page, 'google-accounts-dark.png', true);
  });
});

googleTest('README: Google account selection when creating a link', async ({ page, googleApp }) => {
  await createScreenshotLink(page, googleApp);
  await page.getByLabel('Tên link', { exact: true }).fill('Sự kiện ra mắt');
  await accountPicker(page).getByRole('radio', { name: googlePeople['quoc-bao'].email, exact: true }).check();
  await expect(accountPicker(page).getByRole('radio', { name: googlePeople['quoc-bao'].email, exact: true })).toBeChecked();
  await expect(accountPicker(page).getByRole('radio', { name: googlePeople['minh-anh'].email, exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Tạo link chia sẻ', exact: true })).toBeEnabled();
  await capture(page, 'admin-link-account.png', true);
});

googleTest('README: Google switch-account dialog for a link', async ({ page, googleApp }) => {
  const link = await createScreenshotLink(page, googleApp);
  await link.getByRole('button', { name: 'Chuyển tài khoản cho link Hậu trường buổi chụp', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Chuyển tài khoản cho “Hậu trường buổi chụp”', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-busy', 'false');
  await expect(dialog.locator('.admin-dialog-description .google-account-identity')).toContainText(googlePeople['minh-anh'].email);
  await expect(dialog.getByRole('group', { name: 'File mới sẽ vào', exact: true }).getByRole('radio', { name: googlePeople['quoc-bao'].email, exact: true })).toBeChecked();
  await expect(dialog).toContainText(`File mới sẽ vào thư mục được tạo trong Gather Uploads của ${googlePeople['quoc-bao'].email}.`);
  await expect(dialog).toContainText('File cũ vẫn ở tài khoản cũ, không bị di chuyển hoặc xóa.');
  await expect(dialog.getByRole('button', { name: 'Chuyển tài khoản', exact: true })).toBeEnabled();
  await capture(page, 'admin-switch-account.png', false);
});

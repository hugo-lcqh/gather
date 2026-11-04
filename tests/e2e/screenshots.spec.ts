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
import { DriveStatusCache } from '../../server/drive-status.js';
import { DashboardStore } from '../../server/dashboard-store.js';
import { GoogleDriveError } from '../../server/google.js';
import type { UploadMetadata } from '../../server/google.js';
import { SessionCipher } from '../../server/upload-store.js';
import { UploadService } from '../../server/uploads.js';
import { UploadTelemetryStore } from '../../server/upload-telemetry.js';

// Opt-in documentation assets, never golden-image assertions in the ordinary E2E run.
// Build dist/web first. Run: CAPTURE_SCREENSHOTS=1 npm run test:e2e -- tests/e2e/screenshots.spec.ts
const captureTime = new Date('2026-11-04T09:42:00.000Z');
const viewport = { width: 1280, height: 800 };
const imageDirectory = resolve('docs/images');
const maxPngBytes = 600_000;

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
const test = base.extend<{ app: Harness }>({
  app: async ({ browserName }, use) => {
    test.info().annotations.push({ type: 'browser', description: browserName });
    let offset = 0;
    const clock = () => captureTime.getTime() + offset;
    const db = new UploaderDatabase(':memory:', () => new Date(clock()));
    const metadata = new Map<string, UploadMetadata>();
    const verification = deferred();
    const verifying = new Set<string>();
    const password = 'screenshots-synthetic-password-only';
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
    try { await use(app); }
    finally {
      verification.release();
      await driveStatus.close();
      await new Promise<void>((yes, no) => { server.close((error) => error ? no(error) : yes()); server.closeAllConnections(); });
      db.close();
    }
  },
});

test.use({ viewport, deviceScaleFactor: 2, colorScheme: 'light', reducedMotion: 'reduce', locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh' });
test.skip(process.env.CAPTURE_SCREENSHOTS !== '1', 'README screenshots are opt-in: CAPTURE_SCREENSHOTS=1');

test.beforeEach(async ({ page, app }) => {
  await page.clock.install({ time: captureTime });
  // No real credentials, external media, Google traffic, or other external requests.
  await page.route('**/*', async (route) => {
    if (new URL(route.request().url()).origin === app.origin) await route.continue();
    else await route.abort('blockedbyclient');
  });
});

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
async function login(page: Page, app: Harness) {
  await page.goto(`${app.origin}/admin`);
  await page.getByLabel('Mật khẩu Admin').fill(app.password);
  await page.getByRole('button', { name: 'Đăng nhập Admin', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tạo link mới', exact: true })).toBeVisible();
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

function seedUpload(app: Harness, share: ShareRecord, sender: { name: string; id: string }, name: string, mib: number, state: 'completed' | 'ready' | 'failed' = 'completed'): UploadRecord {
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

test('README: named links and populated activity, light and dark', async ({ page, app }) => {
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
  await login(page, app);
  await expect(page.locator('.link-list > .link')).toHaveCount(3);
  await expect(page.locator('.link-list')).toContainText('Có mã PIN');
  await expect(page.locator('.link-list')).toContainText('Đã hết hạn');
  await capture(page, 'admin-links.png', true);
  await page.getByRole('link', { name: 'Hoạt động', exact: true }).click();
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

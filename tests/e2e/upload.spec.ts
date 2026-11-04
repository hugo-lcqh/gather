import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../server/app.js';
import { AuthService, hashPin } from '../../server/auth.js';
import { UploaderDatabase } from '../../server/db.js';
import { ShareCreationStore } from '../../server/share-creation-store.js';
import { ShareCreationService } from '../../server/share-creation.js';
import { SessionCipher } from '../../server/upload-store.js';
import { UploadService } from '../../server/uploads.js';
import type { UploadMetadata } from '../../server/google.js';

interface TestServerContext {
  server: Server;
  origin: string;
  db: UploaderDatabase;
  cleanup: () => void;
  adminPassword: string;
}

async function startE2ETestServer(): Promise<TestServerContext> {
  const adminPassword = 'admin-e2e-secure-password';
  const dbDir = mkdtempSync(join(tmpdir(), 'gdrive-e2e-upload-'));
  const dbPath = join(dbDir, 'test.db');
  const db = new UploaderDatabase(dbPath);
  const webDir = mkdtempSync(join(tmpdir(), 'gdrive-e2e-web-'));
  cpSync(resolve('dist/web'), webDir, { recursive: true });
  const staticDir = webDir;

  const encryptionKey = Buffer.alloc(32, 7);
  const cipher = new SessionCipher(new Map([[1, encryptionKey]]), 1);

  const mockDrive = {
    checkFolderAccess: async (folderId: string) => ({
      folderId,
      ownerPermissionId: 'test-owner-perm-id',
      storageQuota: {},
    }),
    generateFileId: async () => `drive-file-${randomUUID()}`,
    createFolder: async () => {
      throw new Error('Manual share creation must not create a Drive folder');
    },
    createResumableUploadSession: async (meta: UploadMetadata) => ({
      fileId: meta.fileId,
      uploadUrl: `https://www.googleapis.com/upload/drive/v3/files?upload_id=mock-upload-${randomUUID()}&uploadType=resumable`,
    }),
    verifyFile: async (meta: UploadMetadata) => ({
      id: meta.fileId,
      name: meta.name,
      mimeType: meta.mimeType,
      size: String(meta.sizeBytes),
      parents: [meta.folderId],
      owners: [{ permissionId: 'test-owner-perm-id' }],
      trashed: false,
      appProperties: {
        uploaderUploadId: meta.uploadId,
        uploaderInstanceId: meta.instanceId,
      },
    }),
  };

  const auth = new AuthService({
    shares: db,
    adminPassword,
    sessionPepper: 'test-session-pepper-32bytes-min-len',
  });

  const uploads = new UploadService({
    db,
    drive: mockDrive,
    cipher,
    instanceId: 'e2e-instance',
  });
  const shareCreation = new ShareCreationService({
    store: new ShareCreationStore(db),
    drive: mockDrive,
    rootFolderId: 'mock-drive-root-folder-id',
    instanceId: 'e2e-instance',
  });

  // Acquire ephemeral free port
  const freePort = await new Promise<number>((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });

  const origin = `http://127.0.0.1:${freePort}`;
  const app = createApp({
    appOrigin: origin,
    auth,
    uploads,
    shareCreation,
    staticDir,
    isReady: () => true,
  });

  const superRes = await request(app).get('/admin');
  console.log('SUPERTEST GET /admin STATUS:', superRes.status, superRes.text?.slice(0, 200));

  const server = app.listen(freePort, '127.0.0.1');
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('listening', () => resolveListen());
    server.once('error', (err) => rejectListen(err));
  });

  return {
    server,
    origin,
    db,
    adminPassword,
    cleanup: () => {
      server.close();
      db.close();
      rmSync(dbDir, { recursive: true, force: true });
      rmSync(webDir, { recursive: true, force: true });
    },
  };
}

test.describe('E2E Upload Workflow', () => {
  let context: TestServerContext;

  test.beforeAll(async () => {
    context = await startE2ETestServer();
  });

  test.afterAll(() => {
    context.cleanup();
  });

  test.beforeEach(async ({ page }) => {
    // Intercept Google Drive resumable upload calls in the browser network layer
    await page.route('https://www.googleapis.com/upload/drive/v3/files?upload_id=*', async (route) => {
      const req = route.request();
      const contentRange = req.headers()['content-range'] || '';

      if (contentRange.startsWith('bytes */')) {
        // Range query
        await route.fulfill({
          status: 308,
          headers: { Range: 'bytes=0-0' },
        });
      } else {
        // Upload chunk / complete
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            id: `google-file-${randomUUID()}`,
            name: 'uploaded-asset',
            mimeType: 'image/jpeg',
            size: '1024',
          }),
        });
      }
    });
  });

  test('Luồng Admin: Đăng nhập sai và đúng, tạo link chia sẻ có mã PIN', async ({ page }) => {
    const debugFetch = await fetch(`${context.origin}/debug-test`);
    console.log('DEBUG FETCH STATUS:', debugFetch.status, (await debugFetch.text()).slice(0, 200));
    const directFetch = await fetch(`${context.origin}/admin`);
    console.log('DIRECT FETCH STATUS:', directFetch.status, (await directFetch.text()).slice(0, 200));
    const res = await page.goto(`${context.origin}/admin`);
    console.log('DEBUG GOTO:', res?.status(), await res?.text());

    // Verify admin login form
    await expect(page.getByRole('heading', { name: 'Không gian của nhóm.' })).toBeVisible();
    const passwordInput = page.getByLabel('Mật khẩu Admin');
    const submitButton = page.getByRole('button', { name: 'Đăng nhập Admin' });

    // Login with wrong password
    await passwordInput.fill('wrong-password');
    await submitButton.click();
    await expect(page.getByRole('alert')).toContainText('Không thể xác thực');

    // Login with correct password
    await passwordInput.fill(context.adminPassword);
    await submitButton.click();

    // Verify Admin Dashboard
    await expect(page.getByRole('heading', { name: 'Link chia sẻ' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Tạo link mới' })).toBeVisible();

    // Fill Create Share Form
    await page.getByLabel('Tên link').fill('Album Hậu Trường MV 2026');
    await page.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công', exact: true }).click();
    await page.getByLabel('Google Drive Folder ID / URL').fill('mock-drive-folder-id-for-testing');
    await page.getByPlaceholder('Ít nhất 4 ký tự').fill('4321');
    await page.getByLabel('Hạn mức mỗi file (GB)').fill('3');

    await page.getByRole('button', { name: 'Tạo link chia sẻ' }).click();

    // Feedback message
    await expect(page.getByText('Đã tạo link chia sẻ. Sao chép link để gửi cho nhóm.')).toBeVisible();

    // Check share card in list
    const shareItem = page.locator('.share-list li').filter({ hasText: 'Album Hậu Trường MV 2026' });
    await expect(shareItem).toBeVisible();
    await expect(shareItem).toContainText('Có mã PIN');
    await expect(shareItem).toContainText('3 GiB / file');
  });

  test('Luồng Thành viên: Mở link có PIN, xác thực thất bại và thành công', async ({ page }) => {
    // Seed a protected share directly in DB
    const share = context.db.createShare({
      title: 'Dự Án Lookbook Xuân Hè',
      folder_id: 'mock-drive-folder-id-for-testing',
      slug: 'lookbook-xuan-he',
      passcode_hash: await hashPin('7890'),
      max_file_bytes: 2 * 1024 * 1024 * 1024,
    });

    await page.goto(`${context.origin}/s/${share.slug}`);

    // Verify Member Landing
    await expect(page.getByRole('heading', { name: 'Gửi những điều' })).toBeVisible();
    await expect(page.getByText('Dự Án Lookbook Xuân Hè')).toBeVisible();

    const nameInput = page.getByLabel('Tên người gửi');
    const pinInput = page.getByLabel('Mã PIN');
    const continueBtn = page.getByRole('button', { name: 'Tiếp tục' });

    // Step 1: Wrong PIN
    await nameInput.fill('Nguyễn Thu Hà');
    await pinInput.fill('0000');
    await continueBtn.click();
    await expect(page.getByRole('alert')).toContainText('Không thể xác thực');

    // Step 2: Correct PIN
    await pinInput.fill('7890');
    await continueBtn.click();

    // Verify Member Workspace
    await expect(page.getByRole('heading', { name: 'Xin chào, Nguyễn Thu Hà.' })).toBeVisible();
    await expect(page.getByText('Thả file vào đây')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Chọn ảnh & video' })).toBeVisible();
  });

  test('Luồng Thành viên: Kéo thả file (Drag & Drop) và hoàn tất tải lên', async ({ page }) => {
    const share = context.db.createShare({
      title: 'Chụp Ngoại Cảnh Đợt 1',
      folder_id: 'mock-drive-folder-id-for-testing',
      slug: 'ngoai-canh-1',
      passcode_hash: null,
      max_file_bytes: 1024 * 1024 * 1024,
    });

    await page.goto(`${context.origin}/s/${share.slug}`);

    // Enter sender name (no PIN needed)
    await page.getByLabel('Tên người gửi').fill('Trần Bảo Long');
    await page.getByRole('button', { name: 'Tiếp tục' }).click();
    await expect(page.getByRole('heading', { name: 'Xin chào, Trần Bảo Long.' })).toBeVisible();

    // Trigger Drag and Drop
    await page.evaluate(() => {
      const dropzone = document.querySelector('.dropzone');
      if (!dropzone) throw new Error('Dropzone element not found');

      const dt = new DataTransfer();
      const mockFile = new File(['mock content image data'], 'photo-model-01.jpg', {
        type: 'image/jpeg',
      });
      dt.items.add(mockFile);

      dropzone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      dropzone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });

    // Check file in queue
    const fileRow = page.locator('.file-row').filter({ hasText: 'photo-model-01.jpg' });
    await expect(fileRow).toBeVisible();

    // Wait for upload completion: state transition to succeeded
    await expect(fileRow.getByText('Đã lưu vào Drive', { exact: false })).toBeVisible();
    await expect(fileRow.getByRole('progressbar', { includeHidden: true })).toHaveAttribute('aria-valuenow', '100');
    await expect(fileRow.getByRole('progressbar', { includeHidden: true })).toBeHidden();
  });

  test('Luồng Thành viên: Chọn file qua picker và kiểm tra điều khiển Hủy', async ({ page }) => {
    const share = context.db.createShare({
      title: 'Bộ Video Hậu Trường',
      folder_id: 'mock-drive-folder-id-for-testing',
      slug: 'video-hau-truong',
      passcode_hash: null,
      max_file_bytes: 2 * 1024 * 1024 * 1024,
    });

    await page.goto(`${context.origin}/s/${share.slug}`);
    await page.getByLabel('Tên người gửi').fill('Hoàng Yến');
    await page.getByRole('button', { name: 'Tiếp tục' }).click();

    // Select file via hidden input
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: 'scene-01-take-02.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.from('mock video bytes content'),
    });

    const fileRow = page.locator('.file-row').filter({ hasText: 'scene-01-take-02.mp4' });
    await expect(fileRow).toBeVisible();

    // Wait for success
    await expect(fileRow.getByText('Đã lưu vào Drive', { exact: false })).toBeVisible();

    // Remove finished item from UI list
    const removeBtn = fileRow.getByRole('button', { name: /Bỏ khỏi danh sách/u });
    await removeBtn.click();
    await expect(page.locator('.file-row')).toHaveCount(0);
  });

  test('Xử lý ca biên: Link không tồn tại hiển thị thông báo an toàn', async ({ page }) => {
    await page.goto(`${context.origin}/s/slug-khong-ton-tai-xyz`);
    await expect(page.getByRole('alert')).toContainText('Link này không còn khả dụng');
  });
});

import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App, { parseDriveFolder } from '../web/App';
import { AdminDashboard } from '../web/AdminDashboard';
import { UploadWorkspace } from '../web/UploadWorkspace';
import { ApiClient, ApiError } from '../web/api';
import { UploadMachine } from '../web/upload-machine';
import type { UploadMachineOptions } from '../web/upload-machine';
import type { AdminShareDto, UploadDto } from '../shared/contracts';

const share: AdminShareDto = { id: 'share-1', slug: 'studio', title: 'Studio tháng mười', folderId: 'folder_123', maxFileBytes: 1024 ** 3, active: true, requiresPasscode: true, expiresAt: null, createdAt: '2026-01-01T00:00:00Z' };
const photo = (name = 'portrait.jpg', type = 'image/jpeg') => new File(['image bytes'], name, { type });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}
function apiFixture() {
  const api = new ApiClient();
  vi.spyOn(api, 'reportUploadProgress').mockResolvedValue({ accepted: true, receivedAt: '2026-01-01T00:00:00Z' });
  vi.spyOn(api, 'getShare').mockResolvedValue(share);
  vi.spyOn(api, 'unlockShare').mockResolvedValue({ csrfToken: 'test-only' });
  vi.spyOn(api, 'authSession').mockRejectedValue(new ApiError('AUTH_REQUIRED', 401, false));
  vi.spyOn(api, 'login').mockResolvedValue({ role: 'admin', csrfToken: 'test-only' });
  vi.spyOn(api, 'logout').mockResolvedValue();
  vi.spyOn(api, 'listShares').mockResolvedValue({ shares: [share] });
  vi.spyOn(api, 'getGoogleClient').mockResolvedValue({ configured: false, source: null, clientIdHint: null, redirectUri: 'https://gather.example/api/admin/google/callback' });
  vi.spyOn(api, 'listGoogleAccounts').mockResolvedValue({ accounts: [{ id: 'env', email: 'env@example.com', displayName: 'Drive từ env', status: 'active', isDefault: true, rootFolderId: 'root', shareCount: 1, quota: null }] });
  vi.spyOn(api, 'createShare').mockResolvedValue({ ...share, id: 'share-2', title: 'Buổi chụp mới', slug: 'new-studio' });
  vi.spyOn(api, 'getAnalytics').mockRejectedValue(new ApiError('DRIVE_UNAVAILABLE', 503, true));
  vi.spyOn(api, 'listUploaders').mockResolvedValue({ generatedAt: '', uploaders: [], nextCursor: null });
  vi.spyOn(api, 'listAdminUploads').mockResolvedValue({ generatedAt: '', uploads: [], nextCursor: null });
  vi.spyOn(api, 'getDriveStatus').mockResolvedValue({ generatedAt: '', scope: 'default', shareId: null, state: 'unknown', checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null });
  return api;
}
let revoke: ReturnType<typeof vi.fn>;
beforeEach(() => {
  localStorage.clear();
  let sequence = 0;
  revoke = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => `blob:test-${++sequence}`) });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });
async function enterMember() {
  fireEvent.change(await screen.findByLabelText('Tên người gửi'), { target: { value: 'Minh Anh' } });
  const pin = screen.queryByLabelText('Mã PIN');
  if (pin) fireEvent.change(pin, { target: { value: '1234' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
  await screen.findByRole('button', { name: 'Chọn ảnh & video' });
}
async function loginAdmin() {
  fireEvent.change(await screen.findByLabelText('Mật khẩu Admin'), { target: { value: 'admin password fixture' } });
  fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập Admin' }));
  await screen.findByRole('heading', { name: 'Link chia sẻ' });
}

describe('member upload view', () => {
  it('requires sender and PIN, then exposes an accessible multiple-file picker', async () => {
    const api = apiFixture();
    render(<App api={api} path="/s/studio" />);
    expect(await screen.findByLabelText('Tên người gửi')).toBeRequired();
    expect(screen.getByLabelText('Mã PIN')).toBeRequired();
    expect(screen.getByRole('button', { name: 'Tiếp tục' })).toBeDisabled();
    await enterMember();
    expect(api.unlockShare).toHaveBeenCalledWith('studio', '1234');
    expect(screen.getByLabelText('Chọn ảnh và video')).toHaveAttribute('multiple');
    expect(screen.getByText('Giữ tab này mở đến khi hoàn tất.', { exact: false })).toBeInTheDocument();
  });
  it('supports a share without a PIN and shows safe unlock errors without leaking details', async () => {
    const api = apiFixture();
    vi.mocked(api.getShare).mockResolvedValue({ ...share, requiresPasscode: false });
    vi.mocked(api.unlockShare).mockRejectedValueOnce(new Error('secret capability must never render'));
    render(<App api={api} path="/s/studio" />);
    fireEvent.change(await screen.findByLabelText('Tên người gửi'), { target: { value: 'An' } });
    expect(screen.queryByLabelText('Mã PIN')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Kiểm tra kết nối');
    expect(screen.queryByText('secret capability must never render')).not.toBeInTheDocument();
    await enterMember();
    expect(api.unlockShare).toHaveBeenLastCalledWith('studio', '');
  });
  it('renders real queue progress, pause/resume/cancel controls and disposes on unmount', async () => {
    const api = apiFixture();
    const creation = deferred<Awaited<ReturnType<ApiClient['createMemberUpload']>>>();
    vi.spyOn(api, 'createMemberUpload').mockImplementation(() => creation.promise);
    let machine!: UploadMachine;
    const factory = (options: UploadMachineOptions) => { machine = new UploadMachine(options); return machine; };
    const view = render(<StrictMode><App api={api} path="/s/studio" createMachine={factory} /></StrictMode>);
    await enterMember();
    const dispose = vi.spyOn(machine, 'dispose');
    fireEvent.change(screen.getByLabelText('Chọn ảnh và video'), { target: { files: [photo(), photo('second.jpg')] } });
    expect(await screen.findByText('portrait.jpg')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Tiến trình portrait.jpg' })).toHaveAttribute('aria-valuenow', '0');
    expect(screen.getByAltText('Xem trước portrait.jpg')).toHaveAttribute('src', expect.stringContaining('blob:'));
    fireEvent.click(screen.getByRole('button', { name: 'Tạm dừng portrait.jpg' }));
    expect(screen.getByRole('button', { name: 'Tiếp tục portrait.jpg' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục portrait.jpg' }));
    expect(screen.getByRole('button', { name: 'Tạm dừng portrait.jpg' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hủy portrait.jpg' }));
    expect(screen.getByText('Đang đối soát yêu cầu hủy')).toBeInTheDocument();
    view.unmount();
    expect(dispose).toHaveBeenCalledOnce();
    const urls = vi.mocked(URL.createObjectURL).mock.results.map((result) => result.value);
    expect(revoke.mock.calls.map((call) => call[0]).sort()).toEqual(urls.sort());
  });
  it('only displays 100% after verification and releases previews on removal', async () => {
    const api = apiFixture();
    const verification = deferred<UploadDto>();
    vi.spyOn(api, 'createMemberUpload').mockResolvedValue({ id: 'upload-1', state: 'ready', uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test', chunkSizeBytes: 262144, leaseExpiresAt: '2099-01-01T00:00:00Z' });
    vi.spyOn(api, 'completeUpload').mockImplementation(() => verification.promise);
    const factory = (options: UploadMachineOptions) => new UploadMachine({ ...options, transport: { putChunk: async (request) => ({ complete: true, offset: request.total }), query: async () => ({ complete: false, offset: 0 }) } });
    render(<App api={api} path="/s/studio" createMachine={factory} />);
    await enterMember();
    fireEvent.change(screen.getByLabelText('Chọn ảnh và video'), { target: { files: [photo()] } });
    await waitFor(() => expect(screen.getByRole('progressbar', { name: 'Tiến trình portrait.jpg' })).toHaveAttribute('aria-valuenow', '99'));
    expect(screen.getByText('Đang xác minh · 99%')).toBeInTheDocument();
    await act(async () => { verification.resolve({ id: 'upload-1', state: 'completed', name: 'portrait.jpg', mimeType: 'image/jpeg', sizeBytes: 11, googleOffset: 11, createdAt: '', completedAt: '', lastErrorCode: null }); });
    expect(screen.getByRole('progressbar', { name: 'Tiến trình portrait.jpg' })).toHaveAttribute('aria-valuenow', '100');
    expect(screen.queryByRole('button', { name: 'Hủy portrait.jpg' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ khỏi danh sách portrait.jpg' }));
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:test-1');
  });
  it('accepts drag and drop, warns about duplicates and handles codec failures safely', async () => {
    const api = apiFixture();
    vi.spyOn(api, 'createMemberUpload').mockImplementation(() => new Promise(() => {}));
    render(<App api={api} path="/s/studio" />); await enterMember();
    const file = photo();
    fireEvent.drop(screen.getByText('Thả file vào đây').parentElement!, { dataTransfer: { files: [file, file, photo('clip.mp4', 'video/mp4')] } });
    expect(await screen.findByText('Có file trùng', { exact: false })).toBeInTheDocument();
    const video = screen.getByLabelText('Xem trước clip.mp4');
    expect(video).toHaveAttribute('preload', 'metadata'); expect(video).not.toHaveAttribute('autoplay');
    fireEvent.error(video);
    expect(revoke).toHaveBeenCalledWith('blob:test-3');
    expect(screen.queryByLabelText('Xem trước clip.mp4')).not.toBeInTheDocument();
  });
  it('keeps a failed upload independently retryable', async () => {
    const api = apiFixture();
    const pending = deferred<Awaited<ReturnType<ApiClient['createMemberUpload']>>>();
    const create = vi.spyOn(api, 'createMemberUpload').mockRejectedValueOnce(new ApiError('DRIVE_QUOTA_EXCEEDED', 403, false)).mockImplementation(() => pending.promise);
    render(<App api={api} path="/s/studio" />); await enterMember();
    fireEvent.change(screen.getByLabelText('Chọn ảnh và video'), { target: { files: [photo(), photo('other.jpg')] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại portrait.jpg' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(3));
    expect(screen.getByText('other.jpg')).toBeInTheDocument();
  });
  it('rejects unsupported media and inactive shares', async () => {
    const api = apiFixture();
    render(<App api={api} path="/s/studio" />); await enterMember();
    fireEvent.change(screen.getByLabelText('Chọn ảnh và video'), { target: { files: [photo('script.html', 'text/html')] } });
    expect(screen.getByRole('alert')).toHaveTextContent('ảnh/video hợp lệ');
    expect(screen.queryByText('script.html')).not.toBeInTheDocument();
    cleanup();
    vi.mocked(api.getShare).mockResolvedValue({ ...share, active: false });
    render(<App api={api} path="/s/studio" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('đã đóng hoặc hết hạn');
    expect(screen.queryByLabelText('Tên người gửi')).not.toBeInTheDocument();
  });
});

describe('admin dashboard', () => {
  it.each([
    ['/admin/', 'Link chia sẻ'],
    ['/admin/activity/', 'Hoạt động'],
    ['/admin/google/', 'Tài khoản Google'],
  ])('authenticates before fetching admin resources at deep link %s and retains the requested tab', async (path, activeLabel) => {
    const api = apiFixture();
    const session = deferred<Awaited<ReturnType<ApiClient['authSession']>>>();
    vi.mocked(api.authSession).mockReturnValue(session.promise);
    window.history.replaceState({ keep: true }, '', path);
    render(<App api={api} path={path} />);
    const navigation = within(screen.getByRole('navigation', { name: 'Quản trị' }));
    const resources = [api.listGoogleAccounts, api.getGoogleClient, api.listShares];
    expect(navigation.getAllByRole('link')).toHaveLength(3);
    expect(navigation.getByRole('link', { name: activeLabel })).toHaveAttribute('aria-current', 'page');
    expect(navigation.getAllByRole('link').filter(link => link.hasAttribute('aria-current'))).toHaveLength(1);
    expect(screen.getByText('Đang kiểm tra phiên đăng nhập…')).toHaveAttribute('role', 'status');
    for (const resource of resources) expect(resource).not.toHaveBeenCalled();
    await act(async () => { session.resolve({ role: 'admin', csrfToken: 'test-only' }); });
    expect(api.listShares).toHaveBeenCalledOnce(); expect(api.listGoogleAccounts).toHaveBeenCalled();
    expect(api.getGoogleClient).toHaveBeenCalledTimes(activeLabel === 'Tài khoản Google' ? 1 : 0);
    expect(screen.queryByRole('region', { name: 'Tài khoản Google' }) !== null).toBe(activeLabel === 'Tài khoản Google');
    expect(window.location.pathname).toBe(path); expect(window.history.state).toEqual({ keep: true });
  });

  it('preserves a Google deep link through the login form without loading resources early', async () => {
    const api = apiFixture(); window.history.replaceState(null, '', '/admin/google');
    render(<App api={api} path="/admin/google" />);
    await screen.findByLabelText('Mật khẩu Admin');
    expect(api.listShares).not.toHaveBeenCalled(); expect(api.listGoogleAccounts).not.toHaveBeenCalled(); expect(api.getGoogleClient).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Mật khẩu Admin'), { target: { value: 'admin password fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập Admin' }));
    expect(await screen.findByRole('region', { name: 'Tài khoản Google' })).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: 'Quản trị' })).getByRole('link', { name: 'Tài khoản Google' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('heading', { name: 'Link chia sẻ' })).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/admin/google');
    expect(api.login).toHaveBeenCalledExactlyOnceWith({ password: 'admin password fixture' });
  });

  it('logs in, lists shares, copies a link and creates a share from a folder URL', async () => {
    const api = apiFixture();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<App api={api} path="/admin" />); await loginAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Sao chép link Studio tháng mười' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/s/studio`));
    expect(screen.getByRole('radio', { name: 'Tạo thư mục mới' })).toBeChecked();
    expect(screen.queryByLabelText('Google Drive Folder ID / URL')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công' }));
    fireEvent.change(screen.getByLabelText('Tên link'), { target: { value: 'Buổi chụp mới' } });
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: 'https://drive.google.com/drive/folders/folder_new?usp=sharing' } });
    fireEvent.change(screen.getByLabelText(/Mã PIN/u), { target: { value: '5678' } });
    fireEvent.change(screen.getByLabelText('Hạn mức mỗi file (GB)'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo link chia sẻ' }));
    await waitFor(() => expect(api.createShare).toHaveBeenCalledWith({ title: 'Buổi chụp mới', folderMode: 'manual', folderId: 'folder_new', accountId: 'env', maxFileBytes: 2 * 1024 ** 3, passcode: '5678' }, expect.any(String)));
    expect(await screen.findByRole('heading', { name: 'Buổi chụp mới' })).toBeInTheDocument();
    expect(screen.getByLabelText(/Mã PIN/u)).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    expect(await screen.findByLabelText('Mật khẩu Admin')).toBeInTheDocument();
    expect(api.logout).toHaveBeenCalledOnce();
  });
  it('deactivates and reactivates a share from the list', async () => {
    const api = apiFixture();
    const update = vi.spyOn(api, 'updateShare')
      .mockResolvedValueOnce({ ...share, active: false })
      .mockResolvedValueOnce({ ...share, active: true });
    render(<App api={api} path="/admin" />); await loginAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Tắt link Studio tháng mười' }));
    await waitFor(() => expect(update).toHaveBeenCalledWith('share-1', { active: false }));
    expect(await screen.findByText('Đã đóng')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Mở lại link Studio tháng mười' }));
    await waitFor(() => expect(update).toHaveBeenLastCalledWith('share-1', { active: true }));
    expect(await screen.findByText('Đang mở')).toBeInTheDocument();
  });
  it('deletes a share only after confirmation and explains a 409 when it already has uploads', async () => {
    const api = apiFixture();
    const remove = vi.spyOn(api, 'deleteShare').mockRejectedValueOnce(new ApiError('CONFLICT', 409, false)).mockResolvedValueOnce();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    render(<App api={api} path="/admin" />); await loginAdmin();
    const button = await screen.findByRole('button', { name: 'Xóa link Studio tháng mười' });
    fireEvent.click(button);
    expect(confirm).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(await screen.findByText(/đã có lượt upload nên không thể xóa/u)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Studio tháng mười' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa link Studio tháng mười' }));
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Studio tháng mười' })).not.toBeInTheDocument());
    expect(screen.getByText('Đã xóa link “Studio tháng mười”.')).toBeInTheDocument();
  });
  it('provides a manual copy fallback and validates folder URLs before sending', async () => {
    const api = apiFixture();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    render(<App api={api} path="/admin" />); await loginAdmin();
    fireEvent.click(await screen.findByRole('button', { name: 'Sao chép link Studio tháng mười' }));
    expect(await screen.findByLabelText('Sao chép thủ công')).toHaveValue(`${window.location.origin}/s/studio`);
    fireEvent.click(screen.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công' }));
    fireEvent.change(screen.getByLabelText('Tên link'), { target: { value: 'New' } });
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: 'https://evil.example/folder' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo link chia sẻ' }));
    expect(await within(screen.getByLabelText('Tên link').closest('form')!).findByRole('alert')).toHaveTextContent('Folder chưa hợp lệ');
    expect(api.createShare).not.toHaveBeenCalled();
  });
  it('handles list failure with retry and avoids a false empty success state', async () => {
    const api = apiFixture();
    vi.mocked(api.listShares).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    render(<App api={api} path="/admin" />); await loginAdmin();
    expect(await within(screen.getByLabelText('Tên link').closest('form')!).findByRole('alert')).toHaveTextContent('Kiểm tra kết nối');
    expect(screen.queryByText('Một link, cả nhóm cùng gửi.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới danh sách' }));
    expect(await screen.findByRole('heading', { name: share.title })).toBeInTheDocument();
  });
});

describe('extracted view boundaries', () => {
  it('keeps one live machine subscription through StrictMode and ordinary rerenders', async () => {
    const api = apiFixture();
    let activeSubscriptions = 0;
    let peakSubscriptions = 0;
    const disposals: ReturnType<typeof vi.spyOn>[] = [];
    const factory = vi.fn((options: UploadMachineOptions) => {
      const machine = new UploadMachine(options);
      const subscribe = machine.subscribe;
      machine.subscribe = (listener) => {
        activeSubscriptions++;
        peakSubscriptions = Math.max(peakSubscriptions, activeSubscriptions);
        const unsubscribe = subscribe(listener);
        return () => { activeSubscriptions--; unsubscribe(); };
      };
      disposals.push(vi.spyOn(machine, 'dispose'));
      return machine;
    });
    const view = render(<StrictMode><UploadWorkspace api={api} slug="studio" sender="An" share={share} createMachine={factory} /></StrictMode>);
    await screen.findByLabelText('Chọn ảnh và video');
    expect(factory).toHaveBeenCalledTimes(2); // React's setup → cleanup → setup probe.
    expect(factory.mock.calls.every(([options]) => options.telemetry === api && options.maxFileBytes === share.maxFileBytes)).toBe(true);
    expect(disposals[0]).toHaveBeenCalledOnce();
    expect(disposals[1]).not.toHaveBeenCalled();
    expect(activeSubscriptions).toBe(1);
    view.rerender(<StrictMode><UploadWorkspace api={api} slug="studio" sender="An" share={{ ...share }} createMachine={factory} /></StrictMode>);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(peakSubscriptions).toBe(1);
    view.unmount();
    expect(activeSubscriptions).toBe(0);
    expect(disposals.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
  });

  it('reports through the supplied API once and aborts pending telemetry on route exit', async () => {
    const api = apiFixture();
    const pendingReport = deferred<Awaited<ReturnType<ApiClient['reportUploadProgress']>>>();
    vi.mocked(api.reportUploadProgress).mockImplementation(() => pendingReport.promise);
    vi.spyOn(api, 'createMemberUpload').mockResolvedValue({ id: 'upload-1', state: 'ready', uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test', chunkSizeBytes: 262144, leaseExpiresAt: '2099-01-01T00:00:00Z' });
    vi.spyOn(api, 'completeUpload').mockImplementation(() => new Promise(() => {}));
    const factory = vi.fn((options: UploadMachineOptions) => new UploadMachine({ ...options, transport: { putChunk: async (request) => ({ complete: true, offset: request.total }), query: async () => ({ complete: false, offset: 0 }) } }));
    const view = render(<App api={api} path="/s/studio" createMachine={factory} />);
    await enterMember();
    fireEvent.change(screen.getByLabelText('Chọn ảnh và video'), { target: { files: [photo()] } });
    await waitFor(() => expect(api.reportUploadProgress).toHaveBeenCalledOnce());
    const [id, body, signal] = vi.mocked(api.reportUploadProgress).mock.calls[0];
    expect(id).toBe('upload-1');
    expect(body).toEqual({ sequence: 1, observedBytes: 11, phase: 'verifying' });
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Tối' }));
    expect(factory).toHaveBeenCalledOnce();
    expect(api.createMemberUpload).toHaveBeenCalledOnce();
    expect(api.reportUploadProgress).toHaveBeenCalledOnce();
    view.rerender(<App api={api} path="/" createMachine={factory} />);
    expect(signal?.aborted).toBe(true);
    await act(async () => { pendingReport.resolve({ accepted: true, receivedAt: null }); });
    expect(api.reportUploadProgress).toHaveBeenCalledOnce();
  });

  it('mounts share management independently and aborts its sole list request on unmount', async () => {
    const api = apiFixture();
    const listing = deferred<Awaited<ReturnType<ApiClient['listShares']>>>();
    vi.mocked(api.listShares).mockImplementation(() => listing.promise);
    const view = render(<AdminDashboard api={api} />);
    expect(screen.getByText('Đang tải các link…')).toHaveAttribute('role', 'status');
    expect(api.listShares).toHaveBeenCalledOnce();
    expect(api.authSession).not.toHaveBeenCalled();
    const signal = vi.mocked(api.listShares).mock.calls[0][0];
    view.rerender(<AdminDashboard api={api} />);
    expect(api.listShares).toHaveBeenCalledOnce();
    view.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { listing.resolve({ shares: [share] }); });
    expect(screen.queryByRole('heading', { name: share.title })).not.toBeInTheDocument();
  });
});

describe('theme and folder parsing', () => {
  it('defaults to system and persists only the chosen theme', () => {
    const { container } = render(<App path="/" />);
    expect(container.querySelector('.app')).toHaveAttribute('data-theme', 'system');
    fireEvent.click(screen.getByRole('button', { name: 'Tối' }));
    expect(container.querySelector('.app')).toHaveAttribute('data-theme', 'dark');
    expect(localStorage.getItem('team-drive-theme')).toBe('dark');
    expect(localStorage.length).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Sáng' }));
    expect(container.querySelector('.app')).toHaveAttribute('data-theme', 'light');
  });
  it('survives denied local storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    render(<App path="/" />);
    fireEvent.click(screen.getByRole('button', { name: 'Tối' }));
    expect(screen.getByRole('button', { name: 'Tối' })).toHaveAttribute('aria-pressed', 'true');
  });
  it('accepts IDs and official folder URLs only', () => {
    expect(parseDriveFolder(' folder_123 ')).toBe('folder_123');
    expect(parseDriveFolder('https://drive.google.com/drive/u/0/folders/abc-123')).toBe('abc-123');
    expect(parseDriveFolder('https://drive.google.com/open?id=abc-123')).toBe('abc-123');
    for (const url of ['https://drive.google.com.evil.test/drive/folders/id', 'javascript:alert(1)', 'https://user:password@drive.google.com/drive/folders/id', 'https://drive.google.com/file/d/id/view']) expect(() => parseDriveFolder(url)).toThrow();
  });
});

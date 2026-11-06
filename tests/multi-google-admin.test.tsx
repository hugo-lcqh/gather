import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AdminDashboard } from '../web/AdminDashboard';
import App from '../web/App';
import { ApiClient, ApiError } from '../web/api';
import type { AdminShareDto, GoogleAccountDto } from '../shared/contracts';

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const account = (id: string, isDefault = false): GoogleAccountDto => ({ id, email: `${id === 'env' ? 'env' : id === first ? 'first' : 'second'}@example.com`, displayName: 'Drive nhóm', status: 'active', isDefault, rootFolderId: 'root', shareCount: 1, quota: { limit: '10000', usage: '1000' } });
const share: AdminShareDto = { id: 'share-1', slug: 'studio', title: 'Studio', accountId: first, accountEmail: 'first@example.com', folderId: 'folder-1', active: true, requiresPasscode: false, maxFileBytes: 1000, createdAt: '2026-11-06T00:00:00Z', expiresAt: null };
function fixture(accounts = [account('env'), account(first, true), account(second)]) {
  const api = new ApiClient();
  vi.spyOn(api, 'getGoogleClient').mockResolvedValue({ configured: true, source: 'db', clientIdHint: '123…', redirectUri: 'https://gather.example/api/admin/google/callback' });
  vi.spyOn(api, 'listGoogleAccounts').mockResolvedValue({ accounts });
  vi.spyOn(api, 'listShares').mockResolvedValue({ shares: [share] });
  vi.spyOn(api, 'createShare').mockResolvedValue({ ...share, id: 'new-share' });
  vi.spyOn(api, 'changeShareAccount').mockResolvedValue({ ...share, accountId: second, accountEmail: 'second@example.com' });
  vi.spyOn(api, 'authSession').mockResolvedValue({ role: 'admin', csrfToken: 'test' });
  vi.spyOn(api, 'login').mockResolvedValue({ role: 'admin', csrfToken: 'test' });
  vi.spyOn(api, 'getAnalytics').mockRejectedValue(new ApiError('DRIVE_UNAVAILABLE', 503, true));
  vi.spyOn(api, 'listUploaders').mockResolvedValue({ generatedAt: '', uploaders: [], nextCursor: null });
  vi.spyOn(api, 'listAdminUploads').mockResolvedValue({ generatedAt: '', uploads: [], nextCursor: null });
  vi.spyOn(api, 'getDriveStatus').mockResolvedValue({ generatedAt: '', scope: 'default', shareId: null, state: 'unknown', checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null });
  return api;
}
async function flush() { await act(async () => { await Promise.resolve(); }); }
const picker = () => screen.getByRole('group', { name: 'Lưu vào tài khoản' });
const creationForm = () => within(screen.getByLabelText('Tên link').closest('form')!);
const choice = (name: string) => within(picker()).getByRole('radio', { name });
const nav = () => within(screen.getByRole('navigation', { name: 'Quản trị' }));
async function openTab(name: string) { fireEvent.click(nav().getByRole('link', { name })); await flush(); }
function create() {
  fireEvent.change(screen.getByLabelText('Tên link'), { target: { value: 'Sự kiện' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tạo link chia sẻ' }));
}
// jsdom has no native top layer; shim only open/close, not focus, keyboard or mutation behavior.
const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute('open', ''); } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute('open'); } });
});
afterAll(() => {
  if (showModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModal); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  if (close) Object.defineProperty(HTMLDialogElement.prototype, 'close', close); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('multi Google dashboard integration', () => {
  it('keeps Google settings off links, selects the default and only permits manual folders for env', async () => {
    const api = fixture(); render(<AdminDashboard api={api} />); await flush();
    expect(screen.queryByRole('region', { name: 'Tài khoản Google' })).not.toBeInTheDocument();
    expect(api.getGoogleClient).not.toHaveBeenCalled();
    expect(choice('first@example.com')).toBeChecked();
    expect(choice('first@example.com')).toHaveAccessibleDescription(/Còn.*Mặc định/);
    expect(picker().tagName).toBe('FIELDSET');
    expect(choice('first@example.com')).toHaveAttribute('type', 'radio');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Nhập Folder ID / URL thủ công' })).not.toBeInTheDocument();
    expect(screen.getByText('Gather Uploads / Tên link của bạn')).toBeInTheDocument();
    fireEvent.click(choice('env@example.com'));
    fireEvent.click(screen.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công' }));
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: 'must-not-be-sent' } });
    fireEvent.click(choice('second@example.com'));
    expect(screen.queryByLabelText('Google Drive Folder ID / URL')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Tạo thư mục mới' })).toBeChecked();
    create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith({ title: 'Sự kiện', accountId: second, folderMode: 'auto', maxFileBytes: 10 * 1024 ** 3 }, expect.any(String));
    expect(vi.mocked(api.createShare).mock.calls[0][0]).not.toHaveProperty('folderId');
  });

  it('keeps the pending payload/key through all three tabs and a Google default change until explicit retry', async () => {
    const api = fixture();
    vi.mocked(api.createShare).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    vi.spyOn(api, 'setDefaultGoogleAccount').mockResolvedValue(account(second, true));
    window.history.replaceState(null, '', '/admin');
    render(<App api={api} path="/admin" />); await flush(); create(); await flush();
    const original = vi.mocked(api.createShare).mock.calls[0];
    const originalTitle = screen.getByLabelText('Tên link');
    expect(Object.isFrozen(original[0])).toBe(true);
    for (const radio of within(picker()).getAllByRole('radio')) expect(radio).toBeDisabled();
    await openTab('Hoạt động');
    const analyticsSignal = vi.mocked(api.getAnalytics).mock.calls[0][1];
    expect(originalTitle).not.toBeVisible();
    await openTab('Tài khoản Google');
    expect(analyticsSignal?.aborted).toBe(true);
    expect(screen.getByRole('region', { name: 'Tài khoản Google' })).toBeInTheDocument();
    vi.mocked(api.listGoogleAccounts).mockResolvedValue({ accounts: [account('env'), account(first), account(second, true)] });
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mặc định second@example.com' })); await flush();
    expect(api.setDefaultGoogleAccount).toHaveBeenCalledWith(second, expect.any(AbortSignal));
    expect(api.listShares).toHaveBeenCalledTimes(2);
    expect(api.createShare).toHaveBeenCalledOnce();
    const googleSignal = vi.mocked(api.getGoogleClient).mock.lastCall?.[0];
    await openTab('Link chia sẻ');
    expect(googleSignal?.aborted).toBe(true);
    expect(screen.queryByRole('region', { name: 'Tài khoản Google' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Tên link')).toBe(originalTitle);
    expect(originalTitle).toHaveValue('Sự kiện'); expect(originalTitle).toBeDisabled();
    expect(choice('first@example.com')).toBeChecked(); expect(choice('second@example.com')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' })); await flush();
    const retry = vi.mocked(api.createShare).mock.calls[1];
    expect(retry[0]).toBe(original[0]); expect(retry[1]).toBe(original[1]);
    expect(choice('second@example.com')).toBeChecked(); expect(choice('second@example.com')).toBeEnabled();
    expect(originalTitle).toHaveValue('');
  });

  it('still shows a native picker for one env account without a DB default', async () => {
    const api = fixture([account('env')]); render(<AdminDashboard api={api} />); await flush();
    expect(within(picker()).getAllByRole('radio')).toHaveLength(1);
    expect(choice('env@example.com')).toBeChecked();
    create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'env' }), expect.any(String));
  });

  it.each(['owner@example.com', null])('shows the env identity in the single-account creation form (%s)', async email => {
    const api = fixture([{ ...account('env'), email, displayName: email ? 'Owner' : '' }]);
    render(<AdminDashboard api={api} />); await flush();
    const label = email ?? 'Tài khoản từ biến môi trường';
    expect(within(picker()).getByRole('radio', { name: label })).toBeChecked();
    expect(creationForm().getByText(label)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Environment|\benv\b|null/u);
    create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'env' }), expect.any(String));
  });

  it('uses the friendly env fallback in account and transfer radios without a cached email', async () => {
    const api = fixture([{ ...account('env'), email: null, displayName: '' }, account(first, true)]);
    render(<AdminDashboard api={api} />); await flush();
    expect(choice('Tài khoản từ biến môi trường')).toHaveAccessibleDescription(/Còn/);
    fireEvent.click(screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' }));
    const group = within(screen.getByRole('dialog')).getByRole('group', { name: 'File mới sẽ vào' });
    expect(within(group).getByRole('radio', { name: 'Tài khoản từ biến môi trường' })).toBeChecked();
    expect(document.body.textContent).not.toMatch(/Environment|\benv\b|null/u);
  });

  it.each([
    ['404', new ApiError('NOT_FOUND', 404, false)],
    ['server error', new ApiError('DRIVE_UNAVAILABLE', 503, true)],
    ['network error', new TypeError('Failed to fetch')],
  ])('restores the legacy env form when the accounts API fails with %s', async (_label, reason) => {
    const api = fixture();
    vi.mocked(api.listGoogleAccounts).mockRejectedValue(reason);
    render(<AdminDashboard api={api} />); await flush();
    expect(screen.queryByRole('group', { name: 'Lưu vào tài khoản' })).not.toBeInTheDocument();
    expect(creationForm().getByText(/Bạn vẫn có thể tạo link bằng tài khoản từ biến môi trường/)).toHaveAttribute('role', 'status');
    expect(screen.getByText('Team Uploads / Tên link của bạn')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tạo link chia sẻ' })).toBeEnabled();
    fireEvent.click(screen.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công' }));
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: 'https://drive.google.com/drive/folders/legacy-folder' } });
    fireEvent.change(screen.getByLabelText(/Mã PIN/), { target: { value: '1234' } });
    create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith({ title: 'Sự kiện', folderMode: 'manual', folderId: 'legacy-folder', maxFileBytes: 10 * 1024 ** 3, passcode: '1234' }, expect.any(String));
    expect(vi.mocked(api.createShare).mock.calls[0][0]).not.toHaveProperty('accountId');
  });

  it('keeps the legacy automatic request and key on retry after accounts recover in the Google tab', async () => {
    const api = fixture();
    vi.mocked(api.listGoogleAccounts).mockRejectedValue(new ApiError('NOT_FOUND', 404, false));
    vi.mocked(api.createShare).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    window.history.replaceState(null, '', '/admin');
    render(<App api={api} path="/admin" />); await flush(); create(); await flush();
    const original = vi.mocked(api.createShare).mock.calls[0];
    expect(original[0]).toEqual({ title: 'Sự kiện', folderMode: 'auto', maxFileBytes: 10 * 1024 ** 3 });
    vi.mocked(api.listGoogleAccounts).mockResolvedValue({ accounts: [account('env'), account(first, true)] });
    await openTab('Tài khoản Google'); await openTab('Link chia sẻ');
    expect(choice('env@example.com')).toBeChecked(); expect(choice('env@example.com')).toBeDisabled();
    expect(api.createShare).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' })); await flush();
    const retry = vi.mocked(api.createShare).mock.calls[1];
    expect(retry[0]).toBe(original[0]); expect(retry[1]).toBe(original[1]);
    expect(retry[0]).not.toHaveProperty('accountId');
    expect(choice('first@example.com')).toBeChecked();
    expect(creationForm().queryByText(/Bạn vẫn có thể tạo link bằng tài khoản từ biến môi trường/)).not.toBeInTheDocument();
  });

  it('does not treat an accounts request still loading as a legacy deployment', async () => {
    const api = fixture();
    vi.mocked(api.listGoogleAccounts).mockReturnValue(new Promise(() => {}));
    render(<AdminDashboard api={api} />); await flush();
    expect(screen.getByRole('button', { name: 'Tạo link chia sẻ' })).toBeDisabled();
    expect(screen.queryByRole('radio', { name: 'Nhập Folder ID / URL thủ công' })).not.toBeInTheDocument();
    expect(creationForm().queryByText(/Bạn vẫn có thể tạo link bằng tài khoản từ biến môi trường/)).not.toBeInTheDocument();
    expect(api.createShare).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled', 'Tài khoản đã tắt, không nhận file mới.'],
    ['needs_reauth', 'Cần cấp quyền lại trước khi nhận file mới.'],
    ['provisioning', 'Thư mục gốc chưa sẵn sàng; hãy kết nối lại tài khoản.'],
  ] as const)('requires explicit selection with an unusable %s default and describes disabled radios', async (status, reason) => {
    const api = fixture([account(first), { ...account(second, true), status }]);
    const user = userEvent.setup();
    render(<AdminDashboard api={api} />); await flush();
    expect(choice('first@example.com')).not.toBeChecked();
    expect(choice('second@example.com')).not.toBeChecked();
    expect(choice('second@example.com')).toBeDisabled();
    expect(choice('second@example.com')).toHaveAccessibleDescription(expect.stringContaining(reason));
    expect(screen.getByRole('button', { name: 'Tạo link chia sẻ' })).toBeDisabled();
    await user.click(choice('second@example.com'));
    expect(choice('second@example.com')).not.toBeChecked();
    await user.click(choice('first@example.com')); create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: first }), expect.any(String));
  });

  it('does not implicitly select the only DB account without a default', async () => {
    const api = fixture([account(first)]); render(<AdminDashboard api={api} />); await flush();
    expect(within(picker()).getAllByRole('radio')).toHaveLength(1);
    expect(choice('first@example.com')).toBeEnabled(); expect(choice('first@example.com')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Tạo link chia sẻ' })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText('Tên link').closest('form')!); await flush();
    expect(api.createShare).not.toHaveBeenCalled();
    fireEvent.click(choice('first@example.com')); create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: first }), expect.any(String));
  });

  it('uses native keyboard selection and skips an inactive radio', async () => {
    const api = fixture([account(first, true), { ...account(second), status: 'disabled' }, account('env')]);
    const user = userEvent.setup(); render(<AdminDashboard api={api} />); await flush();
    choice('first@example.com').focus();
    await user.keyboard('{ArrowRight}');
    expect(choice('env@example.com')).toBeChecked(); expect(choice('env@example.com')).toHaveFocus();
    expect(choice('second@example.com')).not.toBeChecked();
    await user.keyboard('{ArrowLeft}');
    expect(choice('first@example.com')).toBeChecked(); expect(choice('first@example.com')).toHaveFocus();
  });

  it('blocks creation when no accounts are available', async () => {
    const api = fixture([]); render(<AdminDashboard api={api} />); await flush();
    expect(within(picker()).queryAllByRole('radio')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Tạo link chia sẻ' })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText('Tên link').closest('form')!); await flush();
    expect(api.createShare).not.toHaveBeenCalled();
    expect(creationForm().getByRole('alert')).toHaveTextContent('Chọn một tài khoản Google');
  });

  it('shows only the supplied destination email, not a made-up folder path', async () => {
    const api = fixture();
    vi.mocked(api.listShares).mockResolvedValue({ shares: [{ ...share, accountEmail: 'snapshot@example.com' }] });
    render(<AdminDashboard api={api} />); await flush();
    const links = within(screen.getByRole('region', { name: 'Link chia sẻ' }));
    expect(links.getByText('snapshot@example.com')).toBeInTheDocument();
    expect(links.queryByText('first@example.com')).not.toBeInTheDocument();
    expect(links.queryByText(/Gather Uploads|folder-1|Team Uploads/)).not.toBeInTheDocument();
  });

  it('opens Google from a Drive warning without filtering an active account out of creation', async () => {
    const api = fixture([{ ...account(first, true), health: { state: 'error', errorCode: 'DRIVE_QUOTA_EXCEEDED' } }, account(second)]);
    window.history.replaceState(null, '', '/admin');
    render(<App api={api} path="/admin" />); await flush();
    expect(choice('first@example.com')).toBeEnabled(); expect(choice('first@example.com')).toBeChecked();
    expect(screen.getByText('Google Drive đã hết dung lượng')).toBeInTheDocument();
    expect(screen.queryByText('Tài khoản cần cấp quyền lại')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Mở Tài khoản Google' })).toHaveAttribute('href', '/admin/google');
    fireEvent.click(screen.getByRole('link', { name: 'Mở Tài khoản Google' })); await flush();
    expect(window.location.pathname).toBe('/admin/google');
    expect(nav().getByRole('link', { name: 'Tài khoản Google' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('region', { name: 'Tài khoản Google' })).toBeInTheDocument();
  });

  it('confirms old/new destinations and preserves the immutable CAS snapshot on retry', async () => {
    const api = fixture(); vi.mocked(api.changeShareAccount).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    render(<AdminDashboard api={api} />); await flush();
    const links = screen.getByRole('region', { name: 'Link chia sẻ' });
    expect(within(links).getByText('first@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' }));
    const dialog = screen.getByRole('dialog', { name: 'Chuyển tài khoản cho “Studio”' });
    const targets = within(dialog).getByRole('group', { name: 'File mới sẽ vào' });
    expect(within(targets).getByRole('radio', { name: 'env@example.com' })).toHaveFocus();
    expect(within(targets).queryByRole('radio', { name: 'first@example.com' })).not.toBeInTheDocument();
    const target = within(targets).getByRole('radio', { name: 'second@example.com' });
    fireEvent.click(target); expect(target).toBeChecked();
    expect(dialog).toHaveAccessibleDescription(/Đang lưu vào.*first@example.com/);
    expect(within(dialog).getByText(/File mới sẽ vào thư mục được tạo trong Gather Uploads của second@example.com/)).toBeInTheDocument();
    expect(within(dialog).getByText('File cũ vẫn ở tài khoản cũ, không bị di chuyển hoặc xóa.')).toBeInTheDocument();
    expect(within(dialog).getByText('Lượt tải lên đang chạy hoàn tất ở tài khoản cũ.')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Chuyển tài khoản' })); await flush();
    for (const radio of within(targets).getAllByRole('radio')) expect(radio).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Thử lại chuyển tài khoản' })); await flush();
    const calls = vi.mocked(api.changeShareAccount).mock.calls;
    expect(calls[0][0]).toBe(share.id);
    expect(calls[0][1]).toEqual({ accountId: second, expectedAccountId: first });
    expect(Object.isFrozen(calls[0][1])).toBe(true);
    expect(calls[1][1]).toBe(calls[0][1]); expect(calls[0][1]).not.toHaveProperty('requestId');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(links).getByText('second@example.com')).toBeInTheDocument();
  });

  it('shows inactive transfer targets as disabled and closes an idle transfer on leaving links', async () => {
    const api = fixture([account(first, true), { ...account(second), status: 'needs_reauth' }, account('env')]);
    const view = render(<AdminDashboard api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' }));
    const targets = within(screen.getByRole('dialog')).getByRole('group', { name: 'File mới sẽ vào' });
    const unavailable = within(targets).getByRole('radio', { name: 'second@example.com' });
    expect(unavailable).toBeDisabled(); expect(unavailable).not.toBeChecked();
    expect(unavailable).toHaveAccessibleDescription(/Cần cấp quyền lại trước khi nhận file mới/);
    expect(within(targets).getByRole('radio', { name: 'env@example.com' })).toBeChecked();
    view.rerender(<AdminDashboard api={api} tab="google" />); await flush();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.rerender(<AdminDashboard api={api} />); await flush();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.changeShareAccount).not.toHaveBeenCalled();
  });

  it('uses env as the CAS source for legacy shares and locks duplicate transfers while busy', async () => {
    const api = fixture(); let resolve!: (value: AdminShareDto) => void;
    const { accountId: _id, accountEmail: _email, ...legacyShare } = share;
    vi.mocked(api.listShares).mockResolvedValue({ shares: [legacyShare] });
    vi.mocked(api.changeShareAccount).mockImplementationOnce(() => new Promise((yes) => { resolve = yes; }));
    render(<AdminDashboard api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Chuyển tài khoản' }));
    expect(dialog).toHaveAttribute('aria-busy', 'true');
    expect(api.changeShareAccount).toHaveBeenCalledExactlyOnceWith(share.id, { accountId: first, expectedAccountId: 'env' });
    fireEvent.submit(within(dialog).getByRole('heading').closest('form')!);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(dialog).toBeInTheDocument(); expect(api.changeShareAccount).toHaveBeenCalledOnce();
    await act(async () => { resolve({ ...share, accountId: first }); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not retry a stale CAS or recompute it and restores focus on Escape', async () => {
    const api = fixture(); vi.mocked(api.changeShareAccount).mockRejectedValue(new ApiError('SHARE_ACCOUNT_CHANGED', 409, false));
    render(<AdminDashboard api={api} />); await flush();
    const trigger = screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' });
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Chuyển tài khoản' })); await flush();
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('làm mới danh sách');
    const retry = screen.getByRole('button', { name: 'Thử lại chuyển tài khoản' });
    expect(retry).toBeDisabled(); fireEvent.click(retry); await flush();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }); await flush();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(trigger).toHaveFocus();
    expect(api.changeShareAccount).toHaveBeenCalledExactlyOnceWith(share.id, { accountId: 'env', expectedAccountId: first });
  });
});

describe('Google callback banner at the admin login boundary', () => {
  it('opens Google once through login and cleans URL without losing history, query or hash in StrictMode', async () => {
    window.history.replaceState({ keep: true }, '', '/admin?google=error&code=SCOPE_NOT_GRANTED&state=secret&error=private&error_description=private&filter=recent#accounts');
    const historyLength = window.history.length;
    const replace = vi.spyOn(window.history, 'replaceState'); const push = vi.spyOn(window.history, 'pushState');
    const api = fixture(); vi.mocked(api.authSession).mockRejectedValue(new ApiError('AUTH_REQUIRED', 401, false));
    render(<StrictMode><App api={api} path="/admin" /></StrictMode>); await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('đánh dấu ô quyền Google Drive');
    expect(window.location.pathname).toBe('/admin/google');
    expect(nav().getByRole('link', { name: 'Tài khoản Google' })).toHaveAttribute('aria-current', 'page');
    expect(window.location.search).toBe('?filter=recent'); expect(window.location.hash).toBe('#accounts');
    expect(window.history.state).toEqual({ keep: true }); expect(window.history.length).toBe(historyLength);
    expect(replace).toHaveBeenCalledOnce(); expect(push).not.toHaveBeenCalled();
    expect(api.listGoogleAccounts).not.toHaveBeenCalled(); expect(api.getGoogleClient).not.toHaveBeenCalled(); expect(api.listShares).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Mật khẩu Admin'), { target: { value: 'password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập Admin' })); await flush();
    expect(screen.getByText(/đánh dấu ô quyền Google Drive/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Tài khoản Google' })).toBeInTheDocument();
    expect(api.listGoogleAccounts).toHaveBeenCalled();
    await openTab('Link chia sẻ');
    expect(window.location.pathname).toBe('/admin');
    expect(screen.getByText(/đánh dấu ô quyền Google Drive/)).toBeInTheDocument();
    expect(replace).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Đóng thông báo Google' }));
    expect(screen.queryByText(/đánh dấu ô quyền Google Drive/)).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/admin');
  });

  it.each(['error&code=private-secret', 'error&code=__proto__', 'error&code=OAUTH_DENIED&code=private-secret', 'connected'])('only renders safe fixed callback copy and tone for %s', async (query) => {
    window.history.replaceState(null, '', `/admin?google=${query}&error_description=private-secret`);
    render(<App api={fixture()} path="/admin" />); await flush();
    expect(screen.queryByText(/private-secret|__proto__/)).not.toBeInTheDocument();
    expect(window.location.search).toBe(''); expect(window.location.pathname).toBe('/admin/google');
    expect(screen.getByRole('button', { name: 'Đóng thông báo Google' })).toBeInTheDocument();
    const banner = screen.getByRole('button', { name: 'Đóng thông báo Google' }).parentElement!;
    expect(within(banner).getByRole(query === 'connected' ? 'status' : 'alert')).not.toBeEmptyDOMElement();
    expect(banner).not.toHaveTextContent(/@|đã sẵn sàng|kết nối lại thành công/i);
  });

  it.each(['google=connected&google=error', 'google=unknown', 'state=secret&code=OAUTH_DENIED'])('does not force Google or invent a banner for invalid callback %s', async (query) => {
    window.history.replaceState({ keep: true }, '', `/admin?${query}&filter=recent#links`);
    render(<App api={fixture()} path="/admin" />); await flush();
    expect(window.location.pathname).toBe('/admin'); expect(window.location.search).toBe('?filter=recent');
    expect(window.location.hash).toBe('#links'); expect(window.history.state).toEqual({ keep: true });
    expect(nav().getByRole('link', { name: 'Link chia sẻ' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: 'Đóng thông báo Google' })).not.toBeInTheDocument();
  });

  it('does not pull a user back to Google or replay a banner after refreshing the cleaned URL', async () => {
    window.history.replaceState({ keep: true }, '', '/admin/activity?google=connected&filter=recent#accounts');
    const api = fixture(); const view = render(<App api={api} path="/admin/activity" />); await flush();
    expect(window.location.pathname).toBe('/admin/google');
    fireEvent.click(screen.getByRole('button', { name: 'Đóng thông báo Google' }));
    expect(window.location.pathname).toBe('/admin/google');
    await openTab('Link chia sẻ');
    await openTab('Tài khoản Google');
    expect(screen.queryByRole('button', { name: 'Đóng thông báo Google' })).not.toBeInTheDocument();
    view.unmount(); render(<App api={api} path={window.location.pathname} />); await flush();
    expect(window.location.pathname).toBe('/admin/google');
    expect(screen.queryByRole('button', { name: 'Đóng thông báo Google' })).not.toBeInTheDocument();
  });

  it('does not replay an undismissed success banner when remounted at the cleaned callback URL', async () => {
    window.history.replaceState({ keep: true }, '', '/admin?google=connected&state=secret&filter=recent#accounts');
    const api = fixture(); const view = render(<App api={api} path="/admin" />); await flush();
    expect(screen.getByRole('button', { name: 'Đóng thông báo Google' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/admin/google');
    expect(window.location.search).toBe('?filter=recent'); expect(window.location.hash).toBe('#accounts');
    view.unmount(); render(<App api={api} path={window.location.pathname} />); await flush();
    expect(screen.queryByRole('button', { name: 'Đóng thông báo Google' })).not.toBeInTheDocument();
    expect(window.history.state).toEqual({ keep: true });
    expect(window.location.search).toBe('?filter=recent'); expect(window.location.hash).toBe('#accounts');
    expect(nav().getByRole('link', { name: 'Tài khoản Google' })).toHaveAttribute('aria-current', 'page');
  });

  it('preserves a pending create through browser back/forward across the three real anchors', async () => {
    window.history.replaceState(null, '', '/admin');
    const api = fixture(); vi.mocked(api.createShare).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    render(<App api={api} path="/admin" />); await flush(); create(); await flush();
    const original = vi.mocked(api.createShare).mock.calls[0];
    const tabs = [['Link chia sẻ', '/admin'], ['Hoạt động', '/admin/activity'], ['Tài khoản Google', '/admin/google']] as const;
    for (const [name, href] of tabs) expect(nav().getByRole('link', { name })).toHaveAttribute('href', href);
    await openTab('Hoạt động'); await openTab('Tài khoản Google');
    window.history.back();
    await waitFor(() => expect(nav().getByRole('link', { name: 'Hoạt động' })).toHaveAttribute('aria-current', 'page'));
    expect(screen.getByRole('heading', { name: 'Tổng quan upload' })).toBeInTheDocument();
    window.history.back();
    await waitFor(() => expect(nav().getByRole('link', { name: 'Link chia sẻ' })).toHaveAttribute('aria-current', 'page'));
    expect(screen.getByLabelText('Tên link')).toHaveValue('Sự kiện'); expect(choice('first@example.com')).toBeDisabled();
    window.history.forward();
    await waitFor(() => expect(nav().getByRole('link', { name: 'Hoạt động' })).toHaveAttribute('aria-current', 'page'));
    expect(nav().getAllByRole('link').filter(link => link.getAttribute('aria-current') === 'page')).toHaveLength(1);
    expect(api.createShare).toHaveBeenCalledOnce();
    await openTab('Link chia sẻ'); fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' })); await flush();
    expect(vi.mocked(api.createShare).mock.calls[1][0]).toBe(original[0]);
    expect(vi.mocked(api.createShare).mock.calls[1][1]).toBe(original[1]);
  });

  it('does not consume callback parameters or load admin resources on the sender route', async () => {
    window.history.replaceState(null, '', '/s/studio?google=connected&state=secret#sender');
    const api = fixture(); vi.spyOn(api, 'getShare').mockResolvedValue(share);
    render(<App api={api} path="/s/studio" />); await flush();
    expect(screen.getByLabelText('Tên người gửi')).toBeInTheDocument();
    expect(api.listGoogleAccounts).not.toHaveBeenCalled(); expect(api.getGoogleClient).not.toHaveBeenCalled();
    expect(api.authSession).not.toHaveBeenCalled(); expect(api.listShares).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?google=connected&state=secret'); expect(window.location.hash).toBe('#sender');
    expect(screen.queryByRole('button', { name: 'Đóng thông báo Google' })).not.toBeInTheDocument();
  });
});

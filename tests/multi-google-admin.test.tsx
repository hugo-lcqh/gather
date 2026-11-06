import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  return api;
}
async function flush() { await act(async () => { await Promise.resolve(); }); }
const picker = () => screen.getByLabelText('Tài khoản Google lưu file');
const creationForm = () => within(screen.getByLabelText('Tên link').closest('form')!);
function create() {
  fireEvent.change(screen.getByLabelText('Tên link'), { target: { value: 'Sự kiện' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tạo link chia sẻ' }));
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });

describe('multi Google dashboard integration', () => {
  it('mounts the panel, selects the default and only permits manual folders for env', async () => {
    const api = fixture(); render(<AdminDashboard api={api} />); await flush();
    expect(screen.getByRole('region', { name: 'Tài khoản Google' })).toBeInTheDocument();
    expect(picker()).toHaveValue(first);
    expect(within(picker()).getByRole('option', { name: /first@example.com · Còn/ })).toHaveTextContent('Mặc định');
    expect(screen.queryByRole('radio', { name: 'Nhập Folder ID / URL thủ công' })).not.toBeInTheDocument();
    expect(screen.getByText('Gather Uploads / Tên link của bạn')).toBeInTheDocument();
    fireEvent.change(picker(), { target: { value: 'env' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công' }));
    expect(screen.getByLabelText('Google Drive Folder ID / URL')).toBeInTheDocument();
    fireEvent.change(picker(), { target: { value: second } });
    expect(screen.queryByLabelText('Google Drive Folder ID / URL')).not.toBeInTheDocument();
    create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: second, folderMode: 'auto' }), expect.any(String));
  });

  it('keeps the chosen account and key stable through default changes and explicit retry', async () => {
    const api = fixture();
    vi.mocked(api.createShare).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    vi.spyOn(api, 'setDefaultGoogleAccount').mockResolvedValue(account(second, true));
    render(<AdminDashboard api={api} />); await flush(); create(); await flush();
    const original = vi.mocked(api.createShare).mock.calls[0];
    expect(picker()).toBeDisabled();
    vi.mocked(api.listGoogleAccounts).mockResolvedValue({ accounts: [account('env'), account(first), account(second, true)] });
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mặc định second@example.com' })); await flush();
    expect(picker()).toHaveValue(first);
    expect(api.listShares).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' })); await flush();
    const retry = vi.mocked(api.createShare).mock.calls[1];
    expect(retry[0]).toBe(original[0]); expect(retry[1]).toBe(original[1]);
    expect(picker()).toHaveValue(second);
  });

  it('hides the picker for one default account and falls back to env without a DB default', async () => {
    const api = fixture([account('env')]); render(<AdminDashboard api={api} />); await flush();
    expect(screen.queryByLabelText('Tài khoản Google lưu file')).not.toBeInTheDocument();
    create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'env' }), expect.any(String));
  });

  it.each(['owner@example.com', null])('shows the env identity in the single-account creation form (%s)', async email => {
    const api = fixture([{ ...account('env'), email, displayName: email ? 'Owner' : '' }]);
    render(<AdminDashboard api={api} />); await flush();
    const label = email ?? 'Tài khoản từ biến môi trường';
    expect(creationForm().getByText(`Tài khoản lưu file: ${label}`)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Environment|\benv\b|null/u);
    create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'env' }), expect.any(String));
  });

  it('uses the friendly env fallback in account and transfer pickers without a cached email', async () => {
    const api = fixture([{ ...account('env'), email: null, displayName: '' }, account(first, true)]);
    render(<AdminDashboard api={api} />); await flush();
    expect(within(picker()).getByRole('option', { name: /Tài khoản từ biến môi trường · Còn/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' }));
    expect(within(screen.getByRole('dialog')).getByRole('option', { name: 'Tài khoản từ biến môi trường' })).toBeInTheDocument();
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
    expect(screen.queryByLabelText('Tài khoản Google lưu file')).not.toBeInTheDocument();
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

  it('keeps the legacy automatic request and key on retry after accounts recover', async () => {
    const api = fixture();
    vi.mocked(api.listGoogleAccounts).mockRejectedValue(new ApiError('NOT_FOUND', 404, false));
    vi.mocked(api.createShare).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    render(<AdminDashboard api={api} />); await flush(); create(); await flush();
    const original = vi.mocked(api.createShare).mock.calls[0];
    expect(original[0]).toEqual({ title: 'Sự kiện', folderMode: 'auto', maxFileBytes: 10 * 1024 ** 3 });
    vi.mocked(api.listGoogleAccounts).mockResolvedValue({ accounts: [account('env'), account(first, true)] });
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới tài khoản' })); await flush();
    expect(picker()).toHaveValue('env');
    expect(picker()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' })); await flush();
    const retry = vi.mocked(api.createShare).mock.calls[1];
    expect(retry[0]).toBe(original[0]); expect(retry[1]).toBe(original[1]);
    expect(retry[0]).not.toHaveProperty('accountId');
    expect(picker()).toHaveValue(first);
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

  it('requires an explicit choice without a usable default and excludes inactive accounts', async () => {
    const api = fixture([account(first), { ...account(second, true), status: 'disabled' }]);
    render(<AdminDashboard api={api} />); await flush();
    expect(picker()).toHaveValue('');
    expect(within(picker()).queryByRole('option', { name: /second@example.com/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tạo link chia sẻ' })).toBeDisabled();
    fireEvent.change(picker(), { target: { value: first } }); create(); await flush();
    expect(api.createShare).toHaveBeenCalledWith(expect.objectContaining({ accountId: first }), expect.any(String));
  });

  it('blocks creation when no accounts are available', async () => {
    const api = fixture([]); render(<AdminDashboard api={api} />); await flush();
    expect(screen.getByRole('button', { name: 'Tạo link chia sẻ' })).toBeDisabled();
    fireEvent.submit(screen.getByLabelText('Tên link').closest('form')!); await flush();
    expect(api.createShare).not.toHaveBeenCalled();
    expect(creationForm().getByRole('alert')).toHaveTextContent('Chọn một tài khoản Google');
  });

  it('shows link email and confirms old/new destinations, preserving the CAS snapshot on retry', async () => {
    const api = fixture(); vi.mocked(api.changeShareAccount).mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    render(<AdminDashboard api={api} />); await flush();
    const links = screen.getByRole('region', { name: 'Link chia sẻ' });
    expect(within(links).getByText('first@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' }));
    const dialog = screen.getByRole('dialog');
    const target = within(dialog).getByLabelText('Tài khoản nhận file mới');
    expect(target).toHaveFocus();
    fireEvent.change(target, { target: { value: second } });
    expect(within(dialog).getByText(/File đã nhận vẫn ở first@example.com; file mới sẽ vào second@example.com/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận chuyển tài khoản' })); await flush();
    expect(target).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Thử lại chuyển tài khoản' })); await flush();
    const calls = vi.mocked(api.changeShareAccount).mock.calls;
    expect(calls[0][1]).toEqual({ accountId: second, expectedAccountId: first });
    expect(calls[1][1]).toBe(calls[0][1]);
    expect(calls[0][1]).not.toHaveProperty('requestId');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(links).getByText('second@example.com')).toBeInTheDocument();
  });

  it('does not retry a stale CAS and restores focus on Escape', async () => {
    const api = fixture(); vi.mocked(api.changeShareAccount).mockRejectedValue(new ApiError('SHARE_ACCOUNT_CHANGED', 409, false));
    render(<AdminDashboard api={api} />); await flush();
    const trigger = screen.getByRole('button', { name: 'Chuyển tài khoản cho link Studio' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận chuyển tài khoản' })); await flush();
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('làm mới danh sách');
    expect(screen.getByRole('button', { name: 'Thử lại chuyển tài khoản' })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(trigger).toHaveFocus();
    expect(api.changeShareAccount).toHaveBeenCalledOnce();
  });
});

describe('Google callback banner at the admin login boundary', () => {
  it('keeps an allowlisted message through login and cleans URL without losing history, query or hash', async () => {
    window.history.replaceState({ keep: true }, '', '/admin?google=error&code=SCOPE_NOT_GRANTED&state=secret&filter=recent#accounts');
    const api = fixture(); vi.mocked(api.authSession).mockRejectedValue(new ApiError('AUTH_REQUIRED', 401, false));
    render(<StrictMode><App api={api} path="/admin" /></StrictMode>); await flush();
    expect(screen.getByText(/đánh dấu ô quyền Google Drive/)).toBeInTheDocument();
    expect(window.location.search).toBe('?filter=recent'); expect(window.location.hash).toBe('#accounts');
    expect(window.history.state).toEqual({ keep: true });
    expect(api.listGoogleAccounts).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Mật khẩu Admin'), { target: { value: 'password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập Admin' })); await flush();
    expect(screen.getByText(/đánh dấu ô quyền Google Drive/)).toBeInTheDocument();
    expect(api.listGoogleAccounts).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Đóng thông báo Google' }));
    expect(screen.queryByText(/đánh dấu ô quyền Google Drive/)).not.toBeInTheDocument();
  });

  it.each(['error&code=private-secret', 'error&code=__proto__', 'error&code=OAUTH_DENIED&code=private-secret', 'connected'])('only renders safe fixed callback copy for %s', async (query) => {
    window.history.replaceState(null, '', `/admin?google=${query}&error_description=private-secret`);
    render(<App api={fixture()} path="/admin" />); await flush();
    expect(screen.queryByText(/private-secret|__proto__/)).not.toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(screen.getByRole('button', { name: 'Đóng thông báo Google' })).toBeInTheDocument();
  });

  it('does not consume callback parameters or load accounts on the sender route', async () => {
    window.history.replaceState(null, '', '/s/studio?google=connected');
    const api = fixture(); vi.spyOn(api, 'getShare').mockResolvedValue(share);
    render(<App api={api} path="/s/studio" />); await flush();
    expect(screen.getByLabelText('Tên người gửi')).toBeInTheDocument();
    expect(api.listGoogleAccounts).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?google=connected');
    expect(screen.queryByRole('button', { name: 'Đóng thông báo Google' })).not.toBeInTheDocument();
  });
});

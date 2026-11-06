import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleAccounts } from '../web/GoogleAccounts';
import { ApiClient, ApiError } from '../web/api';
import type { GoogleAccountDto, GoogleClientResponse } from '../shared/contracts';

const client: GoogleClientResponse = { configured: false, source: null, clientIdHint: null, redirectUri: 'https://gather.example/api/admin/google/callback' };
const account = (id: string, changes: Partial<GoogleAccountDto> = {}): GoogleAccountDto => ({ id, email: `${id}@example.com`, displayName: `Nhóm ${id}`, status: 'active', isDefault: false, rootFolderId: 'root', shareCount: 0, quota: null, ...changes });
function fixture(accounts: GoogleAccountDto[] = [], configured: GoogleClientResponse = client) {
  const api = new ApiClient();
  vi.spyOn(api, 'getGoogleClient').mockResolvedValue(configured);
  vi.spyOn(api, 'listGoogleAccounts').mockResolvedValue({ accounts });
  vi.spyOn(api, 'connectGoogleAccount').mockResolvedValue();
  vi.spyOn(api, 'putGoogleClient').mockResolvedValue({ ...client, configured: true, source: 'db', clientIdHint: '123…', warnings: [] });
  vi.spyOn(api, 'checkGoogleAccount').mockResolvedValue(account('one'));
  vi.spyOn(api, 'setDefaultGoogleAccount').mockResolvedValue(account('one', { isDefault: true }));
  vi.spyOn(api, 'setGoogleAccountDisabled').mockResolvedValue(account('one', { status: 'disabled' }));
  vi.spyOn(api, 'deleteGoogleAccount').mockResolvedValue({ revoked: true });
  return api;
}
const configured = { ...client, configured: true, source: 'db' as const, clientIdHint: '123…' };
async function flush() { await act(async () => { await Promise.resolve(); }); }
function fillPaste() {
  fireEvent.change(screen.getByLabelText('Mã ứng dụng (Client ID)'), { target: { value: 'client-id' } });
  fireEvent.change(screen.getByLabelText('Bí mật ứng dụng (Client Secret)'), { target: { value: 'private-secret' } });
  fireEvent.change(screen.getByLabelText('Mật khẩu quản trị hiện tại'), { target: { value: 'private-password' } });
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Google setup and account management', () => {
  it('shows four setup steps, same project/Production guidance and a readonly copyable redirect', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<GoogleAccounts api={fixture()} />); await flush();
    expect(screen.getByRole('list', { name: 'Quy trình thiết lập Google Drive' }).querySelectorAll(':scope > li')).toHaveLength(4);
    expect(screen.getByText(/chọn cùng dự án/)).toBeInTheDocument();
    expect(screen.getByText(/Production/)).toHaveTextContent('7 ngày');
    expect(screen.getByRole('link', { name: /Google Cloud Console/ })).toHaveAttribute('rel', 'noreferrer');
    expect(screen.getByLabelText('URI chuyển hướng')).toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button', { name: 'Sao chép URI' })); await flush();
    expect(writeText).toHaveBeenCalledWith(client.redirectUri);
    expect(screen.getByRole('button', { name: 'Kết nối tài khoản Google' })).toBeDisabled();
  });

  it('focuses/selects redirect when clipboard fails so keyboard users can copy manually', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('blocked')) } });
    render(<GoogleAccounts api={fixture()} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Sao chép URI' })); await flush();
    const input = screen.getByLabelText('URI chuyển hướng') as HTMLInputElement;
    expect(input).toHaveFocus(); expect(input.selectionEnd).toBe(client.redirectUri.length);
    expect(screen.getByText(/sao chép thủ công/)).toBeInTheDocument();
  });

  it('submits paste with reauthentication once, clears credentials immediately and enables connect', async () => {
    const api = fixture(); const onRefresh = vi.fn(); const onAccountsChange = vi.fn();
    vi.mocked(api.putGoogleClient).mockImplementation(async () => {
      vi.mocked(api.getGoogleClient).mockResolvedValue(configured);
      return { ...configured, warnings: [] };
    });
    render(<GoogleAccounts api={api} onRefresh={onRefresh} onAccountsChange={onAccountsChange} />); await flush();
    fillPaste();
    expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveAttribute('type', 'password');
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' }));
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveValue('');
    await flush();
    expect(api.putGoogleClient).toHaveBeenCalledExactlyOnceWith({ clientId: 'client-id', clientSecret: 'private-secret', currentPassword: 'private-password' }, expect.any(AbortSignal));
    expect(screen.getByRole('heading', { name: 'Tài khoản Google' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Kết nối tài khoản Google' })).toBeEnabled();
    expect(onRefresh).toHaveBeenCalledOnce(); expect(onAccountsChange).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối tài khoản Google' })); await flush();
    expect(api.connectGoogleAccount).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(document.body).not.toHaveTextContent('private-secret');
  });

  it('accepts JSON, exposes missing redirect warning and clears JSON/password after save', async () => {
    const api = fixture();
    vi.mocked(api.putGoogleClient).mockResolvedValue({ ...configured, warnings: ['REDIRECT_URI_MISSING'] });
    render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('radio', { name: 'Dán nội dung JSON' }));
    const json = '{"web":{"client_id":"id","client_secret":"secret"}}';
    fireEvent.change(screen.getByLabelText('Nội dung JSON của ứng dụng Web'), { target: { value: json } });
    fireEvent.change(screen.getByLabelText('Mật khẩu quản trị hiện tại'), { target: { value: 'password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' })); await flush();
    expect(api.putGoogleClient).toHaveBeenCalledWith({ json, currentPassword: 'password' }, expect.any(AbortSignal));
    expect(screen.getByText(/JSON chưa có URI/)).toBeInTheDocument();
    expect(screen.queryByDisplayValue(json)).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('password')).not.toBeInTheDocument();
  });

  it('clears failed credentials, allowlists errors, and never displays raw response secrets', async () => {
    const api = fixture(); vi.mocked(api.putGoogleClient).mockRejectedValue(new Error('private-secret private-password'));
    render(<GoogleAccounts api={api} />); await flush(); fillPaste();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' })); await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Chưa thể hoàn tất yêu cầu');
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveValue('');
    expect(document.body).not.toHaveTextContent('private-secret');
    expect(document.body).not.toHaveTextContent('private-password');
  });

  it('makes env client/accounts readonly while retaining check/default', async () => {
    const api = fixture([account('env')], { ...configured, source: 'env' });
    render(<GoogleAccounts api={api} />); await flush();
    expect(screen.getByText(/Cấu hình chỉ đọc/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thay cấu hình ứng dụng' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Mật khẩu quản trị hiện tại')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Xóa env@example.com' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tắt env@example.com' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mặc định env@example.com' })); await flush();
    expect(api.setDefaultGoogleAccount).toHaveBeenCalledWith('env', expect.any(AbortSignal));
  });

  it.each([
    ['owner@example.com', 'Owner', 'owner@example.com'],
    [null, '', 'Tài khoản từ biến môi trường'],
  ])('uses the env email or friendly fallback as its heading (%s)', async (email, displayName, label) => {
    render(<GoogleAccounts api={fixture([account('env', { email, displayName })], configured)} />); await flush();
    expect(screen.getByRole('heading', { name: label })).toBeInTheDocument();
    expect(screen.getByText('Biến môi trường', { exact: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Kiểm tra ${label}` })).toBeInTheDocument();
    if (displayName) expect(screen.getByText(displayName, { exact: true })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\bEnvironment\b|\benv\b|null/u);
  });

  it('distinguishes unknown, unlimited, zero capacity, zero usage, and huge quotas', async () => {
    render(<GoogleAccounts api={fixture([
      account('unknown'), account('unlimited', { quota: { limit: null, usage: '100' } }),
      account('zero', { quota: { limit: '0', usage: '0' } }),
      account('empty', { quota: { limit: '100', usage: '0' } }),
      account('huge', { quota: { limit: '99999999999999999999', usage: '1' } }),
      account('usage-unknown', { quota: { limit: '100', usage: null } }),
    ], configured)} />); await flush();
    expect(screen.getByText(/Dung lượng: chưa biết/)).toBeInTheDocument();
    expect(screen.getByText(/Không giới hạn dung lượng/)).toBeInTheDocument();
    expect(screen.getByText('Đã hết dung lượng khả dụng.')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Dung lượng đã dùng của zero@example.com' })).toHaveAttribute('value', '100');
    expect(screen.getByRole('progressbar', { name: 'Dung lượng đã dùng của empty@example.com' })).toHaveAttribute('value', '0');
    expect(screen.getAllByRole('progressbar')).toHaveLength(3);
    expect(document.body.textContent).not.toMatch(/NaN|Infinity/);
  });

  it('renders status/default and runs check, disable, enable, reconnect with refreshed callbacks', async () => {
    const api = fixture([account('one', { isDefault: true }), account('off', { status: 'disabled' }), account('reauth', { status: 'needs_reauth' }), account('pending', { status: 'provisioning' })], configured);
    const onRefresh = vi.fn(); render(<GoogleAccounts api={api} onRefresh={onRefresh} />); await flush();
    expect(screen.getByText('★ Mặc định')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Đặt mặc định one@example.com' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Đặt mặc định reauth@example.com' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra one@example.com' })); await flush();
    expect(api.checkGoogleAccount).toHaveBeenCalledWith('one', expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('button', { name: 'Tắt one@example.com' })); await flush();
    expect(api.setGoogleAccountDisabled).toHaveBeenCalledWith('one', true, expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('button', { name: 'Bật off@example.com' })); await flush();
    expect(api.setGoogleAccountDisabled).toHaveBeenCalledWith('off', false, expect.any(AbortSignal));
    fireEvent.click(screen.getByRole('button', { name: 'Kết nối lại reauth@example.com' })); await flush();
    expect(api.connectGoogleAccount).toHaveBeenCalled(); expect(onRefresh).toHaveBeenCalledTimes(4);
    expect(screen.getByText('Đang tạo thư mục')).toBeInTheDocument();
  });

  it('shows accessible per-account error badges with safe descriptions distinct from disabled/reauth', async () => {
    render(<GoogleAccounts api={fixture([
      account('failed', { health: { state: 'error', errorCode: 'DRIVE_UNAVAILABLE' } }),
      account('full', { health: { state: 'error', errorCode: 'DRIVE_QUOTA_EXCEEDED' } }),
      account('auth', { health: { state: 'error', errorCode: 'DRIVE_AUTH_UNAVAILABLE' } }),
      account('healthy', { health: { state: 'connected' } }),
      account('off', { status: 'disabled', health: { state: 'unknown' } }),
      account('reauth', { status: 'needs_reauth', health: { state: 'unknown' } }),
    ], configured)} />); await flush();
    expect(screen.getAllByText('Lỗi', { exact: true })).toHaveLength(3);
    expect(screen.getByRole('status', { name: /Lỗi Drive của failed@example.com/ })).toHaveTextContent('Drive tạm thời không khả dụng');
    expect(screen.getByRole('status', { name: /Lỗi Drive của full@example.com/ })).toHaveTextContent('Đã hết dung lượng');
    expect(screen.getByRole('status', { name: /Lỗi Drive của auth@example.com/ })).toHaveTextContent('Không thể xác thực');
    expect(screen.queryByRole('status', { name: /Lỗi Drive của healthy/ })).not.toBeInTheDocument();
    expect(screen.getByText('Đã tắt')).toBeInTheDocument();
    expect(screen.getByText('Cần cấp quyền lại')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('DRIVE_UNAVAILABLE');
  });

  it('confirms deletion, explains ACCOUNT_IN_USE and reports best-effort revoke failures', async () => {
    const api = fixture([account('one')], configured); const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.deleteGoogleAccount).mockRejectedValueOnce(new ApiError('ACCOUNT_IN_USE', 409, false)).mockResolvedValue({ revoked: false });
    render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa one@example.com' })); await flush();
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('File đã tải lên vẫn ở nguyên'));
    expect(screen.getByRole('alert')).toHaveTextContent('chuyển các link');
    fireEvent.click(screen.getByRole('button', { name: 'Xóa one@example.com' })); await flush();
    expect(screen.getByText(/chưa thu hồi được quyền ở Google/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tài khoản Google' })).toHaveFocus();
    confirm.mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Xóa one@example.com' })); await flush();
    expect(api.deleteGoogleAccount).toHaveBeenCalledTimes(2);
  });

  it('warns before changing configured client and clears fields on cancel/mode changes', async () => {
    const api = fixture([account('one')], configured); const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' })); fillPaste();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('mọi tài khoản')); expect(api.putGoogleClient).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: 'Dán nội dung JSON' }));
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Hủy thay đổi' }));
    expect(screen.queryByLabelText('Nội dung JSON của ứng dụng Web')).not.toBeInTheDocument();
  });

  it('locks duplicate actions and aborts requests/unmount without retaining credential fields', async () => {
    const api = fixture(); let finish!: () => void;
    vi.mocked(api.putGoogleClient).mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ...configured, warnings: [] }); }));
    const view = render(<GoogleAccounts api={api} />); await flush(); fillPaste();
    const form = screen.getByRole('button', { name: 'Lưu cấu hình' }).closest('form')!;
    fireEvent.submit(form); fireEvent.submit(form);
    expect(api.putGoogleClient).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Lưu cấu hình' })).toBeDisabled();
    const signal = vi.mocked(api.putGoogleClient).mock.calls[0][1];
    view.unmount(); expect(signal?.aborted).toBe(true); finish(); await flush();
    render(<GoogleAccounts api={api} />); await flush();
    expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveValue('');
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
  });

  it('offers retry on load failure without exposing untrusted errors', async () => {
    const api = fixture(); vi.mocked(api.getGoogleClient).mockRejectedValueOnce(new Error('unsafe-token'));
    render(<GoogleAccounts api={api} />); await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Chưa thể hoàn tất yêu cầu');
    expect(screen.getByRole('button', { name: 'Kết nối tài khoản Google' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới tài khoản' })); await flush();
    expect(within(screen.getByRole('region', { name: 'Tài khoản Google' })).getByLabelText('URI chuyển hướng')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });
});

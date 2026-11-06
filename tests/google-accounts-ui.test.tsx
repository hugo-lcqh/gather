import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_GOOGLE_CLIENT_JSON_BYTES } from '../shared/contracts';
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
  fireEvent.click(screen.getByRole('radio', { name: 'Mã & bí mật' }));
  fireEvent.change(screen.getByLabelText('Mã ứng dụng (Client ID)'), { target: { value: 'client-id' } });
  fireEvent.change(screen.getByLabelText('Bí mật ứng dụng (Client Secret)'), { target: { value: 'private-secret' } });
  fireEvent.change(screen.getByLabelText('Mật khẩu quản trị hiện tại'), { target: { value: 'private-password' } });
}
const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
// Model only native open state in jsdom, leaving focus/keyboard/busy behavior to production code.
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute('open', ''); } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute('open'); } });
});
afterAll(() => {
  if (showModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModal); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  if (close) Object.defineProperty(HTMLDialogElement.prototype, 'close', close); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard); else Reflect.deleteProperty(navigator, 'clipboard');
});

/** Retains queued callbacks deliberately: abort/null handlers alone cannot make these tests pass. */
function controlledReaders() {
  const instances: ControlledReader[] = [];
  class ControlledReader {
    static readonly LOADING = 1;
    readyState = 0;
    result: string | ArrayBuffer | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    queuedLoad: (() => void) | null = null;
    queuedError: (() => void) | null = null;
    abort = vi.fn(() => { this.readyState = 2; this.onabort?.(); });
    readAsText = vi.fn((_file: File) => { this.readyState = 1; this.queuedLoad = this.onload; this.queuedError = this.onerror; });
    constructor() { instances.push(this); }
    complete(result: string | ArrayBuffer | null) { this.result = result; this.readyState = 2; this.queuedLoad?.(); }
    fail() { this.readyState = 2; this.queuedError?.(); }
  }
  vi.stubGlobal('FileReader', ControlledReader);
  return instances;
}
function chooseFiles(files: File[]) { fireEvent.change(screen.getByLabelText('Chọn tệp JSON của ứng dụng Web'), { target: { files } }); }
function fillJson(json = '{"web":{"client_id":"id","client_secret":"file-secret"}}') {
  fireEvent.change(screen.getByLabelText('Nội dung JSON của ứng dụng Web'), { target: { value: json } });
  fireEvent.change(screen.getByLabelText('Mật khẩu quản trị hiện tại'), { target: { value: 'private-password' } });
  return json;
}

describe('Google setup and account management', () => {
  it('shows three Console steps plus the Web application form, Production guidance and a readonly copyable redirect', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<GoogleAccounts api={fixture()} />); await flush();
    expect(screen.getByRole('list', { name: 'Quy trình thiết lập Google Drive' }).querySelectorAll(':scope > li')).toHaveLength(3);
    expect(screen.getByRole('complementary', { name: 'Lưu ứng dụng Web' })).toHaveTextContent('Bước 4');
    expect(screen.getByRole('radio', { name: 'Tệp JSON' })).toBeChecked();
    expect(screen.getByText(/Chọn cùng dự án/)).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('radio', { name: 'Tệp JSON' }));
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

  it('makes env client/accounts readonly and permits only account checking', async () => {
    const api = fixture([account('env')], { ...configured, source: 'env' });
    render(<GoogleAccounts api={api} />); await flush();
    expect(screen.getByText(/Cấu hình chỉ đọc/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thay cấu hình ứng dụng' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Mật khẩu quản trị hiện tại')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Xóa env@example.com' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tắt env@example.com' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Đặt mặc định env@example.com' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bật env@example.com' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Kết nối lại env@example.com' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra env@example.com' })); await flush();
    expect(api.checkGoogleAccount).toHaveBeenCalledExactlyOnceWith('env', expect.any(AbortSignal));
    expect(api.setDefaultGoogleAccount).not.toHaveBeenCalled();
    expect(api.setGoogleAccountDisabled).not.toHaveBeenCalled();
    expect(api.deleteGoogleAccount).not.toHaveBeenCalled();
    expect(api.connectGoogleAccount).not.toHaveBeenCalled();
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
    expect(screen.getByText(/Không có hạn mức dung lượng công bố/)).toBeInTheDocument();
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

  it('requires DOM confirmation, explains ACCOUNT_IN_USE and permits disable without replaying deletion', async () => {
    const api = fixture([account('one', { shareCount: 0 })], configured); const onRefresh = vi.fn();
    vi.mocked(api.deleteGoogleAccount).mockRejectedValueOnce(new ApiError('ACCOUNT_IN_USE', 409, false));
    vi.mocked(api.setGoogleAccountDisabled).mockRejectedValueOnce(new Error('private-token')).mockResolvedValue(account('one', { status: 'disabled' }));
    render(<GoogleAccounts api={api} onRefresh={onRefresh} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa one@example.com' }));
    const dialog = screen.getByRole('dialog', { name: 'Xóa one@example.com khỏi Gather?' });
    expect(dialog).toHaveTextContent('thu hồi quyền ở Google nếu có thể');
    expect(dialog).toHaveTextContent('File và thư mục trong Drive vẫn giữ nguyên, không bị xóa');
    expect(dialog).toHaveTextContent('Nếu cùng tài khoản Google này đang dùng trong biến môi trường, quyền đó cũng có thể bị thu hồi');
    expect(within(dialog).getByRole('heading')).toHaveFocus();
    expect(api.deleteGoogleAccount).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xóa tài khoản' })); await flush();
    const blocked = screen.getByRole('dialog', { name: 'Chưa thể xóa one@example.com' });
    expect(within(blocked).getByRole('alert')).toHaveTextContent('link hoặc lượt tải lên chưa hoàn tất');
    expect(within(blocked).queryByRole('button', { name: 'Xóa tài khoản' })).not.toBeInTheDocument();
    expect(api.deleteGoogleAccount).toHaveBeenCalledExactlyOnceWith('one', expect.any(AbortSignal));
    fireEvent.click(within(blocked).getByRole('button', { name: 'Tắt tài khoản' })); await flush();
    expect(screen.getByRole('dialog')).toHaveAttribute('open'); expect(blocked).toHaveTextContent('Chưa thể hoàn tất yêu cầu');
    expect(document.body).not.toHaveTextContent('private-token');
    expect(api.setGoogleAccountDisabled).toHaveBeenCalledOnce();
    fireEvent.click(within(blocked).getByRole('button', { name: 'Tắt tài khoản' })); await flush();
    expect(api.setGoogleAccountDisabled).toHaveBeenLastCalledWith('one', true, expect.any(AbortSignal));
    expect(api.deleteGoogleAccount).toHaveBeenCalledOnce(); expect(onRefresh).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('reports best-effort revoke failure and restores heading focus when the deleted trigger disappears', async () => {
    const api = fixture([account('one')], configured);
    vi.mocked(api.deleteGoogleAccount).mockImplementation(async () => { vi.mocked(api.listGoogleAccounts).mockResolvedValue({ accounts: [] }); return { revoked: false }; });
    render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa one@example.com' }));
    fireEvent.click(screen.getByRole('button', { name: 'Xóa tài khoản' })); await flush();
    expect(screen.getByText(/chưa thu hồi được quyền ở Google/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tài khoản Google' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Xóa one@example.com' })).not.toBeInTheDocument();
  });

  it.each(['button', 'Escape'])('cancels account deletion via %s without a DELETE and returns focus', async (method) => {
    const api = fixture([account('one')], configured); render(<GoogleAccounts api={api} />); await flush();
    const trigger = screen.getByRole('button', { name: 'Xóa one@example.com' }); trigger.focus(); fireEvent.click(trigger);
    if (method === 'Escape') fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    else fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    await flush(); expect(api.deleteGoogleAccount).not.toHaveBeenCalled(); expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(trigger).toHaveFocus();
  });

  it('warns before changing configured client, clears on dialog cancel and mode changes, and submits only after confirmation', async () => {
    const api = fixture([account('env'), account('one')], configured);
    render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' })); fillPaste();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' }));
    const dialog = screen.getByRole('dialog', { name: 'Thay mã ứng dụng?' });
    expect(dialog).toHaveTextContent('1 tài khoản đã lưu sẽ cần kết nối lại');
    expect(dialog).toHaveTextContent('Giữ cùng dự án Google Cloud'); expect(api.putGoogleClient).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Giữ cấu hình cũ' })); await flush();
    expect(screen.getByLabelText('Mã ứng dụng (Client ID)')).toHaveValue('');
    expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveValue('');
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    fillPaste(); fireEvent.click(screen.getByRole('radio', { name: 'Tệp JSON' }));
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue(''); expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Hủy thay đổi' }));
    expect(screen.queryByLabelText('Nội dung JSON của ứng dụng Web')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' })); fillPaste();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' })); fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục thay' }));
    expect(screen.getByLabelText('Mã ứng dụng (Client ID)')).toHaveValue('');
    expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveValue('');
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue(''); await flush();
    expect(api.putGoogleClient).toHaveBeenCalledExactlyOnceWith({ clientId: 'client-id', clientSecret: 'private-secret', currentPassword: 'private-password' }, expect.any(AbortSignal));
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
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue('');
    fireEvent.click(screen.getByRole('radio', { name: 'Mã & bí mật' }));
    expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveValue('');
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
  });

  it.each([9, 10])('counts only DB accounts toward capacity at %i saved accounts and still allows reconnect', async (count) => {
    const api = fixture([account('env'), ...Array.from({ length: count }, (_, i) => account(`db-${i}`, { status: i === 0 ? 'needs_reauth' : 'active' }))], configured);
    render(<GoogleAccounts api={api} />); await flush();
    expect(screen.getByText(new RegExp(`Còn ${10 - count} chỗ`))).toBeInTheDocument();
    const connect = screen.getByRole('button', { name: 'Kết nối tài khoản Google' });
    const addCard = screen.getByRole('button', { name: /Kết nối tài khoản Google\s*Còn/ });
    for (const button of [connect, addCard]) {
      if (count === 10) { expect(button).toBeDisabled(); fireEvent.click(button); }
      else expect(button).toBeEnabled();
    }
    expect(api.connectGoogleAccount).not.toHaveBeenCalled();
    const reconnect = screen.getByRole('button', { name: 'Kết nối lại db-0@example.com' });
    expect(reconnect).toBeEnabled(); fireEvent.click(reconnect); await flush();
    expect(api.connectGoogleAccount).toHaveBeenCalledOnce();
  });

  it('uses client.source independently of env account identity, and guide toggling never starts editing', async () => {
    render(<GoogleAccounts api={fixture([account('env')], configured)} />); await flush();
    const sidebar = screen.getByRole('complementary', { name: 'Ứng dụng OAuth' });
    expect(sidebar).toHaveTextContent('Trang quản trị, đã mã hóa'); expect(sidebar).toHaveTextContent('123…');
    expect(within(sidebar).getByRole('button', { name: 'Thay cấu hình ứng dụng' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Xem hướng dẫn' }));
    expect(screen.getByRole('list', { name: 'Quy trình thiết lập Google Drive' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ẩn hướng dẫn' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByLabelText('Mật khẩu quản trị hiện tại')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ẩn hướng dẫn' }));
    expect(screen.queryByRole('list', { name: 'Quy trình thiết lập Google Drive' })).not.toBeInTheDocument();
  });

  it('uses friendly account/root fallbacks and never creates a fake folder link for an unready root', async () => {
    render(<GoogleAccounts api={fixture([account('env', { email: null }), account('private-uuid', { email: null, displayName: '', rootFolderId: null })], configured)} />); await flush();
    const env = screen.getByRole('article', { name: 'Tài khoản từ biến môi trường' });
    const db = screen.getByRole('article', { name: 'Tài khoản Google' });
    expect(env).toHaveTextContent('Team Uploads'); expect(db).toHaveTextContent('Thư mục gốc chưa sẵn sàng');
    expect(within(db).queryByRole('link')).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('private-uuid');
  });

  it('sets a non-default active DB account as default and publishes the refreshed account list', async () => {
    const api = fixture([account('one')], configured); const onAccountsChange = vi.fn(); const onRefresh = vi.fn();
    vi.mocked(api.setDefaultGoogleAccount).mockImplementation(async () => {
      const next = account('one', { isDefault: true }); vi.mocked(api.listGoogleAccounts).mockResolvedValue({ accounts: [next] }); return next;
    });
    render(<GoogleAccounts api={api} onAccountsChange={onAccountsChange} onRefresh={onRefresh} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mặc định one@example.com' })); await flush();
    expect(api.setDefaultGoogleAccount).toHaveBeenCalledExactlyOnceWith('one', expect.any(AbortSignal));
    expect(screen.getByRole('button', { name: 'Đặt mặc định one@example.com' })).toBeDisabled();
    expect(onAccountsChange).toHaveBeenLastCalledWith([account('one', { isDefault: true })]); expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('clears all credential modes on switching and restores the edit button after cancel', async () => {
    render(<GoogleAccounts api={fixture([], configured)} />); await flush();
    const edit = screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' }); fireEvent.click(edit); fillPaste();
    fireEvent.click(screen.getByRole('radio', { name: 'Tệp JSON' }));
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue(''); fillJson();
    fireEvent.click(screen.getByRole('radio', { name: 'Mã & bí mật' }));
    expect(screen.getByLabelText('Mã ứng dụng (Client ID)')).toHaveValue(''); expect(screen.getByLabelText('Bí mật ứng dụng (Client Secret)')).toHaveValue('');
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Hủy thay đổi' }));
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' })).toHaveFocus());
    expect(screen.queryByLabelText('Mật khẩu quản trị hiện tại')).not.toBeInTheDocument();
  });

  it('offers manual URI selection if clipboard is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    render(<GoogleAccounts api={fixture()} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Sao chép URI' }));
    const input = screen.getByLabelText('URI chuyển hướng') as HTMLInputElement;
    expect(input).toHaveFocus(); expect(input.selectionStart).toBe(0); expect(input.selectionEnd).toBe(client.redirectUri.length);
  });

  it('does not fake an empty state or permit mutations while a load is pending or has failed', async () => {
    const api = fixture(); let fail!: (error: Error) => void;
    vi.mocked(api.listGoogleAccounts).mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
    render(<GoogleAccounts api={api} />);
    expect(screen.getByRole('region', { name: 'Tài khoản Google' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('heading', { name: 'Chưa có tài khoản Google' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Kết nối tài khoản Google' })).toBeDisabled();
    await act(async () => fail(new Error('private-network-detail')));
    expect(screen.queryByRole('heading', { name: 'Chưa có tài khoản Google' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Nội dung JSON của ứng dụng Web')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Chưa thể hoàn tất yêu cầu');
    expect(document.body).not.toHaveTextContent('private-network-detail'); expect(api.connectGoogleAccount).not.toHaveBeenCalled();
  });

  it('aborts both pending load calls on unmount and ignores their late completion', async () => {
    const api = fixture(); const onAccountsChange = vi.fn(); let finish!: (value: { accounts: GoogleAccountDto[] }) => void;
    vi.mocked(api.listGoogleAccounts).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<GoogleAccounts api={api} onAccountsChange={onAccountsChange} />);
    const clientSignal = vi.mocked(api.getGoogleClient).mock.calls[0][0]; const accountsSignal = vi.mocked(api.listGoogleAccounts).mock.calls[0][0];
    view.unmount(); expect(clientSignal?.aborted).toBe(true); expect(accountsSignal?.aborted).toBe(true);
    await act(async () => finish({ accounts: [account('late')] }));
    expect(onAccountsChange).not.toHaveBeenCalled(); expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });

  it('blocks repeated delete and dismissal while the server response is pending', async () => {
    const api = fixture([account('one')], configured); let finish!: () => void;
    vi.mocked(api.deleteGoogleAccount).mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ revoked: true }); }));
    render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa one@example.com' })); const dialog = screen.getByRole('dialog'); const form = dialog.querySelector('form')!;
    fireEvent.submit(form); fireEvent.submit(form); fireEvent.keyDown(dialog, { key: 'Escape' }); fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(api.deleteGoogleAccount).toHaveBeenCalledOnce(); expect(dialog).toHaveAttribute('aria-busy', 'true');
    expect(within(dialog).getByRole('button', { name: 'Hủy' })).toBeDisabled(); expect(dialog).toHaveAttribute('open');
    await act(async () => finish()); expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not offer another disable for an already disabled ACCOUNT_IN_USE account', async () => {
    const api = fixture([account('one', { status: 'disabled' })], configured);
    vi.mocked(api.deleteGoogleAccount).mockRejectedValue(new ApiError('ACCOUNT_IN_USE', 409, false));
    render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa one@example.com' })); fireEvent.click(screen.getByRole('button', { name: 'Xóa tài khoản' })); await flush();
    const dialog = screen.getByRole('dialog', { name: 'Chưa thể xóa one@example.com' });
    expect(within(dialog).queryByRole('button', { name: 'Tắt tài khoản' })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Đóng' })); await flush();
    expect(api.setGoogleAccountDisabled).not.toHaveBeenCalled(); expect(api.deleteGoogleAccount).toHaveBeenCalledOnce();
  });

  it.each([
    [new ApiError('AUTH_REQUIRED', 401, false), 'Không thể xác thực. Kiểm tra mật khẩu quản trị'],
    [new ApiError('OAUTH_CLIENT_NOT_WEB', 400, false), 'Cần JSON của ứng dụng Web'],
    [new ApiError('OAUTH_CLIENT_FROM_ENV', 409, false), 'Đang dùng cấu hình ứng dụng OAuth từ biến môi trường'],
    [new Error('private-secret private-password'), 'Chưa thể hoàn tất yêu cầu'],
  ])('clears JSON/password on failed PUT and never automatically replays it (%s)', async (error, safeMessage) => {
    const api = fixture(); vi.mocked(api.putGoogleClient).mockRejectedValue(error);
    render(<GoogleAccounts api={api} />); await flush(); const json = fillJson();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' }));
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue(''); expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    await flush(); expect(screen.getByRole('alert')).toHaveTextContent(safeMessage);
    expect(api.putGoogleClient).toHaveBeenCalledExactlyOnceWith({ json, currentPassword: 'private-password' }, expect.any(AbortSignal));
    await flush(); expect(api.putGoogleClient).toHaveBeenCalledOnce();
    expect(document.body).not.toHaveTextContent('file-secret'); expect(document.body).not.toHaveTextContent('private-password');
  });

  it.each([
    ['a'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES), true],
    ['a'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES + 1), false],
    ['é'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES / 2), true],
    ['é'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES / 2 + 1), false],
    ['📁'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES / 4), true],
    ['📁'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES / 4 + 1), false],
  ])('enforces UTF-8 bytes on pasted JSON at the exact boundary (%#)', async (json, allowed) => {
    const api = fixture(); render(<GoogleAccounts api={api} />); await flush(); fillJson(json);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' })); await flush();
    if (allowed) expect(api.putGoogleClient).toHaveBeenCalledExactlyOnceWith({ json, currentPassword: 'private-password' }, expect.any(AbortSignal));
    else { expect(api.putGoogleClient).not.toHaveBeenCalled(); expect(screen.getByRole('alert')).toHaveTextContent('Nội dung JSON vượt giới hạn 16 KiB'); }
  });

  it.each([
    [[], 'Chọn đúng một tệp JSON'],
    [[new File(['one'], 'one.json'), new File(['two'], 'two.json')], 'Chọn đúng một tệp JSON'],
    [[new File([], 'empty.json')], 'Chọn tệp .json không rỗng'],
    [[new File(['private-content'], 'private-name.txt', { type: 'application/json' })], 'Chọn tệp .json không rỗng'],
    [[new File(['x'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES + 1)], 'private-name.json')], 'Tệp JSON vượt giới hạn 16 KiB'],
  ])('rejects invalid file selection before reading (%#)', async (files, message) => {
    const readers = controlledReaders(); const api = fixture(); render(<GoogleAccounts api={api} />); await flush();
    chooseFiles(files); expect(readers).toHaveLength(0); expect(api.putGoogleClient).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(message); expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue('');
    expect(document.body).not.toHaveTextContent('private-name'); expect(document.body).not.toHaveTextContent('private-content');
  });

  it('allows keyboard file upload regardless of MIME hint, locks save while reading, resets input and submits the original JSON only on save', async () => {
    const user = userEvent.setup({ applyAccept: false }); const readers = controlledReaders(); const api = fixture();
    render(<GoogleAccounts api={api} />); await flush();
    const input = screen.getByLabelText('Chọn tệp JSON của ứng dụng Web') as HTMLInputElement;
    expect(input).toHaveAttribute('accept', '.json,application/json'); expect(input).not.toHaveAttribute('multiple');
    const file = new File(['{}'], 'private-name.JSON', { type: 'text/plain' }); await user.upload(input, file);
    expect(input.value).toBe(''); expect(readers).toHaveLength(1); expect(readers[0].readAsText).toHaveBeenCalledExactlyOnceWith(file);
    const save = screen.getByRole('button', { name: 'Lưu cấu hình' });
    expect(save).toBeDisabled(); expect(save.closest('form')).toHaveAttribute('aria-busy', 'true');
    fireEvent.submit(save.closest('form')!); expect(api.putGoogleClient).not.toHaveBeenCalled();
    const json = '{"web":{"client_secret":"file-secret"}}'; act(() => readers[0].complete(json));
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue(json); expect(save).toBeEnabled();
    expect(api.putGoogleClient).not.toHaveBeenCalled();
    await user.upload(input, file); expect(readers).toHaveLength(2); act(() => readers[1].complete(json));
    fireEvent.change(screen.getByLabelText('Mật khẩu quản trị hiện tại'), { target: { value: 'private-password' } });
    fireEvent.click(save); expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue(''); await flush();
    expect(api.putGoogleClient).toHaveBeenCalledExactlyOnceWith({ json, currentPassword: 'private-password' }, expect.any(AbortSignal));
    expect(document.body).not.toHaveTextContent('private-name.JSON');
  });

  it('accepts a dropped file but rejects multiple drops with the same selection guard', async () => {
    const readers = controlledReaders(); render(<GoogleAccounts api={fixture()} />); await flush();
    const drop = screen.getByLabelText('Chọn tệp JSON của ứng dụng Web').closest('label')!;
    fireEvent.drop(drop, { dataTransfer: { files: [new File(['{}'], 'one.json')] } }); expect(readers).toHaveLength(1);
    fireEvent.drop(drop, { dataTransfer: { files: [new File(['{}'], 'one.json'), new File(['{}'], 'two.json')] } });
    expect(readers[0].abort).toHaveBeenCalledOnce(); expect(readers).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Chọn đúng một tệp JSON');
  });

  it.each(['', null, new ArrayBuffer(2), 'é'.repeat(MAX_GOOGLE_CLIENT_JSON_BYTES / 2 + 1)])('validates decoded file result and UTF-8 bytes, not only file.size (%#)', async (result) => {
    const readers = controlledReaders(); const api = fixture(); render(<GoogleAccounts api={api} />); await flush();
    chooseFiles([new File(['{}'], 'small.json')]); act(() => readers[0].complete(result));
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue('');
    expect(screen.getByRole('alert')).toHaveTextContent(typeof result === 'string' && result.length ? 'Nội dung JSON vượt giới hạn 16 KiB' : 'Không thể đọc nội dung tệp JSON');
    expect(api.putGoogleClient).not.toHaveBeenCalled(); expect(screen.getByRole('button', { name: 'Lưu cấu hình' })).toBeEnabled();
  });

  it('shows a safe read failure without logging or persisting file names/content/errors', async () => {
    const log = vi.spyOn(console, 'log'); const warn = vi.spyOn(console, 'warn'); const error = vi.spyOn(console, 'error');
    const storage = vi.spyOn(Storage.prototype, 'setItem'); const push = vi.spyOn(history, 'pushState'); const replace = vi.spyOn(history, 'replaceState');
    const readers = controlledReaders(); const api = fixture(); render(<GoogleAccounts api={api} />); await flush();
    chooseFiles([new File(['private-content'], 'private-name.json')]); act(() => readers[0].fail());
    expect(screen.getByRole('alert')).toHaveTextContent('Không thể đọc tệp JSON. Hãy chọn lại tệp.');
    fillJson('{"private-secret":"private-value"}'); fireEvent.click(screen.getByRole('button', { name: 'Xóa nội dung' }));
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue(''); expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    expect(document.body.textContent).not.toMatch(/private-(content|name|secret|value)/);
    expect(log).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
    expect(storage).not.toHaveBeenCalled(); expect(push).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled(); expect(api.putGoogleClient).not.toHaveBeenCalled();
  });

  it('handles readAsText throwing safely and accepts a retry only when the user chooses another file', async () => {
    class ThrowingReader {
      static readonly LOADING = 1;
      readyState = 0;
      onload = null; onerror = null; onabort = null;
      readAsText() { throw new Error('private-read-error private-name'); }
    }
    vi.stubGlobal('FileReader', ThrowingReader); const api = fixture(); render(<GoogleAccounts api={api} />); await flush();
    chooseFiles([new File(['{}'], 'private-name.json')]);
    expect(screen.getByRole('alert')).toHaveTextContent('Không thể đọc tệp JSON. Hãy chọn lại tệp.');
    expect(screen.getByRole('button', { name: 'Lưu cấu hình' })).toBeEnabled(); expect(document.body).not.toHaveTextContent('private-read-error');
    const readers = controlledReaders(); chooseFiles([new File(['{}'], 'retry.json')]); act(() => readers[0].complete('{}'));
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue('{}'); expect(screen.getByRole('alert')).toBeEmptyDOMElement(); expect(api.putGoogleClient).not.toHaveBeenCalled();
  });

  it('aborts superseded readers and rejects captured late load/error events after a newer result', async () => {
    const readers = controlledReaders(); render(<GoogleAccounts api={fixture()} />); await flush();
    chooseFiles([new File(['old'], 'old.json')]); chooseFiles([new File(['new'], 'new.json')]);
    expect(readers[0].abort).toHaveBeenCalledOnce(); expect(readers[0].onload).toBeNull();
    act(() => readers[1].complete('new-json')); act(() => readers[0].complete('old-secret')); act(() => readers[0].fail());
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue('new-json'); expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    expect(document.body).not.toHaveTextContent('old-secret');
  });

  it.each(['mode', 'clear', 'paste', 'unmount', 'cancel-edit'])('invalidates pending readers on %s and never resurrects credentials from queued callbacks', async (action) => {
    const readers = controlledReaders(); const api = fixture([], action === 'cancel-edit' ? configured : client);
    const view = render(<GoogleAccounts api={api} />); await flush();
    if (action === 'cancel-edit') fireEvent.click(screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' }));
    chooseFiles([new File(['private-content'], 'private-name.json')]);
    fireEvent.change(screen.getByLabelText('Mật khẩu quản trị hiện tại'), { target: { value: 'private-password' } });
    if (action === 'mode') fireEvent.click(screen.getByRole('radio', { name: 'Mã & bí mật' }));
    else if (action === 'clear') fireEvent.click(screen.getByRole('button', { name: 'Xóa nội dung' }));
    else if (action === 'paste') fillJson('new-pasted-json');
    else if (action === 'cancel-edit') fireEvent.click(screen.getByRole('button', { name: 'Hủy thay đổi' }));
    else view.unmount();
    expect(readers[0].abort).toHaveBeenCalledOnce(); expect(readers[0].onload).toBeNull(); expect(readers[0].onerror).toBeNull(); expect(readers[0].onabort).toBeNull();
    act(() => readers[0].complete('late-secret')); act(() => readers[0].fail());
    if (action === 'unmount') { render(<GoogleAccounts api={api} />); await flush(); }
    if (action === 'mode') fireEvent.click(screen.getByRole('radio', { name: 'Tệp JSON' }));
    if (action === 'cancel-edit') fireEvent.click(screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' }));
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue(action === 'paste' ? 'new-pasted-json' : '');
    if (action !== 'paste') expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    expect(document.body).not.toHaveTextContent('late-secret'); expect(api.putGoogleClient).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });

  it('prevents an already completed reader from overwriting cleared credentials after submit', async () => {
    const readers = controlledReaders(); const api = fixture(); let finish!: () => void;
    vi.mocked(api.putGoogleClient).mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ ...configured, warnings: [] }); }));
    render(<GoogleAccounts api={api} />); await flush(); chooseFiles([new File(['{}'], 'one.json')]);
    const json = '{"web":{"client_secret":"file-secret"}}'; act(() => readers[0].complete(json));
    fireEvent.change(screen.getByLabelText('Mật khẩu quản trị hiện tại'), { target: { value: 'private-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' })); act(() => readers[0].complete('late-secret'));
    expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue(''); expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue('');
    expect(api.putGoogleClient).toHaveBeenCalledExactlyOnceWith({ json, currentPassword: 'private-password' }, expect.any(AbortSignal));
    await act(async () => finish()); expect(document.body).not.toHaveTextContent('late-secret');
  });

  it('clears JSON/password on Escape from client confirmation without retaining a payload for replay', async () => {
    const api = fixture([account('one')], configured); render(<GoogleAccounts api={api} />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Thay cấu hình ứng dụng' })); fillJson(); fireEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }); await flush();
    expect(api.putGoogleClient).not.toHaveBeenCalled(); expect(screen.getByLabelText('Nội dung JSON của ứng dụng Web')).toHaveValue('');
    expect(screen.getByLabelText('Mật khẩu quản trị hiện tại')).toHaveValue(''); expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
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

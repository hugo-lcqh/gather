import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminDashboard, parseDriveFolder } from '../web/AdminDashboard';
import { ApiClient, ApiError } from '../web/api';
import type { AdminShareDto } from '../shared/contracts';

const now = '2026-11-04T10:00:00Z';
const share: AdminShareDto = { id: 'share-1', slug: 'event', title: 'Ngày hội', folderId: 'child-1', active: true, requiresPasscode: false, createdAt: now, expiresAt: null, maxFileBytes: 1024 ** 3 };
function fixture(shares: AdminShareDto[] = []) {
  const api = new ApiClient();
  vi.spyOn(api, 'listShares').mockResolvedValue({ shares });
  vi.spyOn(api, 'getGoogleClient').mockResolvedValue({ configured: false, source: null, clientIdHint: null, redirectUri: 'https://gather.example/api/admin/google/callback' });
  vi.spyOn(api, 'listGoogleAccounts').mockResolvedValue({ accounts: [{ id: 'env', email: 'env@example.com', displayName: 'Drive từ env', status: 'active', isDefault: true, rootFolderId: 'root', shareCount: 0, quota: null }] });
  vi.spyOn(api, 'getAnalytics').mockRejectedValue(new ApiError('DRIVE_UNAVAILABLE', 503, true));
  vi.spyOn(api, 'listUploaders').mockResolvedValue({ generatedAt: now, uploaders: [], nextCursor: null });
  vi.spyOn(api, 'listAdminUploads').mockResolvedValue({ generatedAt: now, uploads: [], nextCursor: null });
  vi.spyOn(api, 'getDriveStatus').mockResolvedValue({ generatedAt: now, scope: 'default', shareId: null, state: 'unknown', checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null });
  const create = vi.spyOn(api, 'createShare').mockResolvedValue(share);
  return { api, create };
}
async function flush() { await act(async () => { await Promise.resolve(); }); }
const auto = () => screen.getByRole('radio', { name: 'Tạo thư mục mới' });
const manual = () => screen.getByRole('radio', { name: 'Nhập Folder ID / URL thủ công' });
const title = () => screen.getByLabelText('Tên link');
const pin = () => screen.getByLabelText(/Mã PIN/);
function submit() { fireEvent.click(screen.getByRole('button', { name: 'Tạo link chia sẻ' })); }
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('share destination and recovery', () => {
  it('defaults to accessible auto mode, normalizes Unicode and omits hidden folder values', async () => {
    const { api, create } = fixture(); render(<AdminDashboard api={api} />); await flush();
    expect(screen.getByRole('group', { name: 'Thư mục lưu' })).toBeInTheDocument();
    expect(auto()).toBeChecked();
    expect(screen.queryByLabelText('Google Drive Folder ID / URL')).not.toBeInTheDocument();
    fireEvent.click(manual());
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: 'hidden-folder' } });
    fireEvent.click(auto());
    fireEvent.change(title(), { target: { value: '  Ngày hội  ' } });
    expect(screen.getByText('Team Uploads / Ngày hội')).toBeInTheDocument();
    submit(); await flush();
    expect(create).toHaveBeenCalledWith({ title: 'Ngày hội', folderMode: 'auto', accountId: 'env', maxFileBytes: 10 * 1024 ** 3 }, expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
    expect(create.mock.calls[0][0]).not.toHaveProperty('folderId');
    expect(title()).toHaveValue(''); expect(auto()).toBeChecked();
  });

  it.each(['folder_123', 'https://drive.google.com/drive/u/0/folders/folder_123', 'https://drive.google.com/open?id=folder_123'])('keeps manual parser behavior for %s and resets to auto on success', async (folder) => {
    const { api, create } = fixture(); render(<AdminDashboard api={api} />); await flush();
    fireEvent.click(manual());
    fireEvent.change(title(), { target: { value: 'Manual / title' } });
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: folder } });
    fireEvent.change(pin(), { target: { value: '1234' } });
    submit(); await flush();
    expect(create).toHaveBeenCalledWith({ title: 'Manual / title', folderMode: 'manual', folderId: 'folder_123', accountId: 'env', maxFileBytes: 10 * 1024 ** 3, passcode: '1234' }, expect.any(String));
    expect(auto()).toBeChecked(); expect(pin()).toHaveValue('');
  });

  it('does not fall back to auto for invalid manual destinations and preserves unsubmitted values across modes', async () => {
    const { api, create } = fixture(); render(<AdminDashboard api={api} />); await flush();
    fireEvent.change(title(), { target: { value: 'Event' } }); fireEvent.click(manual());
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: 'https://evil.example/folder' } });
    submit(); await flush();
    expect(within(screen.getByLabelText('Tên link').closest('form')!).getByRole('alert')).toHaveTextContent('Folder chưa hợp lệ'); expect(create).not.toHaveBeenCalled();
    fireEvent.click(auto()); fireEvent.click(manual());
    expect(screen.getByLabelText('Google Drive Folder ID / URL')).toHaveValue('https://evil.example/folder');
    expect(() => parseDriveFolder('https://user@drive.google.com/drive/folders/id')).toThrow();
  });

  it.each(['Event/child', '..', 'Event\\child'])('validates auto title %s locally with the shared validator', async (value) => {
    const { api, create } = fixture(); render(<AdminDashboard api={api} />); await flush();
    fireEvent.change(title(), { target: { value } }); submit(); await flush();
    expect(within(screen.getByLabelText('Tên link').closest('form')!).getByRole('alert')).toHaveTextContent('Tên thư mục'); expect(create).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'a'.repeat(201), 'Event\u0001child'])('rejects empty, oversized or control-character auto titles (%j) without a request', async (value) => {
    const { api, create } = fixture(); render(<AdminDashboard api={api} />); await flush();
    fireEvent.change(title(), { target: { value } });
    // Exercise the submit guard too, even if a caller bypasses native required/maxLength constraints.
    fireEvent.submit(title().closest('form')!); await flush();
    expect(within(title().closest('form')!).getByRole('alert')).not.toBeEmptyDOMElement();
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['', '0', '-1', '10.01', '100000000000000000000'])('rejects invalid file-size limits %j locally', async (value) => {
    const { api, create } = fixture(); render(<AdminDashboard api={api} />); await flush();
    const limit = screen.getByLabelText('Hạn mức mỗi file (GB)');
    expect(limit).toHaveAttribute('type', 'number'); expect(limit).toHaveAttribute('min', '0.01');
    expect(limit).toHaveAttribute('max', '10'); expect(limit).toHaveAttribute('step', '0.01');
    fireEvent.change(title(), { target: { value: 'Event' } });
    fireEvent.change(limit, { target: { value } }); fireEvent.submit(title().closest('form')!); await flush();
    expect(within(title().closest('form')!).getByRole('alert')).toHaveTextContent('tối đa 10 GB');
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['0.01', '10'])('keeps valid numeric boundaries %s and PIN constraints in the payload', async (value) => {
    const { api, create } = fixture(); render(<AdminDashboard api={api} />); await flush();
    expect(pin()).toHaveAttribute('type', 'password'); expect(pin()).toHaveAttribute('minlength', '4'); expect(pin()).toHaveAttribute('maxlength', '256');
    fireEvent.change(title(), { target: { value: 'Event' } });
    fireEvent.change(screen.getByLabelText('Hạn mức mỗi file (GB)'), { target: { value } });
    // jsdom does not implement minlength validity; assert the native contract above and payload here.
    fireEvent.change(pin(), { target: { value: '1234' } }); submit(); await flush();
    expect(create).toHaveBeenCalledExactlyOnceWith({ title: 'Event', folderMode: 'auto', accountId: 'env', maxFileBytes: Math.floor(Number(value) * 1024 ** 3), passcode: '1234' }, expect.any(String));
  });

  it('locks every payload control while busy and prevents overlapping submissions', async () => {
    const { api, create } = fixture(); let resolve!: (value: AdminShareDto) => void;
    create.mockImplementationOnce(() => new Promise((yes) => { resolve = yes; }));
    render(<AdminDashboard api={api} />); await flush();
    fireEvent.click(manual()); fireEvent.change(title(), { target: { value: 'Manual' } });
    fireEvent.change(screen.getByLabelText('Google Drive Folder ID / URL'), { target: { value: 'folder_123' } });
    submit();
    for (const control of [title(), pin(), auto(), manual(), screen.getByRole('radio', { name: 'env@example.com' }), screen.getByLabelText('Google Drive Folder ID / URL'), screen.getByLabelText('Hạn mức mỗi file (GB)')]) expect(control).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Đang tạo link…' })).toBeDisabled();
    expect(screen.getAllByRole('status').some((status) => status.textContent === 'Đang tạo link…')).toBe(true);
    fireEvent.submit(title().closest('form')!); expect(create).toHaveBeenCalledOnce();
    await act(async () => { resolve(share); });
    expect(title()).toBeEnabled(); expect(auto()).toBeChecked();
  });

  it('retries only on demand with the exact snapshot/key, respects retryAfterMs and deduplicates replay', async () => {
    const { api, create } = fixture([share]);
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    create.mockRejectedValueOnce(new ApiError('CONFLICT', 409, true, 2000));
    render(<AdminDashboard api={api} />); await flush();
    fireEvent.change(title(), { target: { value: 'Ngày hội' } });
    fireEvent.change(pin(), { target: { value: '1234' } });
    submit(); await flush();
    const first = create.mock.calls[0];
    expect(title()).toBeDisabled(); expect(auto()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Thử lại tạo link' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(create).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByRole('button', { name: 'Thử lại tạo link' })).toBeEnabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(create).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' })); await flush();
    expect(create.mock.calls[1][0]).toBe(first[0]); expect(create.mock.calls[1][1]).toBe(first[1]);
    expect(within(screen.getByRole('region', { name: 'Link chia sẻ' })).getAllByRole('listitem')).toHaveLength(1);
    expect(auto()).toBeChecked(); expect(pin()).toHaveValue('');
    expect(storage).not.toHaveBeenCalled();
    fireEvent.change(title(), { target: { value: 'Next' } }); submit(); await flush();
    expect(create.mock.calls[2][1]).not.toBe(first[1]);
  });

  it('keeps network retries stable and creates a new key only after explicit restart', async () => {
    const { api, create } = fixture();
    create.mockRejectedValue(new ApiError('DRIVE_UNAVAILABLE', 0, true));
    render(<AdminDashboard api={api} />); await flush();
    fireEvent.change(title(), { target: { value: 'First' } }); submit(); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tạo link' })); await flush();
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(screen.getByText(/Tải lại trang sẽ mất/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu yêu cầu mới' }));
    expect(title()).toBeEnabled();
    fireEvent.change(title(), { target: { value: 'Second' } }); submit(); await flush();
    expect(create.mock.calls[2][1]).not.toBe(create.mock.calls[0][1]);
    expect(create.mock.calls[2][0].title).toBe('Second');
  });

  it('does not offer retry on permanent failures or expose unsafe error details', async () => {
    const { api, create } = fixture(); create.mockRejectedValueOnce(new ApiError('CONFLICT', 409, false));
    render(<AdminDashboard api={api} />); await flush();
    fireEvent.change(title(), { target: { value: 'Event' } }); submit(); await flush();
    expect(screen.queryByRole('button', { name: 'Thử lại tạo link' })).not.toBeInTheDocument();
    expect(within(screen.getByLabelText('Tên link').closest('form')!).getByRole('alert')).toHaveTextContent('Làm mới danh sách');
    expect(title()).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); }); expect(create).toHaveBeenCalledOnce();
  });

  it('supports keyboard radio navigation and focus', async () => {
    vi.useRealTimers();
    const user = userEvent.setup(); const { api } = fixture();
    render(<AdminDashboard api={api} />); await flush();
    auto().focus(); expect(auto()).toHaveFocus();
    await user.keyboard('{ArrowRight}'); expect(manual()).toBeChecked(); expect(manual()).toHaveFocus();
    await user.tab(); expect(screen.getByLabelText('Google Drive Folder ID / URL')).toHaveFocus();
  });
});

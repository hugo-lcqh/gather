import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminDashboard } from '../web/AdminDashboard';
import { ApiClient, ApiError } from '../web/api';
import type { AnalyticsResponse, AdminMonitoredUploadDto, UploaderSummary } from '../shared/contracts';

const now = '2026-11-04T10:00:00Z';
const analytics: AnalyticsResponse = { generatedAt: now, scope: { shareId: null, from: null, to: null }, completed: { files: 1234, bytes: 2_500_000_000, byKind: { image: 1200, video: 34, other: 0 }, senderGroups: 101 }, current: { active: 3, failed: 1, expired: 0, cancelled: 2 } };
const sender = (key: string): UploaderSummary => ({ uploaderKey: key, identityKind: 'session', displayName: 'An', nameVariantCount: 1, completedFiles: 1, completedBytes: 100, byKind: { image: 1, video: 0, other: 0 }, activeFiles: 1, failedFiles: 0, lastActivityAt: now });
const upload = (id: string, observed: AdminMonitoredUploadDto['observed']): AdminMonitoredUploadDto => ({ id, shareId: 'share-1', uploaderKey: 'session:a', uploaderName: 'An', name: `${id}.jpg`, mimeType: 'image/jpeg', sizeBytes: 100, state: 'ready', googleOffset: 0, createdAt: now, completedAt: null, lastErrorCode: null, observed });
function fixture() {
  const api = new ApiClient();
  vi.spyOn(api, 'getGoogleClient').mockResolvedValue({ configured: false, source: null, clientIdHint: null, redirectUri: 'https://gather.example/api/admin/google/callback' });
  vi.spyOn(api, 'listGoogleAccounts').mockResolvedValue({ accounts: [] });
  vi.spyOn(api, 'listShares').mockResolvedValue({ shares: [{ id: 'share-1', slug: 'studio', title: 'Studio', folderId: 'folder_123', active: true, requiresPasscode: false, createdAt: now, expiresAt: null, maxFileBytes: 1000 }] });
  vi.spyOn(api, 'getAnalytics').mockResolvedValue(analytics);
  vi.spyOn(api, 'listUploaders').mockResolvedValue({ generatedAt: now, uploaders: [sender('session:a'), sender('session:b')], nextCursor: 'page2' });
  vi.spyOn(api, 'listAdminUploads').mockResolvedValue({ generatedAt: now, uploads: [], nextCursor: null });
  vi.spyOn(api, 'getDriveStatus').mockResolvedValue({ generatedAt: now, scope: 'default', shareId: null, state: 'unknown', checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null });
  return api;
}
async function flush() { await act(async () => { await Promise.resolve(); }); }
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); Object.defineProperty(document, 'hidden', { configurable: true, value: false }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('admin v2 analytics and monitoring', () => {
  it('uses server totals, distinguishes same-name sessions and labels unknown quota honestly', async () => {
    const api = fixture(); render(<AdminDashboard api={api} tab="activity" />); await flush();
    expect(screen.getByText('2,5 GB')).toBeInTheDocument();
    expect(screen.getByText('1.234')).toBeInTheDocument();
    expect(screen.getByText('1.200')).toBeInTheDocument();
    expect(screen.getByText('34')).toBeInTheDocument();
    expect(screen.getByText('File khác')).toBeInTheDocument();
    const table = screen.getByRole('region', { name: 'Bảng người upload' });
    expect(within(table).getAllByText('An')).toHaveLength(2);
    expect(within(table).getByText('session:a')).toBeInTheDocument();
    expect(within(table).getByText('session:b')).toBeInTheDocument();
    expect(screen.getByText(/Dung lượng đã dùng \/ còn lại: chưa biết/)).toBeInTheDocument();
    expect(screen.getByText(/Thư mục mặc định \(không phải mọi link\)/)).toBeInTheDocument();
    expect(screen.getByText(/Chưa xác định/)).toBeInTheDocument();
  });

  it('paginates and deduplicates uploader keys, resets cursors and aborts old filters', async () => {
    const api = fixture(); render(<AdminDashboard api={api} tab="activity" />); await flush();
    const oldSignal = vi.mocked(api.getAnalytics).mock.calls[0][1];
    vi.mocked(api.listUploaders).mockResolvedValue({ generatedAt: now, uploaders: [sender('session:c'), sender('session:c')], nextCursor: null });
    fireEvent.click(screen.getByRole('button', { name: 'Trang sau người upload' })); await flush();
    expect(api.listUploaders).toHaveBeenLastCalledWith({ limit: 50, cursor: 'page2' }, expect.any(AbortSignal));
    expect(screen.getAllByText('session:c')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Trang sau người upload' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Phạm vi link'), { target: { value: 'share-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Áp dụng bộ lọc' })); await flush();
    expect(oldSignal?.aborted).toBe(true);
    expect(api.listUploaders).toHaveBeenLastCalledWith({ shareId: 'share-1', limit: 50, cursor: undefined }, expect.any(AbortSignal));
    expect(api.getDriveStatus).toHaveBeenLastCalledWith({ shareId: 'share-1' }, expect.any(AbortSignal));
    expect(screen.getByRole('button', { name: 'Trang trước người upload' })).toBeDisabled();
  });

  it('validates date pairs and only applies dates to completed analytics and uploaders', async () => {
    const api = fixture(); render(<AdminDashboard api={api} tab="activity" />); await flush();
    fireEvent.change(screen.getByLabelText('Hoàn tất từ'), { target: { value: '2026-11-01T10:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Áp dụng bộ lọc' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Chọn đủ thời gian');
    expect(api.getAnalytics).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('Hoàn tất trước'), { target: { value: '2026-11-02T10:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Áp dụng bộ lọc' })); await flush();
    expect(api.getAnalytics).toHaveBeenLastCalledWith({ from: new Date('2026-11-01T10:00').toISOString(), to: new Date('2026-11-02T10:00').toISOString() }, expect.any(AbortSignal));
    expect(vi.mocked(api.listAdminUploads).mock.lastCall?.[0]).not.toHaveProperty('from');
  });

  it('renders null, stale and observed phases with a 99% cap and polls completed rows away', async () => {
    const api = fixture();
    vi.mocked(api.listAdminUploads).mockResolvedValueOnce({ generatedAt: now, uploads: [upload('none', null), upload('live', { bytes: 100, phase: 'verifying', receivedAt: now, freshness: 'live' }), upload('old', { bytes: 20, phase: 'paused', receivedAt: now, freshness: 'stale' }), upload('retry', { bytes: 30, phase: 'retrying', receivedAt: now, freshness: 'live' })], nextCursor: 'more' });
    render(<AdminDashboard api={api} tab="activity" />); await flush();
    expect(screen.getByText('Chưa có tín hiệu')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Tiến trình live.jpg' })).toHaveAttribute('value', '99');
    expect(screen.getByText(/◷ Tín hiệu cũ/)).toBeInTheDocument();
    expect(screen.getByText('Tạm dừng')).toBeInTheDocument();
    expect(screen.getByText('· 20%')).toBeInTheDocument();
    expect(screen.getByText('Đang thử lại')).toBeInTheDocument();
    expect(screen.getByText('· 30%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Trang sau upload' })).toBeEnabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.queryByText('live.jpg')).not.toBeInTheDocument();
    expect(screen.getByText('Không có upload đang xử lý.')).toBeInTheDocument();
    vi.mocked(api.listAdminUploads).mockResolvedValue({ generatedAt: now, uploads: [{ ...upload('done', { bytes: 20, phase: 'uploading', receivedAt: now, freshness: 'live' }), state: 'completed' }], nextCursor: null });
    fireEvent.change(screen.getByLabelText('Danh sách upload'), { target: { value: 'terminal' } }); await flush();
    expect(screen.getByText('✓ Đã xác minh · 100%')).toBeInTheDocument();
    expect(api.listAdminUploads).toHaveBeenLastCalledWith({ shareId: undefined, state: 'terminal', limit: 50, cursor: undefined }, expect.any(AbortSignal));
  });

  it('paginates live uploads and resets to the first page when switching to history', async () => {
    const api = fixture();
    vi.mocked(api.listAdminUploads).mockResolvedValueOnce({ generatedAt: now, uploads: [upload('first', null)], nextCursor: 'uploads-page2' });
    render(<AdminDashboard api={api} tab="activity" />); await flush();
    fireEvent.click(screen.getByRole('button', { name: 'Trang sau upload' })); await flush();
    expect(api.listAdminUploads).toHaveBeenLastCalledWith({ shareId: undefined, state: 'active', limit: 50, cursor: 'uploads-page2' }, expect.any(AbortSignal));
    expect(screen.getByRole('button', { name: 'Trang trước upload' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Danh sách upload'), { target: { value: 'terminal' } }); await flush();
    expect(screen.getByRole('button', { name: 'Trang trước upload' })).toBeDisabled();
    expect(api.listAdminUploads).toHaveBeenLastCalledWith({ shareId: undefined, state: 'terminal', limit: 50, cursor: undefined }, expect.any(AbortSignal));
  });

  it('distinguishes initial load errors from empty data and marks an old successful Drive probe stale', async () => {
    const api = fixture();
    vi.mocked(api.getAnalytics).mockRejectedValueOnce(new Error('internal detail'));
    vi.mocked(api.listUploaders).mockResolvedValue({ generatedAt: now, uploaders: [], nextCursor: null });
    vi.mocked(api.getDriveStatus).mockResolvedValue({ generatedAt: now, scope: 'default', shareId: null, state: 'connected', checkedAt: '2026-11-04T09:00:00Z', lastSuccessAt: '2026-11-04T09:00:00Z', stale: true, errorCode: null });
    render(<AdminDashboard api={api} tab="activity" />); await flush();
    expect(screen.getByText(/Chưa tải được dữ liệu/)).toBeInTheDocument();
    expect(screen.queryByText('0 GB')).not.toBeInTheDocument();
    expect(screen.getByText('Chưa có người upload trong phạm vi này.')).toBeInTheDocument();
    expect(screen.getByText(/Có quyền truy cập thư mục/)).toHaveTextContent('Dữ liệu cũ / chưa được kiểm tra gần đây');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại thống kê' })); await flush();
    expect(screen.getByText('2,5 GB')).toBeInTheDocument();
  });

  it('retains stale totals on refresh error and supports manual retry', async () => {
    const api = fixture(); render(<AdminDashboard api={api} tab="activity" />); await flush();
    vi.mocked(api.getAnalytics).mockRejectedValueOnce(new Error('private capability'));
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(screen.getByText('2,5 GB')).toBeInTheDocument();
    expect(screen.getByText(/Dữ liệu cũ — chưa thể cập nhật/)).toBeInTheDocument();
    expect(screen.queryByText('private capability')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại thống kê' })); await flush();
    expect(screen.queryByText(/Dữ liệu cũ — chưa thể cập nhật/)).not.toBeInTheDocument();
  });

  it('never overlaps slow requests, ignores obsolete responses and aborts on unmount', async () => {
    const api = fixture(); let resolve!: (value: AnalyticsResponse) => void;
    vi.mocked(api.getAnalytics).mockImplementationOnce(() => new Promise((yes) => { resolve = yes; }));
    const view = render(<AdminDashboard api={api} tab="activity" />); await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(api.getAnalytics).toHaveBeenCalledOnce();
    const firstSignal = vi.mocked(api.getAnalytics).mock.calls[0][1];
    fireEvent.change(screen.getByLabelText('Phạm vi link'), { target: { value: 'share-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Áp dụng bộ lọc' })); await flush();
    expect(firstSignal?.aborted).toBe(true);
    await act(async () => { resolve({ ...analytics, completed: { ...analytics.completed, bytes: 999_000_000_000 } }); });
    expect(screen.queryByText('999 GB')).not.toBeInTheDocument();
    const lastSignal = vi.mocked(api.getAnalytics).mock.lastCall?.[1];
    view.unmount(); expect(lastSignal?.aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(api.getAnalytics).toHaveBeenCalledTimes(2);
  });

  it('stops every polling stream on 401 and offers login', async () => {
    const api = fixture(); vi.mocked(api.listAdminUploads).mockRejectedValue(new ApiError('AUTH_REQUIRED', 401, false));
    render(<AdminDashboard api={api} tab="activity" />); await flush();
    expect(screen.getByRole('alert')).toHaveTextContent('Phiên Admin đã hết hạn');
    expect(screen.getByRole('link', { name: 'Đăng nhập lại' })).toHaveAttribute('href', '/admin');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(api.getAnalytics).toHaveBeenCalledOnce(); expect(api.listAdminUploads).toHaveBeenCalledOnce();
    expect(api.listUploaders).toHaveBeenCalledOnce(); expect(api.getDriveStatus).toHaveBeenCalledOnce();
    expect(vi.mocked(api.getDriveStatus).mock.calls[0][1]?.aborted).toBe(true);
  });

  it('stops polling in hidden tabs and resumes visible scoped Drive checks', async () => {
    const api = fixture(); vi.mocked(api.getDriveStatus).mockResolvedValue({ generatedAt: now, scope: 'share', shareId: 'share-1', state: 'quota_exceeded', checkedAt: now, lastSuccessAt: null, stale: false, errorCode: 'DRIVE_QUOTA_EXCEEDED' });
    render(<AdminDashboard api={api} tab="activity" />); await flush();
    expect(screen.getByText(/Đã chạm hạn mức Drive/)).toBeInTheDocument();
    expect(screen.queryByRole('meter')).not.toBeInTheDocument();
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(api.listAdminUploads).toHaveBeenCalledOnce();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    fireEvent(document, new Event('visibilitychange')); await flush();
    expect(api.listAdminUploads).toHaveBeenCalledTimes(2);
  });

  it.each(['links', 'google'] as const)('aborts every activity stream on leaving for %s and resumes once on return', async (tab) => {
    const api = fixture(); const view = render(<AdminDashboard api={api} />); await flush();
    const streams = [api.getAnalytics, api.listUploaders, api.listAdminUploads, api.getDriveStatus];
    for (const stream of streams) expect(stream).not.toHaveBeenCalled();
    expect(api.getGoogleClient).not.toHaveBeenCalled();
    view.rerender(<AdminDashboard api={api} tab="activity" />); await flush();
    const signals = streams.map((stream) => vi.mocked(stream).mock.calls[0][1]);
    for (const stream of streams) expect(stream).toHaveBeenCalledOnce();
    view.rerender(<AdminDashboard api={api} tab={tab} />); await flush();
    for (const signal of signals) expect(signal?.aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    for (const stream of streams) expect(stream).toHaveBeenCalledOnce();
    expect(api.getGoogleClient).toHaveBeenCalledTimes(tab === 'google' ? 1 : 0);
    view.rerender(<AdminDashboard api={api} tab="activity" />); await flush();
    for (const stream of streams) expect(stream).toHaveBeenCalledTimes(2);
    expect(screen.getByText('2,5 GB')).toBeInTheDocument();
  });
});

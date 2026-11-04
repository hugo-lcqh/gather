import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadWorkspace } from '../web/UploadWorkspace';
import { UploadMachine } from '../web/upload-machine';
import type { UploadItem, UploadMachineOptions, UploadState } from '../web/upload-machine';
import { ApiClient, ApiError } from '../web/api';
import type { ShareDto } from '../shared/contracts';

const share: ShareDto = { id: 'share-1', createdAt: '2026-01-01T00:00:00Z', slug: 'studio', title: 'Studio', maxFileBytes: 1024 ** 3, active: true, requiresPasscode: false, expiresAt: null };
function item(id: string, size: number, state: UploadState, bytes = 0): UploadItem {
  return { id, name: `${id}.jpg`, file: new File([new Uint8Array(size)], `${id}.jpg`, { type: 'image/jpeg' }), state,
    confirmedBytes: bytes, progressBytes: bytes, percent: state === 'succeeded' ? 100 : Math.min(99, Math.floor(bytes / size * 100)), attempts: 0 };
}
function fixture(initial: UploadItem[] = []) {
  let snapshot: readonly UploadItem[] = initial;
  let notify = () => {};
  let machine!: UploadMachine;
  const api = new ApiClient();
  const factory = (options: UploadMachineOptions) => {
    machine = new UploadMachine({ ...options, telemetry: undefined });
    vi.spyOn(machine, 'getSnapshot').mockImplementation(() => snapshot);
    vi.spyOn(machine, 'subscribe').mockImplementation((listener) => { notify = listener; return () => { notify = () => {}; }; });
    const originalSetConcurrency = machine.setConcurrency.bind(machine);
    vi.spyOn(machine, 'setConcurrency').mockImplementation((value) => { originalSetConcurrency(value); snapshot = [...snapshot]; notify(); });
    vi.spyOn(machine, 'clearTerminal').mockImplementation(() => { snapshot = []; notify(); return true; });
    return machine;
  };
  const view = render(<UploadWorkspace api={api} slug="studio" sender="An" share={share} createMachine={factory} />);
  return { ...view, machine, update(next: UploadItem[]) { act(() => { snapshot = next; notify(); }); } };
}
const progress = () => screen.getByRole('progressbar', { name: 'Tiến độ tổng thể' });
function metric(label: string) { return screen.getByText(label, { selector: 'dt' }).nextElementSibling; }
function tick(ms: number) { act(() => { vi.advanceTimersByTime(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:preview') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('sender v2 batch summary', () => {
  it('starts empty with accessible progress, unknown speed/ETA and default concurrency three', () => {
    fixture();
    expect(progress()).toHaveAttribute('aria-valuenow', '0');
    expect(progress()).toHaveAttribute('aria-valuemin', '0');
    expect(progress()).toHaveAttribute('aria-valuemax', '100');
    expect(metric('Đã truyền / tổng dung lượng')).toHaveTextContent('0 B / 0 B');
    expect(metric('Tốc độ dữ liệu xác nhận')).toHaveTextContent('— MB/s');
    expect(metric('Thời gian còn lại (ETA)')).toHaveTextContent('—');
    expect(within(screen.getByRole('group', { name: 'Số luồng upload đồng thời' })).getByRole('button', { name: '3 luồng' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Xóa đợt đã kết thúc' })).toBeDisabled();
    const live = screen.getByRole('status', { name: 'Trạng thái đợt tải' });
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(live).toHaveAttribute('aria-atomic', 'true');
  });

  it('weights bytes, partitions all states, retains hidden rows in metrics and permits rollback', () => {
    const rows = [item('small', 100, 'succeeded'), item('large', 900, 'uploading', 100), item('failed', 100, 'failed', 50),
      item('cancelled', 100, 'cancelled', 50), item('paused', 100, 'paused'), item('queued', 100, 'queued')];
    const view = fixture(rows);
    expect(progress()).toHaveAttribute('aria-valuenow', '21'); // 300 / 1400, not mean percentages
    expect(metric('Đã xác minh trên Drive')).toHaveTextContent('100 B');
    const counts = within(screen.getByRole('list', { name: 'Số file theo trạng thái' }));
    for (const label of ['Đã lưu', 'Đang tải', 'Lỗi', 'Đang chờ', 'Tạm dừng', 'Đã hủy']) expect(counts.getByText(`${label}:`, { exact: false })).toHaveTextContent(`${label}: 1`);
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ khỏi danh sách small.jpg' }));
    expect(screen.queryByText('small.jpg')).not.toBeInTheDocument();
    expect(progress()).toHaveAttribute('aria-valuenow', '21');
    expect(URL.revokeObjectURL).toHaveBeenCalled();
    view.update(rows.map((row) => row.id === 'large' ? { ...row, progressBytes: 0, confirmedBytes: 0 } : row));
    expect(progress()).toHaveAttribute('aria-valuenow', '14');
    expect(screen.getByRole('button', { name: 'Tạm dừng large.jpg' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tiếp tục paused.jpg' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Thử lại failed.jpg' })).toBeInTheDocument();
  });

  it('caps unverified progress at 99 and exposes verifying ETA until success', () => {
    const view = fixture([item('one', 100, 'verifying', 100)]);
    expect(progress()).toHaveAttribute('aria-valuenow', '99');
    expect(metric('Đã xác minh trên Drive')).toHaveTextContent('0 B / 100 B');
    expect(metric('Thời gian còn lại (ETA)')).toHaveTextContent('Đang xác minh');
    view.update([item('one', 100, 'succeeded', 100)]);
    expect(progress()).toHaveAttribute('aria-valuenow', '100');
    expect(metric('Đã xác minh trên Drive')).toHaveTextContent('100 B / 100 B');
    view.update([item('one', 100, 'failed', 100)]);
    expect(progress()).toHaveAttribute('aria-valuenow', '99');
    expect(metric('Đã xác minh trên Drive')).toHaveTextContent('0 B / 100 B');
  });

  it('samples confirmed goodput in decimal MB/s, formats ETA and expires stalled speed', () => {
    const view = fixture([item('large', 10_000_000, 'uploading')]);
    tick(750);
    view.update([item('large', 10_000_000, 'uploading', 1_000_000)]);
    tick(250);
    expect(metric('Tốc độ dữ liệu xác nhận')).toHaveTextContent('1 MB/s');
    expect(metric('Thời gian còn lại (ETA)')).toHaveTextContent('0 phút 9 giây');
    view.update([item('large', 10_000_000, 'uploading', 1_000_000), item('new', 60_000_000, 'queued')]);
    expect(metric('Thời gian còn lại (ETA)')).toHaveTextContent('1 phút 9 giây');
    expect(progress()).toHaveAttribute('aria-valuenow', '1');
    tick(3250);
    expect(metric('Tốc độ dữ liệu xác nhận')).toHaveTextContent('— MB/s');
    expect(metric('Thời gian còn lại (ETA)')).toHaveTextContent('—');
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['paused', 'failed', 'cancelled'] as const)('suppresses ETA when a %s file needs intervention', (state) => {
    const view = fixture([item('large', 10_000_000, 'uploading')]);
    tick(750);
    view.update([item('large', 10_000_000, 'uploading', 1_000_000)]);
    tick(250);
    view.update([item('large', 10_000_000, 'uploading', 1_000_000), item('other', 100, state)]);
    expect(metric('Tốc độ dữ liệu xác nhận')).toHaveTextContent('1 MB/s');
    expect(metric('Thời gian còn lại (ETA)')).toHaveTextContent('—');
    expect(screen.getByRole('button', { name: 'Xóa đợt đã kết thúc' })).toBeDisabled();
  });

  it('throttles announcements to state/count changes, not progress updates', () => {
    const view = fixture([item('one', 100, 'uploading')]);
    const live = screen.getByRole('status', { name: 'Trạng thái đợt tải' });
    tick(699);
    expect(live).toBeEmptyDOMElement();
    tick(1);
    expect(live).toHaveTextContent('1 đang tải');
    const previous = live.textContent;
    view.update([item('one', 100, 'uploading', 50)]);
    tick(1000);
    expect(live.textContent).toBe(previous);
    view.update([item('one', 100, 'succeeded', 100)]);
    expect(live.textContent).toBe(previous);
    tick(700);
    expect(live).toHaveTextContent('1 file đã lưu');
  });

  it('offers all concurrency levels without replacing the machine or losing focus', () => {
    const { machine } = fixture([item('one', 100, 'uploading')]);
    const group = screen.getByRole('group', { name: 'Số luồng upload đồng thời' });
    for (const value of [4, 2, 1, 3]) {
      const button = within(group).getByRole('button', { name: `${value} luồng` });
      button.focus();
      fireEvent.click(button);
      expect(machine.setConcurrency).toHaveBeenLastCalledWith(value);
      expect(button).toHaveAttribute('aria-pressed', 'true');
      expect(button).toHaveFocus();
    }
    expect(screen.getByRole('button', { name: 'Tạm dừng one.jpg' })).toBeInTheDocument();
  });

  it('blocks clear during cancellation, then releases previews and resets the summary', () => {
    const cancelled = item('one', 100, 'cancelled', 80);
    const view = fixture([{ ...cancelled, cancelPending: true }]);
    const clear = screen.getByRole('button', { name: 'Xóa đợt đã kết thúc' });
    expect(clear).toBeDisabled();
    fireEvent.click(clear);
    expect(view.machine.clearTerminal).not.toHaveBeenCalled();
    view.update([cancelled]);
    expect(clear).toBeEnabled();
    fireEvent.click(clear);
    expect(view.machine.clearTerminal).toHaveBeenCalledOnce();
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    expect(progress()).toHaveAttribute('aria-valuenow', '0');
    expect(metric('Đã truyền / tổng dung lượng')).toHaveTextContent('0 B / 0 B');
    expect(clear).toBeDisabled();
  });

  it('clears actual machine entries, not only DOM rows, and announces added files', async () => {
    const api = new ApiClient();
    vi.spyOn(api, 'createMemberUpload').mockRejectedValue(new ApiError('INVALID_FILE', 400, false));
    let machine!: UploadMachine;
    const factory = (options: UploadMachineOptions) => (machine = new UploadMachine({ ...options, telemetry: undefined }));
    render(<UploadWorkspace api={api} slug="studio" sender="An" share={share} createMachine={factory} />);
    await act(async () => { fireEvent.change(screen.getByLabelText('Chọn ảnh và video'), { target: { files: [item('one', 100, 'queued').file] } }); });
    expect(screen.getByText('Đã thêm 1 file vào tổng tiến độ.')).toBeInTheDocument();
    expect(machine.getSnapshot()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Xóa đợt đã kết thúc' }));
    expect(machine.getSnapshot()).toHaveLength(0);
    expect(screen.queryByText('one.jpg')).not.toBeInTheDocument();
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  });
});

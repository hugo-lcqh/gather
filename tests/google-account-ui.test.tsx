import { StrictMode, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GoogleAccountDto } from '../shared/contracts';
import { AdminDialog } from '../web/AdminDialog';
import { AccountAvatar, AccountIdentity, AccountQuota, AccountRadioGroup, accountDisabledReason, accountLabel, accountQuotaPresentation, accountRootLabel, formatQuotaBytes } from '../web/GoogleAccountUi';

const account = (id: string, changes: Partial<GoogleAccountDto> = {}): GoogleAccountDto => ({ id, email: `${id}@example.com`, displayName: '', status: 'active', isDefault: false, rootFolderId: 'root', shareCount: 0, quota: null, ...changes });
const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
const close = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
// jsdom has no top layer. Shim only open/close; focus and keyboard behavior must come from AdminDialog.
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute('open', ''); } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute('open'); } });
});
afterAll(() => {
  if (showModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModal); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  if (close) Object.defineProperty(HTMLDialogElement.prototype, 'close', close); else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
async function flush() { await act(async () => { await Promise.resolve(); }); }

describe('Google account identity and quota primitives', () => {
  it('uses email first and friendly null-email fallbacks without exposing internal ids', () => {
    expect(accountLabel(account('env'))).toBe('env@example.com');
    expect(accountLabel(account('env', { email: null }))).toBe('Tài khoản từ biến môi trường');
    expect(accountLabel(account('private-uuid', { email: null }))).toBe('Tài khoản Google');
    expect(accountRootLabel(account('env'))).toBe('Team Uploads');
    expect(accountRootLabel(account('private-uuid'))).toBe('Gather Uploads');
    render(<AccountIdentity account={account('private-uuid', { email: null })} />);
    expect(screen.getByText('Tài khoản Google')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('private-uuid');
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('[aria-hidden="true"]')).toHaveTextContent('G');
  });

  it('renders decorative Unicode initials locally and escapes untrusted identity text', () => {
    const view = render(<AccountAvatar account={account('one', { displayName: ' 📁 Team' })} />);
    expect(view.container.firstChild).toHaveTextContent('📁');
    expect(view.container.firstChild).toHaveAttribute('aria-hidden', 'true');
    view.rerender(<AccountIdentity account={account('one', { email: '<img src=x onerror=alert(1)>', displayName: 'đội' })} />);
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(view.container.querySelector('img, script')).toBeNull();
    expect(view.container.querySelector('[aria-hidden="true"]')).toHaveTextContent('Đ');
  });

  it.each([
    [null, /Dung lượng: chưa biết/, /Dung lượng chưa biết/],
    [{ limit: null, usage: '0' }, /Không có hạn mức dung lượng công bố; đã dùng 0 B/, /Không có hạn mức công bố/],
    [{ limit: null, usage: null }, /đã dùng chưa biết/, /Không có hạn mức công bố/],
    [{ limit: '100', usage: null }, /Đã dùng: chưa biết \/ Hạn mức 100 B/, /còn lại chưa biết/],
  ])('does not invent a zero-percent bar for incomplete quota %j', (quota, text, summary) => {
    const value = accountQuotaPresentation(quota);
    expect(value).toMatchObject({ percent: null, exhausted: false });
    expect(value.summary).toMatch(summary);
    render(<AccountQuota account={account('one', { quota })} />);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it.each([
    ['0', '0', 100, 'Còn 0 B', true], ['100', '0', 0, 'Còn 100 B', false],
    ['100', '25', 25, 'Còn 75 B', false], ['100', '100', 100, 'Còn 0 B', true],
    ['100', '999', 100, 'Còn 0 B', true],
    ['99999999999999999999999999999999999999', '1', 0, null, false],
    ['99999999999999999999999999999999999999', '99999999999999999999999999999999999998', 99.99, 'Còn 1 B', false],
  ])('preserves decimal precision and clamps quota %s/%s', (limit, usage, percent, remaining, exhausted) => {
    const quota = { limit, usage };
    const value = accountQuotaPresentation(quota);
    expect(value.percent).toBe(percent);
    expect(value.exhausted).toBe(exhausted);
    if (remaining) expect(value.text).toContain(remaining);
    render(<AccountQuota account={account('one', { quota })} />);
    const progress = screen.getByRole('progressbar', { name: 'Dung lượng đã dùng của one@example.com' });
    expect(progress.tagName).toBe('PROGRESS');
    expect(progress).toHaveAttribute('max', '100');
    expect(progress).toHaveAttribute('value', String(percent));
    expect(progress).toHaveAttribute('aria-valuetext', value.text);
    expect(document.body.textContent).not.toMatch(/NaN|Infinity|Còn -/);
    expect(screen.queryByText('Đã hết dung lượng khả dụng.') !== null).toBe(exhausted);
  });

  it('formats exact bytes and binary units without converting huge integers to Number', () => {
    expect(formatQuotaBytes(0n)).toBe('0 B');
    expect(formatQuotaBytes(1024n)).toBe('1 KiB');
    expect(formatQuotaBytes(1536n)).toBe('1,5 KiB');
    expect(formatQuotaBytes(1024n ** 4n)).toBe('1 TiB');
    expect(formatQuotaBytes(10n ** 400n)).not.toMatch(/NaN|Infinity|e\+/);
  });
});

describe('controlled native account radios', () => {
  it('keeps one non-default DB account unchosen until explicitly selected', async () => {
    const user = userEvent.setup(); const onChange = vi.fn(); const accounts = [account('only')];
    const view = render(<AccountRadioGroup accounts={accounts} value={null} onChange={onChange} legend="Lưu vào tài khoản" />);
    const group = screen.getByRole('group', { name: 'Lưu vào tài khoản' });
    expect(group.tagName).toBe('FIELDSET'); expect(group.querySelector('legend')).toHaveTextContent('Lưu vào tài khoản');
    const radio = screen.getByRole('radio', { name: 'only@example.com' });
    expect(radio).toHaveAttribute('type', 'radio'); expect(radio).not.toBeChecked(); expect(onChange).not.toHaveBeenCalled();
    await user.click(radio);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('only'); expect(radio).not.toBeChecked();
    view.rerender(<AccountRadioGroup accounts={accounts} value="only" onChange={onChange} legend="Lưu vào tài khoản" />);
    expect(radio).toBeChecked();
  });

  it('supports native Tab/Space/arrow selection and skips unavailable radios', async () => {
    const user = userEvent.setup();
    function Picker() {
      const [value, setValue] = useState<string | null>(null);
      return <AccountRadioGroup accounts={[account('one'), account('off', { status: 'disabled' }), account('two')]} value={value} onChange={setValue} legend="Đích" />;
    }
    render(<Picker />);
    await user.tab(); expect(screen.getByRole('radio', { name: 'one@example.com' })).toHaveFocus();
    await user.keyboard(' '); expect(screen.getByRole('radio', { name: 'one@example.com' })).toBeChecked();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('radio', { name: 'two@example.com' })).toHaveFocus();
    expect(screen.getByRole('radio', { name: 'two@example.com' })).toBeChecked();
    await user.keyboard('{ArrowRight}'); expect(screen.getByRole('radio', { name: 'one@example.com' })).toBeChecked();
  });

  it('describes each disabled lifecycle and caller constraint, while health/quota alone do not disable active accounts', async () => {
    const user = userEvent.setup(); const onChange = vi.fn();
    render(<AccountRadioGroup accounts={[
      account('env', { email: null, isDefault: true }), account('provisioning', { status: 'provisioning' }),
      account('reauth', { status: 'needs_reauth' }), account('off', { status: 'disabled' }), account('source'),
      account('full', { quota: { usage: '100', limit: '100' }, health: { state: 'error', errorCode: 'DRIVE_QUOTA_EXCEEDED' } }),
    ]} value="env" onChange={onChange} legend="File mới sẽ vào" getDisabledReason={(item) => item.id === 'source' ? 'Đang lưu vào tài khoản này.' : null} />);
    const env = screen.getByRole('radio', { name: 'Tài khoản từ biến môi trường' });
    expect(env).toBeChecked(); expect(env).toHaveAccessibleDescription('Dung lượng chưa biết · ★ Mặc định · Biến môi trường');
    for (const [id, reason] of [
      ['provisioning', 'Thư mục gốc chưa sẵn sàng; hãy kết nối lại tài khoản.'],
      ['reauth', 'Cần cấp quyền lại trước khi nhận file mới.'], ['off', 'Tài khoản đã tắt, không nhận file mới.'],
      ['source', 'Đang lưu vào tài khoản này.'],
    ]) {
      const radio = screen.getByRole('radio', { name: `${id}@example.com` });
      expect(radio).toBeDisabled(); expect(radio).toHaveAccessibleDescription(`Dung lượng chưa biết ${reason}`);
      await user.click(radio);
    }
    expect(onChange).not.toHaveBeenCalled();
    const full = screen.getByRole('radio', { name: 'full@example.com' });
    expect(full).toBeEnabled(); expect(full).toHaveAccessibleDescription('Còn 0 B');
    expect(accountDisabledReason({ status: 'active' })).toBeNull();
  });

  it('isolates default radio names per group and disables the full group when busy', () => {
    const onChange = vi.fn();
    const view = render(<><AccountRadioGroup accounts={[account('one')]} value="one" onChange={onChange} legend="Tạo" /><AccountRadioGroup accounts={[account('two')]} value="two" onChange={onChange} legend="Chuyển" disabled /></>);
    const [one, two] = screen.getAllByRole('radio');
    expect(one.getAttribute('name')).not.toBe(two.getAttribute('name')); expect(one).toBeChecked(); expect(two).toBeChecked(); expect(two).toBeDisabled();
    view.rerender(<AccountRadioGroup accounts={[]} value={null} onChange={onChange} legend="Trống" />);
    expect(screen.queryByRole('radio')).not.toBeInTheDocument(); expect(onChange).not.toHaveBeenCalled();
  });
});

function DialogHarness({ onSubmit = vi.fn(), busy = false, radios = false, explicitFocus = false, removeTrigger = false }: {
  onSubmit?: () => void | Promise<void>; busy?: boolean; radios?: boolean; explicitFocus?: boolean; removeTrigger?: boolean;
}) {
  const [open, setOpen] = useState(false); const [removed, setRemoved] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null); const fallback = useRef<HTMLHeadingElement>(null); const initial = useRef<HTMLInputElement>(null);
  return <div className="app" data-theme="dark"><main><h1 ref={fallback} tabIndex={-1}>Tài khoản</h1>
    {!removed && <button ref={trigger} onClick={() => setOpen(true)}>Mở hộp thoại</button>}<button>Ngoài hộp thoại</button>
    <AdminDialog open={open} title="Xác nhận" description="File cũ giữ nguyên." busy={busy} onCancel={() => { setOpen(false); if (removeTrigger) setRemoved(true); }}
      onSubmit={onSubmit} initialFocusRef={explicitFocus ? initial : undefined} returnFocusRef={trigger} fallbackFocusRef={fallback}
      actions={<><button type="submit">Xóa tài khoản</button><button type="button" onClick={() => { setOpen(false); if (removeTrigger) setRemoved(true); }}>Hủy</button></>}>
      <input ref={initial} aria-label="Ghi chú" />{radios && <><input type="radio" aria-label="Đích không khả dụng" disabled /><input type="radio" aria-label="Đích hợp lệ" /></>}
    </AdminDialog></main></div>;
}

describe('AdminDialog keyboard, focus and mutation guards', () => {
  it('opens natively in the theme tree, labels/describes itself and focuses a safe heading, not deletion', async () => {
    const user = userEvent.setup(); render(<DialogHarness />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Mở hộp thoại' }));
    const dialog = screen.getByRole('dialog', { name: 'Xác nhận' });
    expect(dialog.tagName).toBe('DIALOG'); expect(dialog).toHaveAttribute('open'); expect(dialog).toHaveAccessibleDescription('File cũ giữ nguyên.');
    expect(dialog.closest('.app')).toHaveAttribute('data-theme', 'dark'); expect(dialog).toHaveAttribute('aria-busy', 'false');
    expect(within(dialog).getByRole('heading', { name: 'Xác nhận' })).toHaveFocus();
    expect(within(dialog).getByRole('button', { name: 'Xóa tài khoản' })).not.toHaveFocus();
  });

  it.each([false, true])('prefers the first enabled radio unless explicit initial focus is supplied (%s)', async (explicitFocus) => {
    const user = userEvent.setup(); render(<DialogHarness radios explicitFocus={explicitFocus} />);
    await user.click(screen.getByRole('button', { name: 'Mở hộp thoại' }));
    expect(screen.getByLabelText(explicitFocus ? 'Ghi chú' : 'Đích hợp lệ')).toHaveFocus();
  });

  it('contains programmatic focus and wraps Tab/Shift+Tab inside the modal', async () => {
    const user = userEvent.setup(); render(<DialogHarness />);
    await user.click(screen.getByRole('button', { name: 'Mở hộp thoại' }));
    const dialog = screen.getByRole('dialog');
    const first = screen.getByLabelText('Ghi chú'); const last = within(dialog).getByRole('button', { name: 'Hủy' });
    await user.tab(); expect(first).toHaveFocus();
    await user.tab({ shift: true }); expect(last).toHaveFocus();
    await user.tab(); expect(first).toHaveFocus();
    act(() => screen.getByRole('button', { name: 'Ngoài hộp thoại' }).focus());
    expect(within(dialog).getByRole('heading')).toHaveFocus();
    await user.tab({ shift: true }); expect(last).toHaveFocus();
  });

  it.each(['Escape', 'cancel', 'button'])('closes idle dialogs via %s without submitting and restores trigger focus in StrictMode', async (method) => {
    const user = userEvent.setup(); const onSubmit = vi.fn(); render(<StrictMode><DialogHarness onSubmit={onSubmit} /></StrictMode>);
    const trigger = screen.getByRole('button', { name: 'Mở hộp thoại' }); await user.click(trigger);
    if (method === 'Escape') await user.keyboard('{Escape}');
    else if (method === 'cancel') fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    else await user.click(screen.getByRole('button', { name: 'Hủy' }));
    await flush(); expect(screen.queryByRole('dialog')).not.toBeInTheDocument(); expect(trigger).toHaveFocus(); expect(onSubmit).not.toHaveBeenCalled();
  });

  it('falls back to the account heading when the original trigger is removed', async () => {
    const user = userEvent.setup(); render(<DialogHarness removeTrigger />);
    await user.click(screen.getByRole('button', { name: 'Mở hộp thoại' })); await user.keyboard('{Escape}'); await flush();
    expect(screen.queryByRole('button', { name: 'Mở hộp thoại' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tài khoản' })).toHaveFocus();
  });

  it('locks repeat submit/cancel/Escape during an unresolved request and unlocks after completion', async () => {
    const user = userEvent.setup(); let finish!: () => void;
    const onSubmit = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })); render(<DialogHarness onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: 'Mở hộp thoại' })); const dialog = screen.getByRole('dialog'); const form = dialog.querySelector('form')!;
    fireEvent.submit(form); fireEvent.submit(form);
    expect(onSubmit).toHaveBeenCalledOnce(); expect(dialog).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByLabelText('Ghi chú')).toBeDisabled(); expect(screen.getByRole('button', { name: 'Hủy' })).toBeDisabled();
    await user.keyboard('{Escape}'); fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(dialog).toHaveAttribute('open'); expect(within(dialog).getByRole('heading')).toHaveFocus();
    await act(async () => finish()); expect(dialog).toHaveAttribute('aria-busy', 'false');
    await user.keyboard('{Escape}'); await flush(); expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('honors external busy state without any mutation or dismissal', async () => {
    const user = userEvent.setup(); const onSubmit = vi.fn(); render(<DialogHarness onSubmit={onSubmit} busy />);
    await user.click(screen.getByRole('button', { name: 'Mở hộp thoại' })); const dialog = screen.getByRole('dialog');
    fireEvent.submit(dialog.querySelector('form')!); fireEvent(dialog, new Event('cancel', { cancelable: true })); await user.keyboard('{Escape}');
    expect(onSubmit).not.toHaveBeenCalled(); expect(dialog).toHaveAttribute('open'); expect(dialog).toHaveAttribute('aria-busy', 'true');
  });

  it('shows a fixed safe error on rejection and permits only a deliberate retry', async () => {
    const user = userEvent.setup(); const onSubmit = vi.fn().mockRejectedValueOnce(new Error('private-secret')).mockResolvedValue(undefined);
    render(<DialogHarness onSubmit={onSubmit} />); await user.click(screen.getByRole('button', { name: 'Mở hộp thoại' }));
    await user.click(screen.getByRole('button', { name: 'Xóa tài khoản' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Chưa thể hoàn tất yêu cầu. Hãy thử lại.'); expect(document.body).not.toHaveTextContent('private-secret');
    expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'false'); expect(onSubmit).toHaveBeenCalledOnce();
    await user.click(screen.getByRole('button', { name: 'Xóa tài khoản' })); expect(onSubmit).toHaveBeenCalledTimes(2); expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

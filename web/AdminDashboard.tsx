import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { AlertTriangle, ArrowRightLeft, Copy, Folder, Power, RotateCcw, Trash2 } from 'lucide-react';
import { AdminDialog } from './AdminDialog';
import { AccountIdentity, AccountRadioGroup } from './GoogleAccountUi';
import type { AdminTab } from './admin-navigation';
import { MAX_FILE_BYTES, normalizeFolderName } from '../shared/contracts';
import type { ChangeShareAccountRequest, CreateShareRequest, GoogleAccountDto } from '../shared/contracts';
import { GoogleAccounts } from './GoogleAccounts';
import type { AdminShareDto, AnalyticsQuery, AnalyticsResponse, UploadersResponse, AdminUploadsResponse, AdminMonitoredUploadDto, DriveStatusResponse, UploadStatus, ObservedUploadPhase } from '../shared/contracts';
import './admin-v2.css';
import { ApiClient, ApiError } from './api';
import { formatBytes } from './previews';

/** Shared safe messaging for dashboard requests and the route authentication forms. */
export function safeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Không thể xác thực. Kiểm tra mật khẩu hoặc mã PIN rồi thử lại.';
    if (['SHARE_EXPIRED', 'SHARE_INACTIVE', 'NOT_FOUND'].includes(error.code)) return 'Link này không còn khả dụng. Hãy liên hệ người gửi link.';
    if (['CAPACITY_EXCEEDED', 'DRIVE_QUOTA_EXCEEDED'].includes(error.code)) return 'Đã chạm hạn mức lưu trữ. Hãy liên hệ quản trị viên.';
    if (error.code === 'RATE_LIMITED') return 'Có quá nhiều yêu cầu. Vui lòng chờ một lát rồi thử lại.';
  }
  return 'Chưa thể hoàn tất yêu cầu. Kiểm tra kết nối và thử lại.';
}
export function parseDriveFolder(value: string): string {
  const input = value.trim();
  if (/^[\w-]+$/u.test(input)) return input;
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.hostname !== 'drive.google.com' || url.username || url.password || url.port) throw new Error();
    const id = url.pathname.match(/^\/drive(?:\/u\/\d+)?\/folders\/([\w-]+)\/?$/u)?.[1]
      ?? (url.pathname === '/open' ? url.searchParams.get('id') : null);
    if (id && /^[\w-]+$/u.test(id)) return id;
  } catch { /* Show a local validation message, never fetch the supplied URL. */ }
  throw new Error('Dán Folder ID hoặc URL thư mục https://drive.google.com/drive/folders/…');
}

export interface AdminDashboardProps { api: ApiClient; tab?: AdminTab; onOpenGoogle?: () => void }

/** Authenticated share management; the route owns login/session/logout and tabs. */
export function AdminDashboard({ api, tab = 'links', onOpenGoogle }: AdminDashboardProps) {
  const [shares, setShares] = useState<AdminShareDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [copyFallback, setCopyFallback] = useState('');
  const [shareBusy, setShareBusy] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [folder, setFolder] = useState('');
  const [pin, setPin] = useState('');
  const [limit, setLimit] = useState('10');
  const [busy, setBusy] = useState(false);
  const [folderMode, setFolderMode] = useState<'auto' | 'manual'>('auto');
  // null is loading; unavailable restores the pre-v4 env-only request contract.
  const [accounts, setAccounts] = useState<GoogleAccountDto[] | null | 'unavailable'>(null);
  const legacyEnvMode = accounts === 'unavailable';
  const loadedAccounts = Array.isArray(accounts) ? accounts : null;
  const [accountId, setAccountId] = useState('');
  const [accountChosen, setAccountChosen] = useState(false);
  // In-memory only: retries never reconstruct a payload or resolve a new default.
  const [pending, setPending] = useState<{ key: string; payload: CreateShareRequest } | null>(null);
  const usableAccounts = loadedAccounts?.filter((account) => account.status === 'active') ?? [];
  const preferredAccountId = usableAccounts.find((account) => account.isDefault)?.id
    ?? usableAccounts.find((account) => account.id === 'env')?.id ?? '';
  const selectedAccountId = pending ? pending.payload.accountId ?? 'env'
    : legacyEnvMode ? 'env' : accountChosen ? accountId : preferredAccountId;
  const selectedAccount = usableAccounts.find((account) => account.id === selectedAccountId);
  const rootLabel = selectedAccountId === 'env' ? 'Team Uploads' : 'Gather Uploads';
  const [transfer, setTransfer] = useState<{ share: AdminShareDto; target: string; payload?: ChangeShareAccountRequest; retryable?: boolean; error?: string } | null>(null);
  const transferInFlight = useRef(false);
  const transferButton = useRef<HTMLButtonElement | null>(null);
  const sharesHeading = useRef<HTMLHeadingElement>(null);
  const receiveAccounts = useCallback((next: GoogleAccountDto[]) => { setAccounts(next); }, []);
  const refreshShares = useCallback(() => { setAttempt((old) => old + 1); }, []);
  // Leaving links closes only the dialog, never the pending create snapshot/key.
  useEffect(() => { if (tab !== 'links' && !transferInFlight.current) setTransfer(null); }, [tab]);
  const inFlight = useRef(false);
  const [canRetry, setCanRetry] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectedAccountId !== 'env' && !pending) setFolderMode('auto');
  }, [selectedAccountId, pending]);
  useEffect(() => {
    // The settings panel loads client configuration too, so its success callback
    // alone cannot distinguish a legacy accounts endpoint from a pending request.
    const controller = new AbortController();
    setAccounts(null);
    void api.listGoogleAccounts(controller.signal)
      .then((result) => { if (!controller.signal.aborted) setAccounts(result.accounts); })
      .catch(() => { if (!controller.signal.aborted) setAccounts('unavailable'); });
    return () => controller.abort();
  }, [api]);
  useEffect(() => {
    if (!retryAt) return;
    let timer: ReturnType<typeof setTimeout>;
    const checkDeadline = () => {
      const remaining = retryAt - Date.now();
      if (remaining <= 0) setWaiting(false);
      else timer = setTimeout(checkDeadline, Math.min(remaining, 2_147_483_647));
    };
    checkDeadline();
    return () => clearTimeout(timer);
  }, [retryAt]);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError(''); setLoadFailed(false);
    void api.listShares(controller.signal).then((result) => { if (!controller.signal.aborted) setShares(result.shares); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) { setLoadFailed(true); setError(safeError(reason)); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, attempt]);
  async function submitSnapshot(snapshot: NonNullable<typeof pending>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setCanRetry(false); setError(''); setFeedback('');
    try {
      const result = await api.createShare(snapshot.payload, snapshot.key);
      setShares((old) => [result, ...old.filter((share) => share.id !== result.id)]);
      setTitle(''); setFolder(''); setPin(''); setLimit('10'); setFolderMode('auto');
      setPending(null); setRetryAt(0); setWaiting(false); setAccountChosen(false);
      setFeedback('Đã tạo link chia sẻ. Sao chép link để gửi cho nhóm.');
    } catch (reason) {
      const retryable = reason instanceof ApiError && reason.retryable;
      const delay = reason instanceof ApiError && Number.isFinite(reason.retryAfterMs) ? Math.max(0, reason.retryAfterMs) : 0;
      setCanRetry(retryable); setRetryAt(Date.now() + delay); setWaiting(delay > 0);
      setError(reason instanceof ApiError && reason.code === 'CONFLICT'
        ? retryable ? 'Yêu cầu đang được xử lý. Chờ rồi thử lại với cùng thông tin.' : 'Yêu cầu này không thể tiếp tục. Làm mới danh sách trước khi bắt đầu yêu cầu mới.'
        : safeError(reason));
    } finally { inFlight.current = false; setBusy(false); }
  }
  function create(event: FormEvent) {
    event.preventDefault(); if (inFlight.current || pending || loading) return;
    setError(''); setFeedback('');
    if (!legacyEnvMode && !selectedAccount) { setError('Chọn một tài khoản Google đang hoạt động trước khi tạo link.'); return; }
    if (folderMode === 'manual' && selectedAccountId !== 'env') { setError('Chỉ tài khoản từ biến môi trường hỗ trợ nhập thư mục thủ công.'); return; }
    const maxFileBytes = Math.floor(Number(limit) * 1024 ** 3);
    if (!title.trim() || !Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0 || maxFileBytes > MAX_FILE_BYTES) { setError('Nhập tên link và hạn mức lớn hơn 0, tối đa 10 GB mỗi file.'); return; }
    let destination: { folderMode: 'auto' } | { folderMode: 'manual'; folderId: string };
    let normalizedTitle = title.trim();
    if (folderMode === 'auto') {
      try { normalizedTitle = normalizeFolderName(title); }
      catch { setError('Tên thư mục phải có 1–200 ký tự, không chứa dấu gạch chéo hoặc ký tự điều khiển, không chỉ là dấu chấm.'); return; }
      destination = { folderMode: 'auto' };
    } else {
      try { destination = { folderMode: 'manual', folderId: parseDriveFolder(folder) }; }
      catch { setError('Folder chưa hợp lệ. Dán Folder ID hoặc URL thư mục Google Drive.'); return; }
    }
    const payload: CreateShareRequest = destination.folderMode === 'auto'
      ? { title: normalizedTitle, folderMode: 'auto', maxFileBytes, ...(pin ? { passcode: pin } : {}) }
      : { title: normalizedTitle, folderMode: 'manual', folderId: destination.folderId, maxFileBytes, ...(pin ? { passcode: pin } : {}) };
    // Legacy servers expect no accountId; retries keep that exact contract even
    // if the accounts endpoint becomes available while this request is pending.
    if (!legacyEnvMode) payload.accountId = selectedAccountId;
    const snapshot = { key: crypto.randomUUID(), payload: Object.freeze(payload) };
    setPending(snapshot);
    void submitSnapshot(snapshot);
  }
  function startNewRequest() {
    if (inFlight.current) return;
    setPending(null); setCanRetry(false); setRetryAt(0); setWaiting(false); setError('');
    setFeedback('Yêu cầu cũ có thể đã tạo thư mục hoặc link. Hãy làm mới danh sách và kiểm tra Drive trước khi tạo lại.');
    // Focus after the disabled payload controls have been unlocked.
    requestAnimationFrame(() => titleInput.current?.focus());
  }
  async function setActive(share: AdminShareDto, active: boolean) {
    setShareBusy(share.id); setCopyFallback('');
    try {
      const updated = await api.updateShare(share.id, { active });
      setShares((old) => old.map((item) => item.id === share.id ? updated : item));
      setFeedback(active ? `Đã mở lại link “${share.title}”.` : `Đã tắt link “${share.title}”. Người gửi không thể tải lên nữa; file đã gửi vẫn nằm trên Drive.`);
    } catch (failure) { setFeedback(safeError(failure)); }
    finally { setShareBusy(null); }
  }
  async function removeShare(share: AdminShareDto) {
    if (!window.confirm(`Xóa link “${share.title}”?\nLink sẽ biến mất khỏi danh sách và không thể khôi phục. Thư mục trên Google Drive không bị xóa.`)) return;
    setShareBusy(share.id); setCopyFallback('');
    try {
      await api.deleteShare(share.id);
      setShares((old) => old.filter((item) => item.id !== share.id));
      setFeedback(`Đã xóa link “${share.title}”.`);
    } catch (failure) {
      setFeedback(failure instanceof ApiError && failure.status === 409
        ? `Link “${share.title}” đã có lượt upload nên không thể xóa. Hãy dùng “Tắt link”.` : safeError(failure));
    } finally { setShareBusy(null); }
  }
  function closeTransfer() {
    if (transferInFlight.current) return;
    setTransfer(null);
    transferButton.current?.focus();
  }
  async function changeAccount() {
    if (!transfer || transferInFlight.current || (transfer.payload && !transfer.retryable)) return;
    const payload = transfer.payload ?? Object.freeze({ accountId: transfer.target, expectedAccountId: transfer.share.accountId ?? 'env' });
    if (!transfer.payload && !usableAccounts.some((account) => account.id === payload.accountId)) return;
    transferInFlight.current = true; setShareBusy(transfer.share.id);
    setTransfer({ ...transfer, payload, error: '' });
    try {
      const updated = await api.changeShareAccount(transfer.share.id, payload);
      setShares((old) => old.map((item) => item.id === updated.id ? updated : item));
      setFeedback('Đã chuyển tài khoản cho link. File cũ và lượt tải lên đang chạy vẫn ở tài khoản cũ.');
      setTransfer(null); transferButton.current?.focus();
    } catch (reason) {
      const changed = reason instanceof ApiError && reason.code === 'SHARE_ACCOUNT_CHANGED';
      setTransfer({ ...transfer, payload, retryable: !changed && reason instanceof ApiError && reason.retryable,
        error: changed ? 'Tài khoản của link đã thay đổi. Đóng hộp xác nhận và làm mới danh sách trước khi chuyển lại.' : safeError(reason) });
    } finally { transferInFlight.current = false; setShareBusy(null); }
  }
  const accountLabel = (id: string, email?: string | null) => email || loadedAccounts?.find((account) => account.id === id)?.email || (id === 'env' ? 'Tài khoản từ biến môi trường' : 'Tài khoản Google đã lưu');
  const accountWarning = (account: GoogleAccountDto | undefined): string | null => {
    if (account?.status === 'needs_reauth') return 'Tài khoản cần cấp quyền lại';
    if (account?.health?.state !== 'error') return null;
    switch (account.health.errorCode) {
      case 'DRIVE_AUTH_UNAVAILABLE': return 'Chưa thể xác thực với Google Drive';
      case 'DRIVE_QUOTA_EXCEEDED': return 'Google Drive đã hết dung lượng';
      default: return 'Chưa thể kết nối Google Drive';
    }
  };
  const warningAccounts = loadedAccounts?.filter((account) => accountWarning(account)) ?? [];
  const googleLink = <a className="button" href="/admin/google" onClick={(event) => {
    if (onOpenGoogle && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault(); onOpenGoogle();
    }
  }}>Mở Tài khoản Google</a>;
  async function copy(share: AdminShareDto) {
    const url = new URL(`/s/${encodeURIComponent(share.slug)}`, window.location.origin).href;
    setCopyFallback('');
    try { await navigator.clipboard.writeText(url); setFeedback(`Đã sao chép link “${share.title}”.`); }
    catch { setCopyFallback(url); setFeedback('Trình duyệt không cho phép sao chép. Chọn và sao chép link bên dưới.'); }
  }
  return <>{tab === 'google' && <GoogleAccounts api={api} onAccountsChange={receiveAccounts} onRefresh={refreshShares} />}
    <div hidden={tab !== 'links'}>
      {warningAccounts.length > 0 && <div className="share-account-warning" role="status"><AlertTriangle aria-hidden="true" /><p><strong>{warningAccounts.length} tài khoản Google cần kiểm tra.</strong> Quyền truy cập hoặc kết nối Drive có thể ảnh hưởng đến việc nhận file mới.</p>{googleLink}</div>}
      <div className="dashboard-grid"><section className="shares-section" aria-labelledby="shares-heading"><div className="section-heading"><div className="share-heading"><h2 ref={sharesHeading} tabIndex={-1} id="shares-heading">Link chia sẻ</h2><span className="muted">{shares.length} không gian</span></div><button className="text-button" disabled={loading} onClick={() => setAttempt((old) => old + 1)}><RotateCcw aria-hidden="true" />Làm mới danh sách</button></div>
    {loading ? <p role="status">Đang tải các link…</p> : loadFailed ? <p className="empty-state">Chưa tải được danh sách. Chọn “Làm mới danh sách” để thử lại.</p> : shares.length === 0 ? <div className="dashboard-empty"><Folder aria-hidden="true" /><h3>Một link, cả nhóm cùng gửi.</h3><p>Tạo link đầu tiên để bắt đầu nhận ảnh và video vào Drive.</p></div> : <ul className="link-list">{shares.map((share) => {
      const sourceId = share.accountId ?? 'env';
      const source = loadedAccounts?.find((account) => account.id === sourceId);
      const warning = accountWarning(source);
      const target = usableAccounts.find((account) => account.id !== sourceId);
      const transferAction = target && <button className={warning ? 'google-accent' : 'share-secondary'} disabled={shareBusy !== null || transfer !== null} aria-haspopup="dialog" aria-label={`Chuyển tài khoản cho link ${share.title}`} onClick={(event) => { transferButton.current = event.currentTarget; setTransfer({ share: Object.freeze({ ...share }), target: target.id }); }}><ArrowRightLeft aria-hidden="true" />Chuyển tài khoản</button>;
      return <li className="link" key={share.id}><div className="share-title-row"><h3>{share.title}</h3><div className="share-chips"><span className={`chip ${share.active && !(share.expiresAt && Date.parse(share.expiresAt) <= Date.now()) ? 'ok' : 'bad'}`}>{share.active ? share.expiresAt && Date.parse(share.expiresAt) <= Date.now() ? 'Đã hết hạn' : 'Đang mở' : 'Đã đóng'}</span><span className="chip">{share.requiresPasscode ? 'Có mã PIN' : 'Không có PIN'}</span>{warning && <span className="chip share-warning-chip">{warning}</span>}</div></div><div className="share-url-row"><div className="share-detail"><code className="url">/s/{share.slug}</code><span className="share-limit">Hạn mức {formatBytes(share.maxFileBytes)} / file</span><span className="share-account-destination">Lưu vào <AccountIdentity account={{ id: sourceId, email: accountLabel(sourceId, share.accountEmail), displayName: source?.displayName }} /></span></div><div className="share-actions">{warning && transferAction}<button className={warning && target ? 'share-secondary' : 'google-accent'} aria-label={`Sao chép link ${share.title}`} onClick={() => { void copy(share); }}><Copy aria-hidden="true" /><span>Copy link</span></button>{!warning && transferAction}<button className="share-secondary" disabled={shareBusy !== null} aria-label={`${share.active ? 'Tắt' : 'Mở lại'} link ${share.title}`} onClick={() => { void setActive(share, !share.active); }}><Power aria-hidden="true" /><span>{share.active ? 'Tắt link' : 'Mở lại'}</span></button><button className="share-secondary share-danger" disabled={shareBusy !== null} aria-label={`Xóa link ${share.title}`} onClick={() => { void removeShare(share); }}><Trash2 aria-hidden="true" /><span>Xóa</span></button></div></div>{warning && !target && <div className="share-transfer-help"><p>Chưa có tài khoản khác đang hoạt động để chuyển link. Kiểm tra hoặc kết nối thêm tài khoản Google.</p>{googleLink}</div>}</li>;
    })}</ul>}
    {transfer && <AdminDialog open={tab === 'links'} title={`Chuyển tài khoản cho “${transfer.share.title}”`} busy={shareBusy !== null} onCancel={closeTransfer} onSubmit={changeAccount} returnFocusRef={transferButton} fallbackFocusRef={sharesHeading}
      description={<p>Đang lưu vào <AccountIdentity account={{ id: transfer.share.accountId ?? 'env', email: accountLabel(transfer.share.accountId ?? 'env', transfer.share.accountEmail) }} /></p>}
      actions={<><button type="button" onClick={closeTransfer}>Hủy</button><button type="submit" className="google-accent" disabled={(!!transfer.payload && !transfer.retryable) || (!transfer.payload && !usableAccounts.some((account) => account.id === transfer.target))}>{shareBusy !== null ? 'Đang chuyển tài khoản…' : transfer.payload ? 'Thử lại chuyển tài khoản' : 'Chuyển tài khoản'}</button></>}>
      <AccountRadioGroup accounts={(loadedAccounts ?? []).filter((account) => account.id !== (transfer.share.accountId ?? 'env'))} legend="File mới sẽ vào" name="transfer-account" value={transfer.target} disabled={shareBusy !== null || !!transfer.payload} onChange={(target) => setTransfer({ ...transfer, target })} />
      <ul className="share-transfer-effects"><li>File mới sẽ vào thư mục được tạo trong {transfer.target === 'env' ? 'Team Uploads' : 'Gather Uploads'} của {accountLabel(transfer.target)}.</li><li>File cũ vẫn ở tài khoản cũ, không bị di chuyển hoặc xóa.</li><li>Lượt tải lên đang chạy hoàn tất ở tài khoản cũ.</li></ul>
      {transfer.error && <p role="alert">{transfer.error}</p>}
    </AdminDialog>}
    <p role="status" className="feedback">{feedback}</p>{copyFallback && <label>Sao chép thủ công<input readOnly value={copyFallback} onFocus={(event) => event.currentTarget.select()} /></label>}
  </section><aside className="create-panel"><p className="eyebrow">THÊM MỘT KHÔNG GIAN</p><h2>Tạo link mới</h2><p className="muted">Chọn nơi lưu. Gửi link. Để cả nhóm góp những khoảnh khắc.</p><form className="stack" onSubmit={create}>
    {loadedAccounts !== null && <><AccountRadioGroup accounts={loadedAccounts} legend="Lưu vào tài khoản" name="create-account" disabled={busy || pending !== null} value={selectedAccountId} onChange={(id) => { setAccountId(id); setAccountChosen(true); }} />{!selectedAccount && !pending && <p className="muted">Chọn tài khoản đang hoạt động hoặc mở Tài khoản Google để kết nối thêm.</p>}</>}
    {legacyEnvMode && <p className="muted" role="status">Chưa tải được danh sách tài khoản Google. Bạn vẫn có thể tạo link bằng tài khoản từ biến môi trường.</p>}
    <label>Tên link<input ref={titleInput} disabled={busy || pending !== null} required maxLength={200} placeholder="Ví dụ: Hậu trường buổi chụp" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    <fieldset className="share-destination" disabled={busy || pending !== null} aria-describedby="destination-help">
      <legend>Thư mục lưu</legend>
      <label className="share-destination-option"><input type="radio" name="folderMode" value="auto" aria-label="Tạo thư mục mới" checked={folderMode === 'auto'} onChange={() => setFolderMode('auto')} /><span><strong>Tạo thư mục mới</strong><small className="share-folder-preview">{rootLabel} / {title.trim().normalize('NFC') || 'Tên link của bạn'}</small></span></label>
      {selectedAccountId === 'env' && <label className="share-destination-option"><input type="radio" name="folderMode" value="manual" aria-label="Nhập Folder ID / URL thủ công" checked={folderMode === 'manual'} onChange={() => setFolderMode('manual')} /><span><strong>Dùng thư mục có sẵn</strong><small>Nhập Folder ID · chỉ với tài khoản biến môi trường</small></span></label>}
      {selectedAccountId !== 'env' && <small>Nhập thư mục thủ công chỉ dành cho tài khoản từ biến môi trường.</small>}
      {folderMode === 'auto' ? <div id="destination-help" className="share-destination-help"><small>Mỗi link mới có thư mục riêng, kể cả khi trùng tên. Thư mục chỉ được tạo khi bạn gửi yêu cầu.</small></div> : <><p id="destination-help" className="muted">Dùng thư mục đã cấp quyền cho ứng dụng.</p><label>Google Drive Folder ID / URL<input required aria-label="Google Drive Folder ID / URL" value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="drive.google.com/drive/folders/…" aria-describedby="folder-help" /><small id="folder-help">Thư mục phải thuộc tài khoản Drive đã kết nối và đã cấp quyền drive.file cho ứng dụng.</small></label></>}
    </fieldset>
    <label>Mã PIN <span className="muted">(tùy chọn)</span><input disabled={busy || pending !== null} type="password" minLength={4} maxLength={256} autoComplete="new-password" value={pin} onChange={(event) => setPin(event.target.value)} placeholder="Ít nhất 4 ký tự" /></label>
    <label>Hạn mức mỗi file (GB)<input disabled={busy || pending !== null} type="number" aria-label="Hạn mức mỗi file (GB)" required min="0.01" max="10" step="0.01" value={limit} onChange={(event) => setLimit(event.target.value)} aria-describedby="limit-help" /><small id="limit-help">1 GB = 1 GiB (1.024³ byte). Không phải tổng dung lượng link.</small></label>
    {error && <p className="notice" role="alert">{error}</p>}
    <p role="status" className="share-create-status">{busy ? folderMode === 'auto' ? 'Đang tạo thư mục và link…' : 'Đang tạo link…' : pending && canRetry ? waiting ? 'Vui lòng chờ trước khi thử lại. Thông tin yêu cầu được giữ nguyên.' : 'Có thể thử lại tạo link với cùng thông tin.' : ''}</p>
    {pending && !busy ? <div className="share-create-recovery">
      {canRetry && <button type="button" className="primary" disabled={waiting} onClick={() => { if (canRetry && Date.now() >= retryAt) void submitSnapshot(pending); }}>Thử lại tạo link</button>}
      <p id="share-recovery-help">Yêu cầu cũ có thể đã tạo thư mục hoặc link. Hãy làm mới danh sách và kiểm tra Drive trước khi tạo lại. Tải lại trang sẽ mất khả năng thử lại yêu cầu này.</p>
      <button type="button" aria-describedby="share-recovery-help" onClick={startNewRequest}>Bắt đầu yêu cầu mới</button>
    </div> : <button className="primary" disabled={busy || loading || (!legacyEnvMode && !selectedAccount)}>{busy ? folderMode === 'auto' ? 'Đang tạo thư mục và link…' : 'Đang tạo link…' : 'Tạo link chia sẻ'}</button>}
  </form></aside></div></div>{tab === 'activity' && <AdminInsights api={api} shares={shares} />}</>;
}

interface Snapshot<T> { data?: T; loading: boolean; error: boolean }
/** Recursive timeouts never overlap; cleanup also rejects late, abort-ignoring responses. */
function useSnapshot<T>(load: (signal: AbortSignal) => Promise<T>, interval: number, enabled: boolean, unauthorized: () => void) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>({ loading: true, error: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    setSnapshot({ loading: true, error: false });
    async function poll() {
      try {
        const data = await load(controller.signal);
        if (controller.signal.aborted) return;
        failures = 0;
        setSnapshot({ data, loading: false, error: false });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) { unauthorized(); return; }
        failures++;
        setSnapshot((old) => ({ ...old, loading: false, error: true }));
      }
      if (!controller.signal.aborted) timer = setTimeout(() => { void poll(); }, document.hidden ? 30_000 : Math.min(30_000, interval * 2 ** failures));
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [load, interval, enabled, unauthorized, attempt]);
  return { ...snapshot, retry: () => setAttempt((value) => value + 1) };
}
const dateText = (value: string | null) => value ? new Date(value).toLocaleString('vi-VN') : 'Chưa có';
const count = (value: number) => value.toLocaleString('vi-VN');
const gb = (bytes: number) => `${(bytes / 1_000_000_000).toLocaleString('vi-VN', { maximumFractionDigits: 3 })} GB`;
function SnapshotNotice({ snapshot, label }: { snapshot: Snapshot<unknown> & { retry: () => void }; label: string }) {
  return <>{snapshot.loading && <p role="status">Đang tải {label}…</p>}{snapshot.error && <div className="notice"><p>{snapshot.data ? 'Dữ liệu cũ — chưa thể cập nhật.' : 'Chưa tải được dữ liệu.'} Kiểm tra kết nối.</p><button onClick={snapshot.retry}>Thử lại {label}</button></div>}</>;
}
function Pages({ name, cursors, next, onChange }: { name: string; cursors: (string | undefined)[]; next?: string | null; onChange: (value: (string | undefined)[]) => void }) {
  return <nav className="admin-pages" aria-label={`Phân trang ${name}`}><button disabled={cursors.length === 1} onClick={() => onChange(cursors.slice(0, -1))}>Trang trước {name}</button><span>Trang {cursors.length}{next ? ' · Còn trang' : ''}</span><button disabled={!next} onClick={() => { if (next) onChange([...cursors, next]); }}>Trang sau {name}</button></nav>;
}
const serverLabels: Record<UploadStatus, string> = {
  allocating: 'Đang cấp chỗ', initiating: 'Đang khởi tạo', ready: 'Sẵn sàng', verifying: 'Đang xác minh',
  retryable_error: 'Lỗi có thể thử lại', cancel_requested: 'Đang yêu cầu hủy', completed: 'Đã xác minh', failed: 'Thất bại', expired: 'Hết hạn', cancelled: 'Đã hủy',
};
const phaseLabels: Record<ObservedUploadPhase, string> = { preparing: 'Đang chuẩn bị', uploading: 'Đang tải', paused: 'Tạm dừng', retrying: 'Đang thử lại', verifying: 'Đang xác minh', failed: 'Lỗi trình duyệt', cancelled: 'Đã hủy tại trình duyệt' };
function ObservedProgress({ upload, stale }: { upload: AdminMonitoredUploadDto; stale: boolean }) {
  if (upload.state === 'completed') return <span>✓ Đã xác minh · 100%</span>;
  if (['failed', 'expired', 'cancelled'].includes(upload.state)) return <span>{serverLabels[upload.state]}</span>;
  if (!upload.observed) return <span>Chưa có tín hiệu</span>;
  const observed = upload.observed;
  const percent = Math.min(99, Math.max(0, Math.floor(observed.bytes / Math.max(1, upload.sizeBytes) * 100)));
  const old = stale || observed.freshness === 'stale' || Date.now() - Date.parse(observed.receivedAt) > 10_000;
  return <div className="admin-observed"><span className={`chip ${observed.phase === 'failed' ? 'bad' : observed.phase === 'uploading' ? 'run' : ''}`}>{phaseLabels[observed.phase]}</span><span className={`chip ${old ? 'warn' : ''}`}>{old ? '◷ Tín hiệu cũ' : '● Tín hiệu trực tiếp'}</span><span className="observed-percent"> · {percent}%</span><progress max={100} value={percent} aria-label={`Tiến trình ${upload.name}`} aria-valuetext={`${percent}% — ước lượng từ trình duyệt${old ? ', tín hiệu cũ' : ''}`} /><small>{dateText(observed.receivedAt)}</small><small>Ước lượng từ trình duyệt, chưa xác minh</small></div>;
}

function AdminInsights({ api, shares }: { api: ApiClient; shares: AdminShareDto[] }) {
  const [filters, setFilters] = useState<AnalyticsQuery>({});
  const [shareId, setShareId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [filterError, setFilterError] = useState('');
  const [expired, setExpired] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  const [uploaderCursors, setUploaderCursors] = useState<(string | undefined)[]>([undefined]);
  const [uploadCursors, setUploadCursors] = useState<(string | undefined)[]>([undefined]);
  const [mode, setMode] = useState<'active' | 'terminal'>('active');
  const unauthorized = useCallback(() => setExpired(true), []);
  const loadAnalytics = useCallback((signal: AbortSignal) => api.getAnalytics(filters, signal), [api, filters]);
  const loadUploaders = useCallback((signal: AbortSignal) => api.listUploaders({ ...filters, limit: 50, cursor: uploaderCursors.at(-1) }, signal), [api, filters, uploaderCursors]);
  const loadUploads = useCallback((signal: AbortSignal) => api.listAdminUploads({ shareId: filters.shareId, state: mode, limit: 50, cursor: uploadCursors.at(-1) }, signal), [api, filters.shareId, mode, uploadCursors]);
  const loadDrive = useCallback((signal: AbortSignal) => api.getDriveStatus({ shareId: filters.shareId }, signal), [api, filters.shareId]);
  const analytics = useSnapshot<AnalyticsResponse>(loadAnalytics, 10_000, !expired && visible, unauthorized);
  const uploaders = useSnapshot<UploadersResponse>(loadUploaders, 10_000, !expired && visible, unauthorized);
  const uploads = useSnapshot<AdminUploadsResponse>(loadUploads, 2_000, !expired && visible, unauthorized);
  const drive = useSnapshot<DriveStatusResponse>(loadDrive, 10_000, !expired && visible, unauthorized);
  function applyFilters(event: FormEvent) {
    event.preventDefault();
    if (Boolean(from) !== Boolean(to) || (from && (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to)) || Date.parse(from) >= Date.parse(to)))) {
      setFilterError('Chọn đủ thời gian bắt đầu và kết thúc, với bắt đầu trước kết thúc.'); return;
    }
    setFilterError('');
    setUploaderCursors([undefined]); setUploadCursors([undefined]);
    setFilters({ ...(shareId ? { shareId } : {}), ...(from && to ? { from: new Date(from).toISOString(), to: new Date(to).toISOString() } : {}) });
  }
  const totals = analytics.data;
  const status = drive.data;
  const driveLabels: Record<DriveStatusResponse['state'], string> = { unknown: 'Chưa xác định', connected: 'Có quyền truy cập thư mục', auth_error: 'Lỗi xác thực Drive', permission_error: 'Không có quyền thư mục', quota_exceeded: 'Đã chạm hạn mức Drive', unavailable: 'Drive tạm không khả dụng' };
  return <div className="admin-insights">
    <header><p className="eyebrow">GATHER / HOẠT ĐỘNG</p><h1>Tổng quan upload</h1><p className="muted">Số liệu đã được máy chủ xác minh, không phải dung lượng hiện tại trên Drive.</p></header>
    {expired ? <p role="alert" className="notice">Phiên Admin đã hết hạn. Đã dừng cập nhật. <a href="/admin">Đăng nhập lại</a></p> : <>
      <form className="admin-filters" onSubmit={applyFilters}>
        <label>Phạm vi link<select value={shareId} onChange={(event) => setShareId(event.target.value)}><option value="">Tất cả link</option>{shares.map((share) => <option key={share.id} value={share.id}>{share.title}</option>)}</select></label>
        <label>Hoàn tất từ<input type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>Hoàn tất trước<input type="datetime-local" value={to} onChange={(event) => setTo(event.target.value)} /></label>
        <button type="submit">Áp dụng bộ lọc</button><p className="muted">Thời gian địa phương; bỏ trống cả hai để xem toàn thời gian. Chỉ lọc số liệu đã hoàn tất.</p>
        {filterError && <p role="alert" className="notice">{filterError}</p>}
      </form>
      <section className="admin-panel analytics-panel" aria-labelledby="analytics-heading">{totals && <p className="eyebrow analytics-scope">{totals.scope.from ? 'Khoảng thời gian đã chọn' : 'Toàn thời gian'}</p>}<h3 id="analytics-heading">Upload đã xác minh</h3><SnapshotNotice snapshot={analytics} label="thống kê" />
        {totals && <><p className="admin-timestamp">Cập nhật: {dateText(totals.generatedAt)}</p><dl className="admin-stats">
          {[[gb(totals.completed.bytes), 'Tổng dung lượng'], [count(totals.completed.files), 'Tổng file'], [count(totals.completed.byKind.image), 'Ảnh'], [count(totals.completed.byKind.video), 'Video'], [count(totals.completed.byKind.other), 'File khác'], [count(totals.completed.senderGroups), 'Nhóm người gửi']].map(([value, label]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl><p className="analytics-counts">Hiện tại (không lọc ngày): {count(totals.current.active)} đang xử lý · {count(totals.current.failed)} thất bại · {count(totals.current.expired)} hết hạn · {count(totals.current.cancelled)} đã hủy.</p><p className="muted">1 GB = 1.000.000.000 byte. File khác hiện chưa được hỗ trợ upload.</p></>}
      </section>
      <section className="admin-panel" aria-labelledby="uploaders-heading"><h3 id="uploaders-heading">Người upload</h3><p className="muted">Danh tính theo phiên tự khai tên, không phải tài khoản xác thực. Đang xử lý / lỗi là trạng thái hiện tại, không lọc ngày.</p><SnapshotNotice snapshot={uploaders} label="người upload" />
        {uploaders.data && <><p className="admin-timestamp">Cập nhật: {dateText(uploaders.data.generatedAt)}</p><div className="admin-table-scroll" role="region" aria-label="Bảng người upload" tabIndex={0}><table><caption>Người gửi theo bộ lọc — tối đa 50 dòng mỗi trang, không phải tổng toàn hệ thống</caption><thead><tr>{['Người gửi / định danh', 'File đã xác minh', 'Dung lượng', 'Ảnh', 'Video', 'Khác', 'Đang xử lý', 'Lỗi', 'Hoạt động cuối'].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead><tbody>{Array.from(new Map(uploaders.data.uploaders.map((row) => [row.uploaderKey, row])).values()).map((row) => <tr key={row.uploaderKey}><th scope="row">{row.displayName}<code>{row.uploaderKey}</code><small>{row.identityKind === 'legacy_name' ? 'Dữ liệu cũ — nhóm theo tên, có thể gồm nhiều người' : row.identityKind === 'session' ? 'Phiên người gửi' : 'Thành viên cũ'}{row.nameVariantCount > 1 ? ` · ${row.nameVariantCount} tên đã dùng` : ''}</small></th><td>{count(row.completedFiles)}</td><td>{gb(row.completedBytes)}</td><td>{count(row.byKind.image)}</td><td>{count(row.byKind.video)}</td><td>{count(row.byKind.other)}</td><td>{count(row.activeFiles)}</td><td>{count(row.failedFiles)}</td><td>{dateText(row.lastActivityAt)}</td></tr>)}</tbody></table></div>{uploaders.data.uploaders.length === 0 && <p className="empty-state">Chưa có người upload trong phạm vi này.</p>}<Pages name="người upload" cursors={uploaderCursors} next={uploaders.data.nextCursor} onChange={setUploaderCursors} /></>}
      </section>
      <section className="admin-panel" aria-labelledby="monitor-heading"><div className="admin-panel-heading"><h3 id="monitor-heading">Giám sát upload</h3><label>Danh sách upload<select value={mode} onChange={(event) => { setMode(event.target.value as 'active' | 'terminal'); setUploadCursors([undefined]); }}><option value="active">Đang xử lý</option><option value="terminal">Lịch sử kết thúc</option></select></label></div><p className="muted">Cập nhật mỗi 2 giây khi tab hiển thị. Không lọc ngày. Đang xử lý không đồng nghĩa đang truyền dữ liệu.</p><SnapshotNotice snapshot={uploads} label="giám sát" />
        {uploads.data && <><p className="admin-timestamp">Cập nhật: {dateText(uploads.data.generatedAt)}</p><div className="admin-table-scroll" role="region" aria-label="Bảng giám sát upload" tabIndex={0}><table><caption>{mode === 'active' ? 'Upload đang xử lý' : 'Upload đã kết thúc'} — tối đa 50 dòng mỗi trang</caption><thead><tr>{['File / dung lượng', 'Người gửi / link', 'Máy chủ', 'Tín hiệu trình duyệt'].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead><tbody>{Array.from(new Map(uploads.data.uploads.map((row) => [row.id, row])).values()).map((row) => <tr key={row.id}><th scope="row">{row.name}<small>{formatBytes(row.sizeBytes)}</small></th><td>{row.uploaderName}<code>{row.uploaderKey}</code><small>{shares.find((share) => share.id === row.shareId)?.title ?? row.shareId ?? 'Dữ liệu cũ'}</small></td><td><span className={`chip ${row.state === 'completed' ? 'ok' : ['failed', 'expired', 'retryable_error'].includes(row.state) ? 'bad' : row.state === 'ready' ? 'run' : ''}`}>{serverLabels[row.state]}</span></td><td><ObservedProgress upload={row} stale={uploads.error} /></td></tr>)}</tbody></table></div>{uploads.data.uploads.length === 0 && <p className="empty-state">{mode === 'active' ? 'Không có upload đang xử lý.' : 'Chưa có lịch sử kết thúc.'}</p>}<Pages name="upload" cursors={uploadCursors} next={uploads.data.nextCursor} onChange={setUploadCursors} /></>}
      </section>
      <section className="admin-panel" aria-labelledby="drive-heading"><h3 id="drive-heading">Trạng thái bộ nhớ Drive</h3><SnapshotNotice snapshot={drive} label="Drive" />{status && <><p className={`admin-drive-state chip ${status.state === 'connected' && !status.stale && !drive.error ? 'ok' : 'warn'}`}>{status.stale || drive.error || status.state !== 'connected' ? '◷' : '✓'} {driveLabels[status.state]}{status.stale || drive.error ? ' · Dữ liệu cũ / chưa được kiểm tra gần đây' : ''}</p><dl className="admin-drive-details"><div><dt>Phạm vi kiểm tra</dt><dd>{status.scope === 'default' ? 'Thư mục mặc định (không phải mọi link)' : shares.find((share) => share.id === status.shareId)?.title ?? status.shareId}</dd></div><div><dt>Kiểm tra lần cuối</dt><dd>{dateText(status.checkedAt)}</dd></div><div><dt>Thành công lần cuối</dt><dd>{dateText(status.lastSuccessAt)}</dd></div></dl></>}<p className="muted">Dung lượng đã dùng / còn lại: chưa biết. Không có dữ liệu quota, không có nghĩa là không giới hạn. Kiểm tra quyền thư mục không bảo đảm upload tiếp theo thành công.</p></section>
    </>}
  </div>;
}

export default AdminDashboard;

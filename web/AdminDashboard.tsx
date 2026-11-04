import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Copy, Folder, Plus, RotateCcw } from 'lucide-react';
import { MAX_FILE_BYTES } from '../shared/contracts';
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

export interface AdminDashboardProps { api: ApiClient }

/** Authenticated share management; the route owns login/session/logout. */
export function AdminDashboard({ api }: AdminDashboardProps) {
  const [shares, setShares] = useState<AdminShareDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [copyFallback, setCopyFallback] = useState('');
  const [title, setTitle] = useState('');
  const [folder, setFolder] = useState('');
  const [pin, setPin] = useState('');
  const [limit, setLimit] = useState('10');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError(''); setLoadFailed(false);
    void api.listShares(controller.signal).then((result) => { if (!controller.signal.aborted) setShares(result.shares); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) { setLoadFailed(true); setError(safeError(reason)); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, attempt]);
  async function create(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setError(''); setFeedback('');
    let folderId: string;
    try { folderId = parseDriveFolder(folder); }
    catch { setError('Folder chưa hợp lệ. Dán Folder ID hoặc URL thư mục Google Drive.'); return; }
    const maxFileBytes = Math.floor(Number(limit) * 1024 ** 3);
    if (!title.trim() || !Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0 || maxFileBytes > MAX_FILE_BYTES) { setError('Nhập tên link và hạn mức lớn hơn 0, tối đa 10 GB mỗi file.'); return; }
    setBusy(true);
    try {
      const result = await api.createShare({ title: title.trim(), folderId, maxFileBytes, ...(pin ? { passcode: pin } : {}) });
      setShares((old) => [result, ...old]); setTitle(''); setFolder(''); setPin(''); setFeedback('Đã tạo link chia sẻ. Sao chép link để gửi cho nhóm.');
    } catch (reason) { setError(safeError(reason)); }
    finally { setBusy(false); }
  }
  async function copy(share: AdminShareDto) {
    const url = new URL(`/s/${encodeURIComponent(share.slug)}`, window.location.origin).href;
    setCopyFallback('');
    try { await navigator.clipboard.writeText(url); setFeedback(`Đã sao chép link “${share.title}”.`); }
    catch { setCopyFallback(url); setFeedback('Trình duyệt không cho phép sao chép. Chọn và sao chép link bên dưới.'); }
  }
  return <><div className="dashboard-grid"><section className="shares-section" aria-labelledby="shares-heading"><div className="section-heading"><h2 id="shares-heading">Link chia sẻ</h2><span className="muted">{shares.length} không gian</span></div>
    {loading ? <p role="status">Đang tải các link…</p> : loadFailed ? <p className="empty-state">Chưa tải được danh sách. Chọn “Làm mới danh sách” để thử lại.</p> : shares.length === 0 ? <div className="dashboard-empty"><Folder aria-hidden="true" /><h3>Một link, cả nhóm cùng gửi.</h3><p>Tạo link đầu tiên để bắt đầu nhận ảnh và video vào Drive.</p></div> : <ul className="share-list">{shares.map((share) => <li key={share.id}><div className="share-icon"><Folder aria-hidden="true" /></div><div className="share-detail"><h3>{share.title}</h3><p>{share.active ? share.expiresAt && Date.parse(share.expiresAt) <= Date.now() ? 'Đã hết hạn' : 'Đang mở' : 'Đã đóng'} · {share.requiresPasscode ? 'Có mã PIN' : 'Không có PIN'} · {formatBytes(share.maxFileBytes)} / file</p><code>/s/{share.slug}</code></div><button aria-label={`Sao chép link ${share.title}`} onClick={() => { void copy(share); }}><Copy aria-hidden="true" /><span>Copy link</span></button></li>)}</ul>}
    <p role="status" className="feedback">{feedback}</p>{copyFallback && <label>Sao chép thủ công<input readOnly value={copyFallback} onFocus={(event) => event.currentTarget.select()} /></label>}
    <button className="text-button" disabled={loading} onClick={() => setAttempt((old) => old + 1)}><RotateCcw aria-hidden="true" />Làm mới danh sách</button>
  </section><aside className="create-panel"><p className="eyebrow">THÊM MỘT KHÔNG GIAN</p><h2>Tạo link mới</h2><p className="muted">Chọn nơi lưu. Gửi link. Để cả nhóm góp những khoảnh khắc.</p><form className="stack" onSubmit={create}>
    <label>Tên link<input required maxLength={200} placeholder="Ví dụ: Hậu trường buổi chụp" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    <label>Google Drive Folder ID / URL<input required aria-label="Google Drive Folder ID / URL" value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="drive.google.com/drive/folders/…" aria-describedby="folder-help" /><small id="folder-help">Thư mục phải thuộc tài khoản Drive đã kết nối.</small></label>
    <label>Mã PIN <span className="muted">(tùy chọn)</span><input type="password" minLength={4} maxLength={256} autoComplete="new-password" value={pin} onChange={(event) => setPin(event.target.value)} placeholder="Ít nhất 4 ký tự" /></label>
    <label>Hạn mức mỗi file (GB)<input type="number" aria-label="Hạn mức mỗi file (GB)" required min="0.01" max="10" step="0.01" value={limit} onChange={(event) => setLimit(event.target.value)} aria-describedby="limit-help" /><small id="limit-help">1 GB = 1 GiB (1.024³ byte). Không phải tổng dung lượng link.</small></label>
    {error && <p className="notice" role="alert">{error}</p>}<button className="primary" disabled={busy || loading}>{busy ? 'Đang tạo link…' : 'Tạo link chia sẻ'}<Plus aria-hidden="true" /></button>
  </form></aside></div><AdminInsights api={api} shares={shares} /></>;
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
  return <div className="admin-observed"><span>{phaseLabels[observed.phase]} · {percent}%</span><progress max={100} value={percent} aria-label={`Tiến trình ${upload.name}`} aria-valuetext={`${percent}% — ước lượng từ trình duyệt${old ? ', tín hiệu cũ' : ''}`} /><small>{old ? '◷ Tín hiệu cũ' : '● Tín hiệu trực tiếp'} · {dateText(observed.receivedAt)}</small><small>Ước lượng từ trình duyệt, chưa xác minh</small></div>;
}

function AdminInsights({ api, shares }: { api: ApiClient; shares: AdminShareDto[] }) {
  const [filters, setFilters] = useState<AnalyticsQuery>({});
  const [shareId, setShareId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [filterError, setFilterError] = useState('');
  const [expired, setExpired] = useState(false);
  const [uploaderCursors, setUploaderCursors] = useState<(string | undefined)[]>([undefined]);
  const [uploadCursors, setUploadCursors] = useState<(string | undefined)[]>([undefined]);
  const [mode, setMode] = useState<'active' | 'terminal'>('active');
  const unauthorized = useCallback(() => setExpired(true), []);
  const loadAnalytics = useCallback((signal: AbortSignal) => api.getAnalytics(filters, signal), [api, filters]);
  const loadUploaders = useCallback((signal: AbortSignal) => api.listUploaders({ ...filters, limit: 50, cursor: uploaderCursors.at(-1) }, signal), [api, filters, uploaderCursors]);
  const loadUploads = useCallback((signal: AbortSignal) => api.listAdminUploads({ shareId: filters.shareId, state: mode, limit: 50, cursor: uploadCursors.at(-1) }, signal), [api, filters.shareId, mode, uploadCursors]);
  const loadDrive = useCallback((signal: AbortSignal) => api.getDriveStatus({ shareId: filters.shareId }, signal), [api, filters.shareId]);
  const analytics = useSnapshot<AnalyticsResponse>(loadAnalytics, 10_000, !expired, unauthorized);
  const uploaders = useSnapshot<UploadersResponse>(loadUploaders, 10_000, !expired, unauthorized);
  const uploads = useSnapshot<AdminUploadsResponse>(loadUploads, 2_000, !expired, unauthorized);
  const drive = useSnapshot<DriveStatusResponse>(loadDrive, 10_000, !expired, unauthorized);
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
    <header><p className="eyebrow">GATHER / HOẠT ĐỘNG</p><h2>Tổng quan upload</h2><p className="muted">Số liệu đã được máy chủ xác minh, không phải dung lượng hiện tại trên Drive.</p></header>
    {expired ? <p role="alert" className="notice">Phiên Admin đã hết hạn. Đã dừng cập nhật. <a href="/admin">Đăng nhập lại</a></p> : <>
      <form className="admin-filters" onSubmit={applyFilters}>
        <label>Phạm vi link<select value={shareId} onChange={(event) => setShareId(event.target.value)}><option value="">Tất cả link</option>{shares.map((share) => <option key={share.id} value={share.id}>{share.title}</option>)}</select></label>
        <label>Hoàn tất từ<input type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
        <label>Hoàn tất trước<input type="datetime-local" value={to} onChange={(event) => setTo(event.target.value)} /></label>
        <button type="submit">Áp dụng bộ lọc</button><p className="muted">Thời gian địa phương; bỏ trống cả hai để xem toàn thời gian. Chỉ lọc số liệu đã hoàn tất.</p>
        {filterError && <p role="alert" className="notice">{filterError}</p>}
      </form>
      <section className="admin-panel" aria-labelledby="analytics-heading"><h3 id="analytics-heading">Upload đã xác minh</h3><SnapshotNotice snapshot={analytics} label="thống kê" />
        {totals && <><p className="admin-timestamp">Cập nhật: {dateText(totals.generatedAt)} · {totals.scope.from ? 'Khoảng thời gian đã chọn' : 'Toàn thời gian'}</p><dl className="admin-stats">
          {[[gb(totals.completed.bytes), 'Tổng dung lượng'], [count(totals.completed.files), 'Tổng file'], [count(totals.completed.byKind.image), 'Ảnh'], [count(totals.completed.byKind.video), 'Video'], [count(totals.completed.byKind.other), 'File khác'], [count(totals.completed.senderGroups), 'Nhóm người gửi']].map(([value, label]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl><p className="muted">1 GB = 1.000.000.000 byte. File khác hiện chưa được hỗ trợ upload.</p><p>Hiện tại (không lọc ngày): {count(totals.current.active)} đang xử lý · {count(totals.current.failed)} thất bại · {count(totals.current.expired)} hết hạn · {count(totals.current.cancelled)} đã hủy.</p></>}
      </section>
      <section className="admin-panel" aria-labelledby="uploaders-heading"><h3 id="uploaders-heading">Người upload</h3><p className="muted">Danh tính theo phiên tự khai tên, không phải tài khoản xác thực. Đang xử lý / lỗi là trạng thái hiện tại, không lọc ngày.</p><SnapshotNotice snapshot={uploaders} label="người upload" />
        {uploaders.data && <><p className="admin-timestamp">Cập nhật: {dateText(uploaders.data.generatedAt)}</p><div className="admin-table-scroll" role="region" aria-label="Bảng người upload" tabIndex={0}><table><caption>Người gửi theo bộ lọc — tối đa 50 dòng mỗi trang, không phải tổng toàn hệ thống</caption><thead><tr>{['Người gửi / định danh', 'File đã xác minh', 'Dung lượng', 'Ảnh', 'Video', 'Khác', 'Đang xử lý', 'Lỗi', 'Hoạt động cuối'].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead><tbody>{Array.from(new Map(uploaders.data.uploaders.map((row) => [row.uploaderKey, row])).values()).map((row) => <tr key={row.uploaderKey}><th scope="row">{row.displayName}<code>{row.uploaderKey}</code><small>{row.identityKind === 'legacy_name' ? 'Dữ liệu cũ — nhóm theo tên, có thể gồm nhiều người' : row.identityKind === 'session' ? 'Phiên người gửi' : 'Thành viên cũ'}{row.nameVariantCount > 1 ? ` · ${row.nameVariantCount} tên đã dùng` : ''}</small></th><td>{count(row.completedFiles)}</td><td>{gb(row.completedBytes)}</td><td>{count(row.byKind.image)}</td><td>{count(row.byKind.video)}</td><td>{count(row.byKind.other)}</td><td>{count(row.activeFiles)}</td><td>{count(row.failedFiles)}</td><td>{dateText(row.lastActivityAt)}</td></tr>)}</tbody></table></div>{uploaders.data.uploaders.length === 0 && <p className="empty-state">Chưa có người upload trong phạm vi này.</p>}<Pages name="người upload" cursors={uploaderCursors} next={uploaders.data.nextCursor} onChange={setUploaderCursors} /></>}
      </section>
      <section className="admin-panel" aria-labelledby="monitor-heading"><div className="admin-panel-heading"><h3 id="monitor-heading">Giám sát upload</h3><label>Danh sách upload<select value={mode} onChange={(event) => { setMode(event.target.value as 'active' | 'terminal'); setUploadCursors([undefined]); }}><option value="active">Đang xử lý</option><option value="terminal">Lịch sử kết thúc</option></select></label></div><p className="muted">Cập nhật mỗi 2 giây khi tab hiển thị. Không lọc ngày. Đang xử lý không đồng nghĩa đang truyền dữ liệu.</p><SnapshotNotice snapshot={uploads} label="giám sát" />
        {uploads.data && <><p className="admin-timestamp">Cập nhật: {dateText(uploads.data.generatedAt)}</p><div className="admin-table-scroll" role="region" aria-label="Bảng giám sát upload" tabIndex={0}><table><caption>{mode === 'active' ? 'Upload đang xử lý' : 'Upload đã kết thúc'} — tối đa 50 dòng mỗi trang</caption><thead><tr>{['File / dung lượng', 'Người gửi / link', 'Máy chủ', 'Tín hiệu trình duyệt'].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead><tbody>{Array.from(new Map(uploads.data.uploads.map((row) => [row.id, row])).values()).map((row) => <tr key={row.id}><th scope="row">{row.name}<small>{formatBytes(row.sizeBytes)}</small></th><td>{row.uploaderName}<code>{row.uploaderKey}</code><small>{shares.find((share) => share.id === row.shareId)?.title ?? row.shareId ?? 'Dữ liệu cũ'}</small></td><td>{serverLabels[row.state]}</td><td><ObservedProgress upload={row} stale={uploads.error} /></td></tr>)}</tbody></table></div>{uploads.data.uploads.length === 0 && <p className="empty-state">{mode === 'active' ? 'Không có upload đang xử lý.' : 'Chưa có lịch sử kết thúc.'}</p>}<Pages name="upload" cursors={uploadCursors} next={uploads.data.nextCursor} onChange={setUploadCursors} /></>}
      </section>
      <section className="admin-panel" aria-labelledby="drive-heading"><h3 id="drive-heading">Trạng thái bộ nhớ Drive</h3><SnapshotNotice snapshot={drive} label="Drive" />{status && <><p className="admin-drive-state">{status.stale || drive.error || status.state !== 'connected' ? '◷' : '✓'} {driveLabels[status.state]}{status.stale || drive.error ? ' · Dữ liệu cũ / chưa được kiểm tra gần đây' : ''}</p><dl className="admin-drive-details"><div><dt>Phạm vi kiểm tra</dt><dd>{status.scope === 'default' ? 'Thư mục mặc định (không phải mọi link)' : shares.find((share) => share.id === status.shareId)?.title ?? status.shareId}</dd></div><div><dt>Kiểm tra lần cuối</dt><dd>{dateText(status.checkedAt)}</dd></div><div><dt>Thành công lần cuối</dt><dd>{dateText(status.lastSuccessAt)}</dd></div></dl></>}<p className="muted">Dung lượng đã dùng / còn lại: chưa biết. Không có dữ liệu quota, không có nghĩa là không giới hạn. Kiểm tra quyền thư mục không bảo đảm upload tiếp theo thành công.</p></section>
    </>}
  </div>;
}

export default AdminDashboard;

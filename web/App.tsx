import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { ArrowDownToLine, ArrowUpRight, Check, Copy, FileImage, Folder, LockKeyhole, Pause, Play, Plus, RotateCcw, X } from 'lucide-react';
import { ALLOWED_MIME_TYPES, MAX_FILE_BYTES } from '../shared/contracts';
import type { AdminShareDto, ShareDto } from '../shared/contracts';
import { ApiClient, ApiError } from './api';
import { UploadMachine } from './upload-machine';
import type { UploadItem, UploadMachineOptions, UploadState } from './upload-machine';
import { PreviewStore, formatBytes } from './previews';
import type { LocalPreview } from './previews';
import './styles.css';

type Theme = 'system' | 'light' | 'dark';
type MachineFactory = (options: UploadMachineOptions) => UploadMachine;
const defaultMachineFactory: MachineFactory = (options) => new UploadMachine(options);
const states: Record<UploadState, string> = {
  queued: 'Đang chờ', preparing: 'Đang chuẩn bị', uploading: 'Đang tải lên', paused: 'Đã tạm dừng',
  retrying: 'Đang kết nối lại', verifying: 'Đang xác minh', succeeded: 'Đã lưu vào Drive', cancelled: 'Đã hủy', failed: 'Chưa tải lên được',
};
function safeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return 'Không thể xác thực. Kiểm tra mật khẩu hoặc mã PIN rồi thử lại.';
    if (['SHARE_EXPIRED', 'SHARE_INACTIVE', 'NOT_FOUND'].includes(error.code)) return 'Link này không còn khả dụng. Hãy liên hệ người gửi link.';
    if (['CAPACITY_EXCEEDED', 'DRIVE_QUOTA_EXCEEDED'].includes(error.code)) return 'Đã chạm hạn mức lưu trữ. Hãy liên hệ quản trị viên.';
    if (error.code === 'RATE_LIMITED') return 'Có quá nhiều yêu cầu. Vui lòng chờ một lát rồi thử lại.';
  }
  return 'Chưa thể hoàn tất yêu cầu. Kiểm tra kết nối và thử lại.';
}
function initialTheme(): Theme {
  try { const value = localStorage.getItem('team-drive-theme'); return value === 'dark' || value === 'light' ? value : 'system'; }
  catch { return 'system'; }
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
function Notice({ children }: { children: string }) {
  return children ? <p className="notice" role="alert">{children}</p> : null;
}

export interface AppProps { api?: ApiClient; path?: string; createMachine?: MachineFactory }
export function App({ api: suppliedApi, path = window.location.pathname, createMachine = defaultMachineFactory }: AppProps) {
  const [api] = useState(() => suppliedApi ?? new ApiClient());
  const [theme, setTheme] = useState<Theme>(initialTheme);
  let slug = '';
  try { slug = decodeURIComponent(path.match(/^\/s\/([^/]+)\/?$/u)?.[1] ?? ''); } catch { /* Invalid route. */ }
  function changeTheme(value: Theme) {
    setTheme(value);
    try { localStorage.setItem('team-drive-theme', value); } catch { /* Private browsing may deny storage. */ }
  }
  return <div className="app" data-theme={theme}>
    <a className="skip-link" href="#main">Đi đến nội dung</a>
    <header className="site-header">
      <a className="wordmark" href="/" aria-label="Gather — trang chủ"><span className="brand-mark" aria-hidden="true">g.</span>gather<span className="wordmark-note">TEAM DRIVE</span></a>
      <label className="theme-control">Giao diện<select aria-label="Giao diện" value={theme} onChange={(event) => changeTheme(event.target.value as Theme)}>
        <option value="system">Tự động</option><option value="light">Sáng</option><option value="dark">Tối</option>
      </select></label>
    </header>
    <main id="main" tabIndex={-1}>
      {path.replace(/\/$/u, '') === '/admin' ? <AdminView api={api} /> : slug ? <MemberView key={slug} api={api} slug={slug} createMachine={createMachine} /> :
        <section className="welcome"><p className="eyebrow">A LITTLE SPACE FOR BIG IDEAS</p><h1>Mọi khoảnh khắc.<br /><em>Một nơi lưu giữ.</em></h1><p>Mở link chia sẻ của nhóm để gửi ảnh và video, không cần tài khoản Google.</p><a className="button primary" href="/admin">Quản trị không gian <ArrowUpRight aria-hidden="true" /></a></section>}
    </main>
    <footer className="site-footer"><span>Gather / Team Drive</span><span>Ảnh & video, nguyên bản.</span></footer>
  </div>;
}

function MemberView({ api, slug, createMachine }: { api: ApiClient; slug: string; createMachine: MachineFactory }) {
  const [share, setShare] = useState<ShareDto>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [sender, setSender] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api.getShare(slug, controller.signal).then((result) => { if (!controller.signal.aborted) setShare(result); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(safeError(reason)); });
    return () => controller.abort();
  }, [api, slug, attempt]);
  async function enter(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true); setError('');
    try { await api.unlockShare(slug, pin); setSender(name.trim()); setPin(''); }
    catch (reason) { setError(safeError(reason)); }
    finally { setBusy(false); }
  }
  const unavailable = share && (!share.active || (share.expiresAt !== null && Date.parse(share.expiresAt) <= Date.now()));
  return <section className="member-layout">
    <aside className="editorial">
      <p className="eyebrow">KHÔNG GIAN CHIA SẺ</p>
      <h1>Gửi những điều<br /><em>đáng lưu giữ.</em></h1>
      <p>Ảnh từ buổi chụp. Video của cả hành trình. Đưa tất cả về cùng một nơi, với chất lượng nguyên bản.</p>
      <div className="destination"><Folder aria-hidden="true" /><div><span>ĐANG GỬI ĐẾN</span><strong>{share?.title ?? 'Không gian của nhóm'}</strong></div></div>
      <p className="editorial-note">Không cần đăng nhập Google.<br />Chỉ bạn và những file muốn chia sẻ.</p>
    </aside>
    <div className="upload-panel">
      {!share && !error && <p role="status">Đang mở không gian chia sẻ…</p>}
      {unavailable ? <Notice>Link này đã đóng hoặc hết hạn. Hãy liên hệ người gửi link.</Notice> : share && !sender ? <>
        <p className="eyebrow">01 / LÀM QUEN MỘT CHÚT</p><h2>Bạn là ai?</h2><p className="muted">Để nhóm biết những khoảnh khắc này đến từ bạn.</p>
        <form onSubmit={enter} className="stack">
          <label>Tên người gửi<input required maxLength={100} autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Tên của bạn" /></label>
          {share.requiresPasscode && <label>Mã PIN<input type="password" required minLength={4} maxLength={256} autoComplete="off" aria-label="Mã PIN" value={pin} onChange={(event) => setPin(event.target.value)} aria-describedby="pin-help" /><small id="pin-help">Mã được cung cấp cùng link chia sẻ.</small></label>}
          <button className="primary" disabled={busy || !name.trim()}>{busy ? 'Đang mở…' : 'Tiếp tục'}<ArrowUpRight aria-hidden="true" /></button>
        </form>
      </> : share && sender ? <UploadWorkspace api={api} slug={slug} sender={sender} share={share} createMachine={createMachine} /> : null}
      <Notice>{error}</Notice>
      {!share && error && <button onClick={() => setAttempt((value) => value + 1)}>Thử tải lại</button>}
    </div>
  </section>;
}

function UploadWorkspace({ api, slug, sender, share, createMachine }: { api: ApiClient; slug: string; sender: string; share: ShareDto; createMachine: MachineFactory }) {
  const [machine, setMachine] = useState<UploadMachine>();
  useEffect(() => {
    const queue = createMachine({ api: api.forShare(slug, sender), maxFileBytes: share.maxFileBytes });
    setMachine(queue);
    return () => queue.dispose();
  }, [api, slug, sender, share.maxFileBytes, createMachine]);
  return <><div className="section-heading"><div><p className="eyebrow">02 / GỬI FILE</p><h2>Xin chào, {sender}.</h2></div><ArrowDownToLine className="section-icon" aria-hidden="true" /></div>
    {machine && <UploadQueue machine={machine} maxFileBytes={share.maxFileBytes} />}</>;
}
function UploadQueue({ machine, maxFileBytes }: { machine: UploadMachine; maxFileBytes: number }) {
  const items = useSyncExternalStore(machine.subscribe, machine.getSnapshot, machine.getSnapshot);
  const [previews] = useState(() => new PreviewStore());
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [dragging, setDragging] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const summary = `${items.filter((item) => item.state === 'succeeded').length} file đã lưu; ${items.filter((item) => item.state === 'paused').length} tạm dừng; ${items.filter((item) => item.state === 'failed').length} cần thử lại.`;
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnouncement(summary), 700);
    return () => window.clearTimeout(timer);
  }, [summary]);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const input = useRef<HTMLInputElement>(null);
  const active = items.some((item) => !['succeeded', 'cancelled', 'failed'].includes(item.state));
  useEffect(() => () => previews.dispose(), [previews]);
  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);
  function select(files: File[]) {
    setError(''); setMessage('');
    if (!files.length) return;
    const seen = new Set<string>();
    let duplicate = false;
    for (const file of files) {
      const signature = `${file.name}\u0000${file.size}\u0000${file.lastModified}`;
      if (seen.has(signature)) duplicate = true;
      seen.add(signature);
    }
    try {
      machine.enqueue(files);
      if (duplicate) setMessage('Có file trùng trong lần chọn này. Mỗi bản được xếp riêng; bạn có thể hủy bản không cần.');
    } catch { setError(`Chọn tối đa 50 ảnh/video hợp lệ, không rỗng và không quá ${formatBytes(maxFileBytes)} mỗi file.`); }
  }
  return <>
    <div className={`dropzone${dragging ? ' is-dragging' : ''}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
      onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
      onDrop={(event) => { event.preventDefault(); setDragging(false); select(Array.from(event.dataTransfer.files)); }}>
      <span className="upload-symbol" aria-hidden="true"><Plus /></span><h3>Thả file vào đây</h3><p>Ảnh đẹp, video dài — cứ gửi nguyên bản.</p>
      <button className="primary" onClick={() => input.current?.click()}>Chọn ảnh & video<ArrowUpRight aria-hidden="true" /></button>
      <input ref={input} className="visually-hidden" tabIndex={-1} type="file" multiple accept={ALLOWED_MIME_TYPES.join(',')} aria-label="Chọn ảnh và video" onChange={(event) => { select(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <small>Tối đa 50 file / lần · {formatBytes(maxFileBytes)} / file</small>
    </div>
    <Notice>{error}</Notice><p className="selection-message" role="status">{message}</p><p className="visually-hidden" role="status">{announcement}</p>
    <section aria-labelledby="queue-title" className="queue"><div className="section-heading"><h3 id="queue-title">File của bạn</h3><span className="muted">{items.length} file</span></div>
      {items.length === 0 ? <p className="empty-state">Chưa có file nào. Chọn file để bắt đầu tải lên.</p> : <ul className="file-list">{items.filter((item) => !hidden.has(item.id)).map((item) => <UploadRow key={item.id} item={item} machine={machine} previews={previews} onRemove={() => setHidden((old) => new Set([...old, item.id]))} />)}</ul>}
    </section>
    <p className="fine-print"><LockKeyhole aria-hidden="true" />Giữ tab này mở đến khi hoàn tất. Tạm dừng / tiếp tục chỉ có hiệu lực trong tab hiện tại.</p>
  </>;
}
function UploadRow({ item, machine, previews, onRemove }: { item: UploadItem; machine: UploadMachine; previews: PreviewStore; onRemove: () => void }) {
  const [preview, setPreview] = useState<LocalPreview | null>(null);
  const [broken, setBroken] = useState(false);
  const terminal = ['succeeded', 'cancelled', 'failed'].includes(item.state);
  useEffect(() => {
    setPreview(previews.acquire(item.id, item.file));
    return () => previews.release(item.id);
  }, [previews, item.id, item.file]);
  function previewFailed() { setBroken(true); previews.release(item.id); }
  const label = item.cancelPending ? 'Đang đối soát yêu cầu hủy' : states[item.state];
  // Only a numeric, clamped CSS variable is dynamic; all visual styling lives in tokens.
  const progressStyle = { '--progress': Math.max(0, Math.min(100, item.percent)) / 100 } as CSSProperties;
  return <li className="file-row">
    <div className="thumbnail">{preview && !broken ? preview.kind === 'image' ? <img src={preview.url} alt={`Xem trước ${item.name}`} loading="lazy" onError={previewFailed} /> : <video src={preview.url} aria-label={`Xem trước ${item.name}`} preload="metadata" muted playsInline onError={previewFailed} /> : <FileImage aria-label="Không có bản xem trước" />}</div>
    <div className="file-detail"><strong className="file-name">{item.name}</strong><div className="file-meta"><span>{formatBytes(item.file.size)}</span><span>{label} · {item.percent}%</span></div>
      <div className="progress-track" role="progressbar" aria-label={`Tiến trình ${item.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={item.percent} aria-valuetext={`${label}, ${item.percent}%`}><span style={progressStyle} /></div>
      {item.state === 'failed' && <p className="file-warning">File chưa được xác nhận lưu. Thử lại hoặc liên hệ quản trị viên nếu lỗi tiếp diễn.</p>}
      {item.state === 'cancelled' && <p className="file-warning">{item.cancelPending ? 'Chưa xác nhận hủy trên máy chủ. Bạn có thể kiểm tra lại.' : item.upstreamRevoked === false ? 'Đã dừng trong tab này. Phiên Google đã cấp có thể vẫn còn hiệu lực.' : 'Đã dừng tải file.'}</p>}
    </div>
    <div className="file-actions">
      {item.state === 'paused' ? <button className="icon-button" aria-label={`Tiếp tục ${item.name}`} onClick={() => machine.resume(item.id)}><Play aria-hidden="true" /></button> : !terminal && <button className="icon-button" aria-label={`Tạm dừng ${item.name}`} onClick={() => machine.pause(item.id)}><Pause aria-hidden="true" /></button>}
      {item.state === 'failed' && !item.cancelPending && <button className="icon-button" aria-label={`Thử lại ${item.name}`} onClick={() => machine.retry(item.id)}><RotateCcw aria-hidden="true" /></button>}
      {item.state !== 'succeeded' && (item.state !== 'cancelled' || item.cancelPending) && <button className="icon-button" aria-label={`${item.cancelPending ? 'Kiểm tra hủy' : 'Hủy'} ${item.name}`} onClick={() => { void machine.cancel(item.id); }}><X aria-hidden="true" /></button>}
      {item.state === 'succeeded' && <Check className="success-icon" aria-label="Hoàn tất" />}
      {terminal && !item.cancelPending && <button className="icon-button" aria-label={`Bỏ khỏi danh sách ${item.name}`} onClick={onRemove}><X aria-hidden="true" /></button>}
    </div>
  </li>;
}

function AdminView({ api }: { api: ApiClient }) {
  const [authenticated, setAuthenticated] = useState(false);
  const [checking, setChecking] = useState(true);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void api.authSession(controller.signal).then(() => { if (!controller.signal.aborted) setAuthenticated(true); })
      .catch((reason: unknown) => { if (!controller.signal.aborted && !(reason instanceof ApiError && reason.status === 401)) setError(safeError(reason)); })
      .finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [api]);
  async function login(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError('');
    try { await api.login({ password }); setPassword(''); setAuthenticated(true); }
    catch (reason) { setError(safeError(reason)); }
    finally { setBusy(false); }
  }
  async function logout() {
    setBusy(true); setError('');
    try { await api.logout(); setAuthenticated(false); }
    catch (reason) { setAuthenticated(false); setError(safeError(reason)); }
    finally { setBusy(false); }
  }
  return <section className="admin-layout">
    <div className="admin-heading"><div><p className="eyebrow">GATHER / QUẢN TRỊ</p><h1>Không gian của nhóm.</h1></div>{authenticated && <button disabled={busy} onClick={() => { void logout(); }}>Đăng xuất</button>}</div>
    <Notice>{error}</Notice>
    {checking ? <p role="status">Đang kiểm tra phiên đăng nhập…</p> : authenticated ? <ShareDashboard api={api} /> : <div className="login-panel"><LockKeyhole className="section-icon" aria-hidden="true" /><h2>Chào mừng trở lại.</h2><p className="muted">Đăng nhập để tạo và quản lý link nhận file.</p><form className="stack" onSubmit={login}><label>Mật khẩu Admin<input type="password" required autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label><button className="primary" disabled={busy}>{busy ? 'Đang đăng nhập…' : 'Đăng nhập Admin'}<ArrowUpRight aria-hidden="true" /></button></form></div>}
  </section>;
}
function ShareDashboard({ api }: { api: ApiClient }) {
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
  return <div className="dashboard-grid"><section className="shares-section" aria-labelledby="shares-heading"><div className="section-heading"><h2 id="shares-heading">Link chia sẻ</h2><span className="muted">{shares.length} không gian</span></div>
    {loading ? <p role="status">Đang tải các link…</p> : loadFailed ? <p className="empty-state">Chưa tải được danh sách. Chọn “Làm mới danh sách” để thử lại.</p> : shares.length === 0 ? <div className="dashboard-empty"><Folder aria-hidden="true" /><h3>Một link, cả nhóm cùng gửi.</h3><p>Tạo link đầu tiên để bắt đầu nhận ảnh và video vào Drive.</p></div> : <ul className="share-list">{shares.map((share) => <li key={share.id}><div className="share-icon"><Folder aria-hidden="true" /></div><div className="share-detail"><h3>{share.title}</h3><p>{share.active ? share.expiresAt && Date.parse(share.expiresAt) <= Date.now() ? 'Đã hết hạn' : 'Đang mở' : 'Đã đóng'} · {share.requiresPasscode ? 'Có mã PIN' : 'Không có PIN'} · {formatBytes(share.maxFileBytes)} / file</p><code>/s/{share.slug}</code></div><button aria-label={`Sao chép link ${share.title}`} onClick={() => { void copy(share); }}><Copy aria-hidden="true" /><span>Copy link</span></button></li>)}</ul>}
    <p role="status" className="feedback">{feedback}</p>{copyFallback && <label>Sao chép thủ công<input readOnly value={copyFallback} onFocus={(event) => event.currentTarget.select()} /></label>}
    <button className="text-button" disabled={loading} onClick={() => setAttempt((old) => old + 1)}><RotateCcw aria-hidden="true" />Làm mới danh sách</button>
  </section><aside className="create-panel"><p className="eyebrow">THÊM MỘT KHÔNG GIAN</p><h2>Tạo link mới</h2><p className="muted">Chọn nơi lưu. Gửi link. Để cả nhóm góp những khoảnh khắc.</p><form className="stack" onSubmit={create}>
    <label>Tên link<input required maxLength={200} placeholder="Ví dụ: Hậu trường buổi chụp" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
    <label>Google Drive Folder ID / URL<input required aria-label="Google Drive Folder ID / URL" value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="drive.google.com/drive/folders/…" aria-describedby="folder-help" /><small id="folder-help">Thư mục phải thuộc tài khoản Drive đã kết nối.</small></label>
    <label>Mã PIN <span className="muted">(tùy chọn)</span><input type="password" minLength={4} maxLength={256} autoComplete="new-password" value={pin} onChange={(event) => setPin(event.target.value)} placeholder="Ít nhất 4 ký tự" /></label>
    <label>Hạn mức mỗi file (GB)<input type="number" aria-label="Hạn mức mỗi file (GB)" required min="0.01" max="10" step="0.01" value={limit} onChange={(event) => setLimit(event.target.value)} aria-describedby="limit-help" /><small id="limit-help">1 GB = 1 GiB (1.024³ byte). Không phải tổng dung lượng link.</small></label>
    <Notice>{error}</Notice><button className="primary" disabled={busy || loading}>{busy ? 'Đang tạo link…' : 'Tạo link chia sẻ'}<Plus aria-hidden="true" /></button>
  </form></aside></div>;
}
export default App;

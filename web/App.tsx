import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, ArrowUpRight, LockKeyhole } from 'lucide-react';
import type { GoogleCallbackErrorCode, ShareDto } from '../shared/contracts';
import { ApiClient, ApiError } from './api';
import { AdminDashboard, safeError } from './AdminDashboard';
import { UploadWorkspace, defaultMachineFactory } from './UploadWorkspace';
import type { MachineFactory } from './UploadWorkspace';
import './styles.css';

// Preserve the existing public helper import while share management owns its implementation.
export { parseDriveFolder } from './AdminDashboard';

type Theme = 'system' | 'light' | 'dark';
function initialTheme(): Theme {
  try { const value = localStorage.getItem('team-drive-theme'); return value === 'dark' || value === 'light' ? value : 'system'; }
  catch { return 'system'; }
}
function Notice({ children }: { children: string }) {
  return children ? <p className="notice" role="alert">{children}</p> : null;
}

export interface AppProps { api?: ApiClient; path?: string; createMachine?: MachineFactory }
export function App({ api: suppliedApi, path = window.location.pathname, createMachine = defaultMachineFactory }: AppProps) {
  const [api] = useState(() => suppliedApi ?? new ApiClient());
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [route, setRoute] = useState(path);
  useEffect(() => { setRoute(path); }, [path]);
  useEffect(() => {
    const pop = () => setRoute(window.location.pathname);
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, []);
  const isAdmin = /^\/admin(?:\/activity)?\/?$/u.test(route);
  const activity = route.replace(/\/$/u, '') === '/admin/activity';
  const [headerActions, setHeaderActions] = useState<HTMLDivElement | null>(null);
  const [headerDestination, setHeaderDestination] = useState<HTMLDivElement | null>(null);
  let slug = '';
  try { slug = decodeURIComponent(route.match(/^\/s\/([^/]+)\/?$/u)?.[1] ?? ''); } catch { /* Invalid route. */ }
  function changeTheme(value: Theme) {
    setTheme(value);
    try { localStorage.setItem('team-drive-theme', value); } catch { /* Private browsing may deny storage. */ }
  }
  return <div className="app" data-theme={theme}>
    <a className="skip-link" href="#main">Đi đến nội dung</a>
    <header className="site-header">
      <div className="header-brand"><a className="wordmark logo" href="/" aria-label="Gather — trang chủ">gather<i className="brand-mark" aria-hidden="true" /><span className="wordmark-note">{isAdmin ? 'QUẢN TRỊ' : 'TEAM DRIVE'}</span></a>
        {isAdmin && <nav className="tabs" aria-label="Quản trị">{[['/admin', 'Link chia sẻ'], ['/admin/activity', 'Hoạt động']].map(([href, label]) => <a key={href} href={href} aria-current={(href === '/admin/activity') === activity ? 'page' : undefined} onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); window.history.pushState(null, '', href); setRoute(href);
        }}>{label}</a>)}</nav>}
      </div>
      <div className="header-actions"><div ref={setHeaderDestination} />
        <div className="seg theme-control" role="group" aria-label="Giao diện">{(['system', 'light', 'dark'] as const).map((value, index) => <button key={value} type="button" aria-pressed={theme === value} onClick={() => changeTheme(value)}>{['Tự động', 'Sáng', 'Tối'][index]}</button>)}</div>
        <div ref={setHeaderActions} />
      </div>
    </header>
    <main id="main" tabIndex={-1}>
      {isAdmin ? <AdminView api={api} activity={activity} headerActions={headerActions} /> : slug ? <MemberView key={slug} api={api} slug={slug} createMachine={createMachine} headerDestination={headerDestination} /> :
        <section className="welcome"><p className="eyebrow">A LITTLE SPACE FOR BIG IDEAS</p><h1>Mọi khoảnh khắc.<br /><em>Một nơi lưu giữ.</em></h1><p>Mở link chia sẻ của nhóm để gửi ảnh và video, không cần tài khoản Google.</p><a className="button primary" href="/admin">Quản trị không gian <ArrowUpRight aria-hidden="true" /></a></section>}
    </main>
    <footer className="site-footer"><span>Ảnh & video, nguyên bản.</span><span>Gather / Team Drive</span></footer>
  </div>;
}

function MemberView({ api, slug, createMachine, headerDestination }: { api: ApiClient; slug: string; createMachine: MachineFactory; headerDestination: HTMLDivElement | null }) {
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
    {sender && share && headerDestination && createPortal(<span className="chip destination-chip">{share.title}</span>, headerDestination)}
    {!sender && <aside className="editorial">
      <p className="eyebrow">KHÔNG GIAN CHIA SẺ</p>
      <h1>Gửi những điều <em>đáng lưu giữ.</em></h1>
      <p>Ảnh từ buổi chụp. Video của cả hành trình. Đưa tất cả về cùng một nơi, với chất lượng nguyên bản.</p>
      <div className="destination-row"><div className="destination"><span>ĐANG GỬI ĐẾN</span><strong>{share?.title ?? 'Không gian của nhóm'}</strong></div>
        <p className="editorial-note">Không cần đăng nhập Google.<br />Chỉ bạn và những file muốn chia sẻ.</p></div>
      <div className="editorial-tiles" aria-hidden="true">{[1, 2, 3, 4].map((tile) => <div className={`tile tile-${tile}`} key={tile} />)}</div>
    </aside>}
    <div className="upload-panel">
      {!share && !error && <p role="status">Đang mở không gian chia sẻ…</p>}
      {unavailable ? <Notice>Link này đã đóng hoặc hết hạn. Hãy liên hệ người gửi link.</Notice> : share && !sender ? <>
        <p className="eyebrow">01 / LÀM QUEN MỘT CHÚT</p><h2>Bạn là ai?</h2><p className="muted">Để nhóm biết những khoảnh khắc này đến từ bạn.</p>
        <form onSubmit={enter} className="stack">
          <label>Tên người gửi<input required maxLength={100} autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Tên của bạn" /></label>
          {share.requiresPasscode && <label>Mã PIN<input type="password" required minLength={4} maxLength={256} autoComplete="off" aria-label="Mã PIN" value={pin} onChange={(event) => setPin(event.target.value)} aria-describedby="pin-help" /><small id="pin-help">Mã được cung cấp cùng link chia sẻ.</small></label>}
          <button className="primary" disabled={busy || !name.trim()}>{busy ? 'Đang mở…' : 'Tiếp tục'}<ArrowRight aria-hidden="true" /></button>
        </form>
      </> : share && sender ? <UploadWorkspace api={api} slug={slug} sender={sender} share={share} createMachine={createMachine} /> : null}
      <Notice>{error}</Notice>
      {!share && error && <button onClick={() => setAttempt((value) => value + 1)}>Thử tải lại</button>}
    </div>
  </section>;
}

const callbackMessages: Record<GoogleCallbackErrorCode, string> = {
  OAUTH_CLIENT_NOT_CONFIGURED: 'Chưa cấu hình ứng dụng Google. Đăng nhập để hoàn tất thiết lập.',
  OAUTH_CALLBACK_INVALID: 'Không thể xác nhận kết quả kết nối Google. Hãy bắt đầu kết nối lại.',
  OAUTH_STATE_INVALID: 'Phiên kết nối Google đã hết hạn hoặc không hợp lệ. Hãy kết nối lại.',
  OAUTH_DENIED: 'Bạn đã hủy cấp quyền Google. Có thể kết nối lại khi sẵn sàng.',
  OAUTH_TOKEN_INVALID: 'Google chưa cấp thông tin truy cập hợp lệ. Hãy kết nối lại.',
  SCOPE_NOT_GRANTED: 'Chưa được cấp đủ quyền Drive. Kết nối lại và đánh dấu ô quyền Google Drive.',
  ACCOUNT_LIMIT_REACHED: 'Đã đạt giới hạn 10 tài khoản Google.',
  DRIVE_AUTH_UNAVAILABLE: 'Không thể xác thực với Google Drive. Hãy kết nối lại tài khoản.',
  DRIVE_UNAVAILABLE: 'Chưa thể kết nối Google Drive. Hãy thử kết nối lại sau.',
};
function googleCallbackMessage() {
  const query = new URLSearchParams(window.location.search);
  if (query.getAll('google').length !== 1) return '';
  if (query.get('google') === 'connected') return 'Đã kết nối tài khoản Google. Đăng nhập nếu cần để xem tài khoản.';
  if (query.get('google') !== 'error') return '';
  const code = query.getAll('code').length === 1 ? query.get('code') : null;
  return code && Object.hasOwn(callbackMessages, code) ? callbackMessages[code as GoogleCallbackErrorCode] : 'Không thể hoàn tất kết nối Google. Hãy bắt đầu kết nối lại.';
}

function AdminView({ api, activity, headerActions }: { api: ApiClient; activity: boolean; headerActions: HTMLDivElement | null }) {
  // Capture once before URL cleanup; keep the safe result across the login boundary.
  const [googleBanner, setGoogleBanner] = useState(googleCallbackMessage);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!['google', 'code', 'state', 'error', 'error_description'].some((name) => url.searchParams.has(name))) return;
    for (const name of ['google', 'code', 'state', 'error', 'error_description']) url.searchParams.delete(name);
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);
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
    {authenticated && headerActions && createPortal(<button disabled={busy} onClick={() => { void logout(); }}>Đăng xuất</button>, headerActions)}
    {(!activity || !authenticated) && <div className="admin-heading"><div><p className="eyebrow">GATHER / QUẢN TRỊ</p><h1>Không gian của nhóm.</h1></div></div>}
    {googleBanner && <div className="notice"><p role="status">{googleBanner}</p><button onClick={() => setGoogleBanner('')}>Đóng thông báo Google</button></div>}
    <Notice>{error}</Notice>
    {checking ? <p role="status">Đang kiểm tra phiên đăng nhập…</p> : authenticated ? <AdminDashboard api={api} activity={activity} /> : <div className="login-panel"><LockKeyhole className="section-icon" aria-hidden="true" /><h2>Chào mừng trở lại.</h2><p className="muted">Đăng nhập để tạo và quản lý link nhận file.</p><form className="stack" onSubmit={login}><label>Mật khẩu Admin<input type="password" required autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label><button className="primary" disabled={busy}>{busy ? 'Đang đăng nhập…' : 'Đăng nhập Admin'}<ArrowUpRight aria-hidden="true" /></button></form></div>}
  </section>;
}
export default App;

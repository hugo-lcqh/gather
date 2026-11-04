import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowUpRight, Folder, LockKeyhole } from 'lucide-react';
import type { ShareDto } from '../shared/contracts';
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
    {checking ? <p role="status">Đang kiểm tra phiên đăng nhập…</p> : authenticated ? <AdminDashboard api={api} /> : <div className="login-panel"><LockKeyhole className="section-icon" aria-hidden="true" /><h2>Chào mừng trở lại.</h2><p className="muted">Đăng nhập để tạo và quản lý link nhận file.</p><form className="stack" onSubmit={login}><label>Mật khẩu Admin<input type="password" required autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label><button className="primary" disabled={busy}>{busy ? 'Đang đăng nhập…' : 'Đăng nhập Admin'}<ArrowUpRight aria-hidden="true" /></button></form></div>}
  </section>;
}
export default App;

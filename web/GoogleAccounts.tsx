import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { GoogleAccountDto, GoogleClientResponse, PutGoogleClientRequest } from '../shared/contracts';
import { MAX_GOOGLE_CLIENT_JSON_BYTES } from '../shared/contracts';
import { ApiClient, ApiError } from './api';
import { formatBytes } from './previews';
import './admin-v2.css';

export interface GoogleAccountsProps {
  api: ApiClient;
  /** Publishes fresh server data for the dashboard's account picker. */
  onAccountsChange?: (accounts: GoogleAccountDto[]) => void;
  /** Lets the dashboard refresh shares/default selections after account changes. */
  onRefresh?: () => void;
}

const statuses: Record<GoogleAccountDto['status'], string> = {
  active: 'Hoạt động', provisioning: 'Đang tạo thư mục', needs_reauth: 'Cần cấp quyền lại', disabled: 'Đã tắt',
};

const healthErrors = {
  DRIVE_AUTH_UNAVAILABLE: 'Không thể xác thực với Drive. Hãy kết nối lại tài khoản.',
  DRIVE_QUOTA_EXCEEDED: 'Đã hết dung lượng khả dụng trên Drive.',
  DRIVE_UNAVAILABLE: 'Drive tạm thời không khả dụng. Hãy kiểm tra lại sau.',
};

function accountLabel(account: GoogleAccountDto): string {
  return account.email || (account.id === 'env' ? 'Tài khoản từ biến môi trường' : 'Tài khoản Google');
}

function AccountHealth({ account }: { account: GoogleAccountDto }) {
  if (account.health?.state !== 'error') return null;
  const description = account.health.errorCode ? healthErrors[account.health.errorCode] : healthErrors.DRIVE_UNAVAILABLE;
  return <p className="google-warning" role="status" aria-label={`Lỗi Drive của ${accountLabel(account)}: ${description}`}>
    <span className="chip warn">Lỗi</span> {description}
  </p>;
}

function accountError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'ACCOUNT_IN_USE') return 'Tài khoản còn link hoặc lượt tải lên chưa hoàn tất. Hãy tắt tài khoản hoặc chuyển các link trước khi xóa.';
    if (error.code === 'OAUTH_CLIENT_FROM_ENV') return 'Đang dùng cấu hình ứng dụng OAuth từ biến môi trường; không thể sửa tại đây. Hãy làm mới cấu hình.';
    if (error.code === 'OAUTH_CLIENT_NOT_WEB') return 'Cần JSON của ứng dụng Web, không phải ứng dụng dành cho máy tính.';
    if (error.code === 'ACCOUNT_LIMIT_REACHED') return 'Đã đạt giới hạn 10 tài khoản Google.';
    if (error.code === 'RATE_LIMITED') return 'Có quá nhiều yêu cầu. Vui lòng chờ một lát rồi thử lại.';
    if (error.status === 401) return 'Không thể xác thực. Kiểm tra mật khẩu quản trị rồi thử lại.';
    if (error.code === 'DRIVE_AUTH_UNAVAILABLE') return 'Không thể truy cập Drive. Hãy kết nối lại tài khoản để cấp quyền.';
  }
  return 'Chưa thể hoàn tất yêu cầu. Kiểm tra kết nối và thử lại.';
}

/** Missing quota is unknown; a missing limit alone means no published limit. */
function AccountQuota({ account }: { account: GoogleAccountDto }) {
  const { quota } = account;
  const usage = quota?.usage === null || !quota ? null : Number(quota.usage);
  const limit = quota?.limit === null || !quota ? null : Number(quota.limit);
  if (!quota) return <p className="muted">Dung lượng: chưa biết. Chọn Kiểm tra để cập nhật.</p>;
  if (limit === null) return <p className="muted">Không giới hạn dung lượng{usage === null ? '; đã dùng: chưa biết' : `; đã dùng ${formatBytes(usage)}`}.</p>;
  if (usage === null) return <p className="muted">Đã dùng: chưa biết / Hạn mức {formatBytes(limit)}.</p>;
  const remaining = Math.max(0, limit - usage);
  const percent = limit === 0 ? 100 : Math.min(100, Math.max(0, usage / limit * 100));
  return <div className="google-quota">
    <p>Đã dùng {formatBytes(usage)} / {formatBytes(limit)} · Còn {formatBytes(remaining)}</p>
    <progress max={100} value={percent} aria-label={`Dung lượng đã dùng của ${accountLabel(account)}`} aria-valuetext={`Đã dùng ${formatBytes(usage)}, còn ${formatBytes(remaining)}`} />
    {remaining === 0 && <p className="google-warning">Đã hết dung lượng khả dụng.</p>}
  </div>;
}

/** Standalone authenticated panel; the parent owns session and callback banners. */
export function GoogleAccounts({ api, onAccountsChange, onRefresh }: GoogleAccountsProps) {
  const id = useId();
  const [client, setClient] = useState<GoogleClientResponse | null>(null);
  const [accounts, setAccounts] = useState<GoogleAccountDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<'paste' | 'json'>('paste');
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [json, setJson] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [warning, setWarning] = useState('');
  const redirectInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const jsonField = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef(false);
  const lifecycle = useRef<AbortController | null>(null);
  const callbacks = useRef({ onAccountsChange, onRefresh });
  useEffect(() => { callbacks.current = { onAccountsChange, onRefresh }; }, [onAccountsChange, onRefresh]);

  const reload = useCallback(async (signal: AbortSignal) => {
    const [nextClient, result] = await Promise.all([api.getGoogleClient(signal), api.listGoogleAccounts(signal)]);
    if (signal.aborted) return;
    setClient(nextClient); setAccounts(result.accounts);
    callbacks.current.onAccountsChange?.(result.accounts);
  }, [api]);

  useEffect(() => {
    const controller = new AbortController(); lifecycle.current = controller;
    setLoading(true); setLoadFailed(false); setError('');
    void reload(controller.signal).catch((reason: unknown) => {
      if (!controller.signal.aborted) { setLoadFailed(true); setError(accountError(reason)); }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    // No credential storage outside this component/request; abort late responses on unmount.
    return () => controller.abort();
  }, [reload]);

  function clearCredentials() { setClientId(''); setSecret(''); setJson(''); setPassword(''); }
  async function refresh() {
    const signal = lifecycle.current?.signal;
    if (inFlight.current || !signal || signal.aborted) return;
    inFlight.current = true; setLoading(true); setLoadFailed(false);
    try { await reload(signal); if (!signal.aborted) setError(''); }
    catch (reason) { if (!signal.aborted) { setLoadFailed(true); setError(accountError(reason)); } }
    finally { inFlight.current = false; if (!signal.aborted) setLoading(false); }
  }
  async function perform(operation: (signal: AbortSignal) => Promise<string>, focusHeading = false) {
    const signal = lifecycle.current?.signal;
    if (inFlight.current || !signal || signal.aborted) return;
    inFlight.current = true; setBusy(true); setError(''); setFeedback('');
    try {
      const message = await operation(signal);
      if (signal.aborted) return;
      setFeedback(message);
      await reload(signal);
      if (!signal.aborted) {
        callbacks.current.onRefresh?.();
        if (focusHeading) heading.current?.focus();
      }
    } catch (reason) { if (!signal.aborted) setError(accountError(reason)); }
    finally { inFlight.current = false; if (!signal.aborted) setBusy(false); }
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    if (client?.configured && accounts.some((account) => account.id !== 'env') && !window.confirm('Thay đổi mã ứng dụng OAuth sẽ khiến mọi tài khoản Google đã lưu phải kết nối lại. Tiếp tục lưu?')) return;
    const payload: PutGoogleClientRequest = mode === 'json'
      ? { json, currentPassword: password }
      : { clientId: clientId.trim(), clientSecret: secret, currentPassword: password };
    // Clear immediately, including failures: never keep credentials for retries.
    clearCredentials(); setWarning('');
    void perform(async (signal) => {
      const result = await api.putGoogleClient(payload, signal);
      if (signal.aborted) return '';
      setClient(result); setEditing(false);
      if (result.warnings.includes('REDIRECT_URI_MISSING')) setWarning('Đã lưu, nhưng JSON chưa có URI chuyển hướng của Gather. Thêm đúng URI bên dưới vào Google Cloud trước khi kết nối.');
      return 'Đã lưu cấu hình ứng dụng OAuth. Có thể kết nối tài khoản Google ngay, không cần khởi động lại.';
    }, true);
  }
  function connect() {
    void perform(async (signal) => { await api.connectGoogleAccount(signal); return 'Đang chuyển đến Google để cấp quyền…'; });
  }
  function remove(account: GoogleAccountDto) {
    if (!window.confirm(`Xóa tài khoản ${accountLabel(account)}? Gather sẽ thu hồi quyền truy cập nếu có thể. File đã tải lên vẫn ở nguyên trên Google Drive.`)) return;
    void perform(async (signal) => {
      const result = await api.deleteGoogleAccount(account.id, signal);
      return result.revoked ? 'Đã xóa tài khoản và thu hồi quyền truy cập. File trên Drive không bị xóa.' : 'Đã xóa tài khoản khỏi Gather, nhưng chưa thu hồi được quyền ở Google. Hãy thu hồi quyền trong tài khoản Google. File trên Drive không bị xóa.';
    }, true);
  }
  const locked = busy || loading || loadFailed;
  const formVisible = client && client.source !== 'env' && (!client.configured || editing);
  const accountLimit = accounts.filter((account) => account.id !== 'env').length >= 10;

  return <section className="admin-panel google-accounts" aria-labelledby={`${id}-heading`} aria-busy={busy || loading}>
    <div className="admin-panel-heading"><div><p className="eyebrow">NƠI LƯU CỦA NHÓM</p><h3 id={`${id}-heading`} ref={heading} tabIndex={-1}>Tài khoản Google</h3></div>
      <button disabled={busy || loading} onClick={() => { void refresh(); }}>Làm mới tài khoản</button></div>
    <p className="muted">Mỗi link lưu file vào một tài khoản Drive. File đã nhận không bị di chuyển khi đổi cấu hình.</p>
    {loading && <p role="status">Đang tải cấu hình Google…</p>}
    <p className={error ? 'notice' : undefined} role="alert">{error}</p>
    <p className="feedback" role="status">{feedback}</p>
    {warning && <p className="google-warning" role="status">{warning}</p>}
    {client?.source === 'env' && <p className="google-warning">Đang dùng ứng dụng OAuth từ biến môi trường. Cấu hình chỉ đọc; muốn thay đổi, hãy cập nhật biến môi trường trên máy chủ.</p>}
    {client && <div className="google-client">
      <div className="admin-panel-heading"><h4>Kết nối Google Drive</h4>{client.configured && client.source === 'db' && !editing && <button ref={editButton} disabled={locked} onClick={() => { setEditing(true); requestAnimationFrame(() => { if (mode === 'json') jsonField.current?.focus(); else firstField.current?.focus(); }); }}>Thay cấu hình ứng dụng</button>}</div>
      {client.configured && <p className="muted">Ứng dụng đã cấu hình{client.clientIdHint ? ` · Mã rút gọn: ${client.clientIdHint}` : ''}. Bí mật ứng dụng không được hiển thị lại.</p>}
      {formVisible && <ol className="google-setup" aria-label="Quy trình thiết lập Google Drive">
        <li><strong>Chọn đúng dự án.</strong> Mở <a href="https://console.cloud.google.com/" target="_blank" rel="noreferrer">Google Cloud Console (mở tab mới)</a>, chọn cùng dự án (project) với ứng dụng Google đang dùng; chỉ tạo mới nếu chưa có. Bật Google Drive API.</li>
        <li><strong>Thiết lập màn hình đồng ý OAuth.</strong> Chọn loại bên ngoài (External), chỉ thêm quyền <code>drive.file</code>, xuất bản (Publish app) sang môi trường chính thức (Production). Chế độ thử nghiệm (Testing) khiến token hết hạn sau 7 ngày và phải thêm từng người dùng thử.</li>
        <li><strong>Tạo ứng dụng Web.</strong> Chọn loại ứng dụng web (Web application), không chọn ứng dụng máy tính. Thêm chính xác URI chuyển hướng bên dưới.</li>
        <li><strong>Lưu cấu hình bên dưới.</strong> Dán mã và bí mật ứng dụng, hoặc nội dung JSON tải từ Google Cloud, rồi nhập lại mật khẩu quản trị.</li>
      </ol>}
      <div className="google-redirect"><label>URI chuyển hướng<input ref={redirectInput} readOnly value={client.redirectUri} onFocus={(event) => event.currentTarget.select()} /></label><button disabled={busy} onClick={() => {
        void navigator.clipboard?.writeText(client.redirectUri).then(() => setFeedback('Đã sao chép URI chuyển hướng.')).catch(() => { redirectInput.current?.focus(); redirectInput.current?.select(); setFeedback('Không thể sao chép tự động. URI đã được chọn để sao chép thủ công.'); });
        if (!navigator.clipboard) { redirectInput.current?.focus(); redirectInput.current?.select(); setFeedback('URI đã được chọn. Hãy sao chép thủ công.'); }
      }}>Sao chép URI</button></div>
      {formVisible && <form className="stack" onSubmit={save}>
        <fieldset className="google-input-mode" disabled={locked}><legend>Cách nhập cấu hình</legend>
          <label><input type="radio" name={`${id}-mode`} checked={mode === 'paste'} onChange={() => { setMode('paste'); clearCredentials(); }} />Dán mã và bí mật</label>
          <label><input type="radio" name={`${id}-mode`} checked={mode === 'json'} onChange={() => { setMode('json'); clearCredentials(); }} />Dán nội dung JSON</label>
        </fieldset>
        {mode === 'paste' ? <><label>Mã ứng dụng (Client ID)<input ref={firstField} required disabled={locked} autoComplete="off" value={clientId} onChange={(event) => setClientId(event.target.value)} /></label>
          <label>Bí mật ứng dụng (Client Secret)<input type="password" required disabled={locked} autoComplete="new-password" value={secret} onChange={(event) => setSecret(event.target.value)} /></label></>
          : <label>Nội dung JSON của ứng dụng Web<textarea ref={jsonField} required disabled={locked} autoComplete="off" spellCheck={false} maxLength={MAX_GOOGLE_CLIENT_JSON_BYTES} rows={6} value={json} onChange={(event) => setJson(event.target.value)} /></label>}
        <label>Mật khẩu quản trị hiện tại<input type="password" required disabled={locked} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        {client.configured && accounts.some((account) => account.id !== 'env') && <p className="google-warning">Nếu đổi mã ứng dụng, mọi tài khoản đã lưu phải kết nối lại. Hãy giữ cùng dự án Google Cloud để không mất quyền với thư mục cũ.</p>}
        <div className="google-actions"><button type="submit" className="primary" disabled={locked}>Lưu cấu hình</button>{editing && <button type="button" disabled={busy} onClick={() => { clearCredentials(); setEditing(false); requestAnimationFrame(() => editButton.current?.focus()); }}>Hủy thay đổi</button>}</div>
      </form>}
    </div>}
    <div className="google-actions"><button className="primary" disabled={locked || !client?.configured || accountLimit} onClick={connect}>Kết nối tài khoản Google</button></div>
    {accountLimit && <p className="muted">Đã đạt giới hạn 10 tài khoản. Xóa tài khoản không dùng trước khi thêm mới; vẫn có thể kết nối lại tài khoản hiện có.</p>}
    {!loading && !loadFailed && accounts.length === 0 && <p className="empty-state">Chưa có tài khoản Google. Hoàn tất cấu hình rồi kết nối tài khoản đầu tiên.</p>}
    <ul className="google-account-list">{accounts.map((account) => <li key={account.id}>
      <div className="admin-panel-heading"><div><h4>{accountLabel(account)}</h4>{account.displayName && <p className="google-email">{account.displayName}</p>}</div><div className="google-badges"><span className={`chip ${account.status === 'active' ? 'ok' : 'warn'}`}>{statuses[account.status]}</span>{account.isDefault && <span className="chip">★ Mặc định</span>}{account.id === 'env' && <span className="chip">Biến môi trường</span>}</div></div>
      <AccountHealth account={account} />
      <p className="muted">{account.shareCount} link đang dùng tài khoản này.</p>
      <AccountQuota account={account} />
      {account.status === 'needs_reauth' && <p className="google-warning">Hãy kết nối lại và chọn đúng {accountLabel(account)} ở Google để khôi phục quyền.</p>}
      {account.status === 'provisioning' && <p className="muted">Thư mục gốc chưa sẵn sàng. Kết nối lại cùng tài khoản để tiếp tục tạo thư mục.</p>}
      {account.id === 'env' && <p className="muted">Thông tin đăng nhập được quản lý trên máy chủ; không thể tắt, xóa hay kết nối lại tại đây.</p>}
      <div className="google-actions">
        <button disabled={locked} aria-label={`Kiểm tra ${accountLabel(account)}`} onClick={() => { void perform(async (signal) => { await api.checkGoogleAccount(account.id, signal); return `Đã kiểm tra tài khoản ${accountLabel(account)}.`; }); }}>Kiểm tra</button>
        <button disabled={locked || account.status !== 'active' || account.isDefault} aria-label={`Đặt mặc định ${accountLabel(account)}`} onClick={() => { void perform(async (signal) => { await api.setDefaultGoogleAccount(account.id, signal); return `Đã đặt ${accountLabel(account)} làm mặc định cho link mới.`; }); }}>Đặt mặc định</button>
        {account.id !== 'env' && <>
          {(account.status === 'active' || account.status === 'disabled') && <button disabled={locked} aria-label={`${account.status === 'disabled' ? 'Bật' : 'Tắt'} ${accountLabel(account)}`} onClick={() => { void perform(async (signal) => { await api.setGoogleAccountDisabled(account.id, account.status !== 'disabled', signal); return account.status === 'disabled' ? 'Đã bật tài khoản.' : 'Đã tắt tài khoản. Không nhận lượt tải lên mới; file đã nhận vẫn giữ nguyên.'; }); }}>{account.status === 'disabled' ? 'Bật' : 'Tắt'}</button>}
          {(account.status === 'needs_reauth' || account.status === 'provisioning') && <button disabled={locked || !client?.configured} aria-label={`Kết nối lại ${accountLabel(account)}`} onClick={connect}>Kết nối lại</button>}
          <button disabled={locked} aria-label={`Xóa ${accountLabel(account)}`} onClick={() => remove(account)}>Xóa</button>
        </>}
      </div>
    </li>)}</ul>
  </section>;
}

export default GoogleAccounts;

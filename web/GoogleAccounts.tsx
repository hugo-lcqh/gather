import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Copy, ExternalLink, Folder, Link, LockKeyhole, Plus, Power, RefreshCw, Trash2, Upload } from 'lucide-react';
import type { GoogleAccountDto, GoogleClientResponse, PutGoogleClientRequest } from '../shared/contracts';
import { MAX_GOOGLE_CLIENT_JSON_BYTES } from '../shared/contracts';
import { ApiClient, ApiError } from './api';
import { AdminDialog } from './AdminDialog';
import { AccountAvatar, AccountQuota, accountLabel, accountRootLabel, accountStatusLabels } from './GoogleAccountUi';
import './google-settings.css';

export interface GoogleAccountsProps {
  api: ApiClient;
  /** Publishes fresh server data for the dashboard's account picker. */
  onAccountsChange?: (accounts: GoogleAccountDto[]) => void;
  /** Lets the dashboard refresh shares/default selections after account changes. */
  onRefresh?: () => void;
}

const healthErrors = {
  DRIVE_AUTH_UNAVAILABLE: 'Không thể xác thực với Drive. Hãy kết nối lại tài khoản.',
  DRIVE_QUOTA_EXCEEDED: 'Đã hết dung lượng khả dụng trên Drive.',
  DRIVE_UNAVAILABLE: 'Drive tạm thời không khả dụng. Hãy kiểm tra lại sau.',
};

function AccountHealth({ account }: { account: GoogleAccountDto }) {
  if (account.health?.state !== 'error') return null;
  const description = account.health.errorCode ? healthErrors[account.health.errorCode] : healthErrors.DRIVE_UNAVAILABLE;
  return <p className="gs-warning" role="status" aria-label={`Lỗi Drive của ${accountLabel(account)}: ${description}`}>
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

type SettingsDialog = { kind: 'client' } | { kind: 'delete' | 'in-use'; account: GoogleAccountDto };

/** Standalone authenticated panel; the parent owns session and callback banners. */
export function GoogleAccounts({ api, onAccountsChange, onRefresh }: GoogleAccountsProps) {
  const id = useId();
  const [client, setClient] = useState<GoogleClientResponse | null>(null);
  const [accounts, setAccounts] = useState<GoogleAccountDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [guideVisible, setGuideVisible] = useState(false);
  const [mode, setMode] = useState<'paste' | 'json'>('json');
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [json, setJson] = useState('');
  const [password, setPassword] = useState('');
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [warning, setWarning] = useState('');
  const [dialog, setDialog] = useState<SettingsDialog | null>(null);
  const [dialogError, setDialogError] = useState('');
  const redirectInput = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const jsonField = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const reader = useRef<FileReader | null>(null);
  const readerGeneration = useRef(0);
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
    return () => {
      controller.abort();
      // Invalidate before abort: even a queued load event cannot restore credentials.
      readerGeneration.current += 1;
      const pending = reader.current; reader.current = null;
      if (pending) { pending.onload = null; pending.onerror = null; pending.onabort = null; if (pending.readyState === FileReader.LOADING) pending.abort(); }
      if (fileInput.current) fileInput.current.value = '';
    };
  }, [reload]);

  function abortReader() {
    readerGeneration.current += 1;
    const pending = reader.current; reader.current = null;
    if (pending) { pending.onload = null; pending.onerror = null; pending.onabort = null; if (pending.readyState === FileReader.LOADING) pending.abort(); }
    setReading(false);
    if (fileInput.current) fileInput.current.value = '';
  }
  function clearCredentials() {
    abortReader(); setClientId(''); setSecret(''); setJson(''); setPassword('');
  }
  function readFile(files: FileList | null) {
    if (busy || loading || loadFailed || dialog || inFlight.current) return;
    // FileList is live: copy it before resetting the native input.
    const selected = files ? Array.from(files) : [];
    abortReader(); setJson(''); setError('');
    if (selected.length !== 1) { setError('Chọn đúng một tệp JSON của ứng dụng Web.'); return; }
    const file = selected[0];
    if (!file.size || !/\.json$/iu.test(file.name)) { setError('Chọn tệp .json không rỗng của ứng dụng Web.'); return; }
    if (file.size > MAX_GOOGLE_CLIENT_JSON_BYTES) { setError('Tệp JSON vượt giới hạn 16 KiB.'); return; }
    const generation = readerGeneration.current;
    const next = new FileReader(); reader.current = next; setReading(true);
    const current = () => readerGeneration.current === generation && reader.current === next && !lifecycle.current?.signal.aborted;
    next.onload = () => {
      if (!current()) return;
      reader.current = null; setReading(false);
      if (typeof next.result !== 'string' || !next.result.length) { setError('Không thể đọc nội dung tệp JSON. Hãy chọn lại tệp.'); return; }
      if (new TextEncoder().encode(next.result).byteLength > MAX_GOOGLE_CLIENT_JSON_BYTES) { setError('Nội dung JSON vượt giới hạn 16 KiB.'); return; }
      setJson(next.result);
    };
    next.onerror = () => {
      if (!current()) return;
      reader.current = null; setReading(false); setError('Không thể đọc tệp JSON. Hãy chọn lại tệp.');
    };
    next.onabort = () => { if (current()) { reader.current = null; setReading(false); } };
    try { next.readAsText(file); }
    catch { if (current()) { reader.current = null; setReading(false); setError('Không thể đọc tệp JSON. Hãy chọn lại tệp.'); } }
  }
  async function refresh() {
    const signal = lifecycle.current?.signal;
    if (inFlight.current || !signal || signal.aborted || dialog) return;
    inFlight.current = true; setLoading(true); setLoadFailed(false);
    try { await reload(signal); if (!signal.aborted) setError(''); }
    catch (reason) { if (!signal.aborted) { setLoadFailed(true); setError(accountError(reason)); } }
    finally { inFlight.current = false; if (!signal.aborted) setLoading(false); }
  }
  async function perform(operation: (signal: AbortSignal) => Promise<string>, focusHeading = false, onError?: (reason: unknown) => void) {
    const signal = lifecycle.current?.signal;
    if (inFlight.current || !signal || signal.aborted) return;
    inFlight.current = true; setBusy(true); setError(''); setFeedback(''); setDialogError('');
    try {
      const message = await operation(signal);
      if (signal.aborted) return;
      setFeedback(message);
      await reload(signal);
      if (!signal.aborted) {
        callbacks.current.onRefresh?.();
        if (focusHeading) heading.current?.focus();
      }
    } catch (reason) { if (!signal.aborted) { if (onError) onError(reason); else setError(accountError(reason)); } }
    finally { inFlight.current = false; if (!signal.aborted) setBusy(false); }
  }
  function validJson() {
    if (mode !== 'json' || new TextEncoder().encode(json).byteLength <= MAX_GOOGLE_CLIENT_JSON_BYTES) return true;
    setError('Nội dung JSON vượt giới hạn 16 KiB.'); return false;
  }
  async function saveClient() {
    if (inFlight.current || reading || loading || loadFailed || !validJson()) return;
    // Build only on confirmation; never copy credentials into a dialog snapshot.
    const payload: PutGoogleClientRequest = mode === 'json'
      ? { json, currentPassword: password }
      : { clientId: clientId.trim(), clientSecret: secret, currentPassword: password };
    clearCredentials(); setWarning('');
    await perform(async (signal) => {
      const result = await api.putGoogleClient(payload, signal);
      if (signal.aborted) return '';
      setClient(result); setEditing(false);
      if (result.warnings.includes('REDIRECT_URI_MISSING')) setWarning('Đã lưu, nhưng JSON chưa có URI chuyển hướng của Gather. Thêm đúng URI bên dưới vào Google Cloud trước khi kết nối.');
      return 'Đã lưu cấu hình ứng dụng OAuth. Có thể kết nối tài khoản Google ngay, không cần khởi động lại.';
    }, true);
    if (!lifecycle.current?.signal.aborted) setDialog(null);
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || reading || dialog || loading || loadFailed || !validJson()) return;
    abortReader();
    if (client?.configured && accounts.some((account) => account.id !== 'env')) { setDialogError(''); setDialog({ kind: 'client' }); return; }
    void saveClient();
  }
  function connect() {
    if (locked || !client?.configured) return;
    void perform(async (signal) => { await api.connectGoogleAccount(signal); return 'Đang chuyển đến Google để cấp quyền…'; });
  }
  async function remove(account: GoogleAccountDto) {
    await perform(async (signal) => {
      const result = await api.deleteGoogleAccount(account.id, signal);
      if (!signal.aborted) setDialog(null);
      return result.revoked ? 'Đã xóa tài khoản và thu hồi quyền truy cập. File trên Drive không bị xóa.' : 'Đã xóa tài khoản khỏi Gather, nhưng chưa thu hồi được quyền ở Google. Hãy thu hồi quyền trong tài khoản Google. File trên Drive không bị xóa.';
    }, true, (reason) => {
      if (reason instanceof ApiError && reason.code === 'ACCOUNT_IN_USE') { setDialog({ kind: 'in-use', account }); setDialogError(''); }
      else setDialogError(accountError(reason));
    });
  }
  async function disableInUse(account: GoogleAccountDto) {
    await perform(async (signal) => {
      await api.setGoogleAccountDisabled(account.id, true, signal);
      if (!signal.aborted) setDialog(null);
      return 'Đã tắt tài khoản. Không nhận lượt tải lên mới; file đã nhận vẫn giữ nguyên.';
    }, true, (reason) => setDialogError(accountError(reason)));
  }
  function cancelDialog() {
    if (inFlight.current) return;
    if (dialog?.kind === 'client') clearCredentials();
    setDialog(null); setDialogError('');
  }
  const locked = busy || loading || loadFailed || Boolean(dialog);
  const formVisible = Boolean(client && client.source !== 'env' && (!client.configured || editing));
  const savedCount = accounts.filter((account) => account.id !== 'env').length;
  const remaining = Math.max(0, 10 - savedCount);
  const cannotConnect = locked || !client?.configured || remaining === 0;

  function redirectControl() {
    return <div className="gs-redirect"><label>URI chuyển hướng<input ref={redirectInput} readOnly value={client?.redirectUri || ''} onFocus={(event) => event.currentTarget.select()} /></label><button type="button" className="google-accent" disabled={busy} aria-label="Sao chép URI" title="Sao chép URI chuyển hướng" onClick={() => {
      const fallback = () => { redirectInput.current?.focus(); redirectInput.current?.select(); setFeedback('Không thể sao chép tự động. URI đã được chọn để sao chép thủ công.'); };
      if (!navigator.clipboard) { fallback(); return; }
      void navigator.clipboard.writeText(client?.redirectUri || '').then(() => { if (!lifecycle.current?.signal.aborted) setFeedback('Đã sao chép URI chuyển hướng.'); }).catch(() => { if (!lifecycle.current?.signal.aborted) fallback(); });
    }}><Copy aria-hidden="true" /><span>Sao chép URI</span></button></div>;
  }
  function guide(withRedirect: boolean) {
    return <section className="gs-card gs-guide" id={`${id}-guide`} aria-labelledby={`${id}-guide-heading`}>
      <div className="gs-row"><h3 id={`${id}-guide-heading`}>Trong Google Cloud Console</h3><span className="gs-meta">Bước 1–3</span></div>
      <ol className="gs-steps" aria-label="Quy trình thiết lập Google Drive">
        <li><div><h4>Mở đúng dự án, bật Drive API</h4><p>Chọn cùng dự án (project) với ứng dụng Google đang dùng; chỉ tạo mới nếu chưa có. Sang dự án khác, Gather có thể mất quyền với các thư mục đã tạo. Bật Google Drive API.</p><a className="button" href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noreferrer">Mở Google Cloud Console <ExternalLink aria-hidden="true" /><span className="gs-sr"> (mở tab mới)</span></a></div></li>
        <li><div><h4>Thiết lập màn hình đồng ý</h4><p>Chọn loại bên ngoài (External), chỉ thêm quyền <code>drive.file</code>, bấm Publish app để chuyển sang Production. Chế độ thử nghiệm (Testing) khiến token hết hạn sau 7 ngày và phải thêm từng người dùng thử.</p></div></li>
        <li><div><h4>Tạo ứng dụng Web</h4><p>Clients → Create client → chọn Web application, không chọn ứng dụng máy tính (Desktop app). Thêm chính xác URI chuyển hướng vào Authorized redirect URIs, rồi tải tệp JSON.</p>{withRedirect && redirectControl()}<p>URI phải khớp từng ký tự, kể cả https và đường dẫn.</p></div></li>
      </ol>
    </section>;
  }

  return <section className="google-accounts google-settings" aria-labelledby={`${id}-heading`} aria-busy={busy || loading || reading}>
    <header className="gs-intro"><p className="eyebrow">NƠI LƯU CỦA NHÓM{formVisible ? ' / THIẾT LẬP GOOGLE DRIVE' : ''}</p><h2 id={`${id}-heading`} ref={heading} tabIndex={-1}>Tài khoản Google</h2><p className="muted">{formVisible ? 'Kết nối Google Drive một lần cho cả nhóm. Gather chỉ xin quyền drive.file: truy cập những file ứng dụng tạo ra, không đọc phần còn lại của Drive.' : 'Mỗi link lưu file vào một tài khoản Drive. File đã nhận không bị di chuyển khi đổi cấu hình.'}</p></header>
    {loading && <p role="status">Đang tải cấu hình Google…</p>}
    <p className={error ? 'gs-error' : undefined} role="alert">{error}</p>
    <p className="feedback" role="status">{feedback}</p>
    {warning && <p className="gs-warning" role="status">{warning}</p>}
    {formVisible && <div className="gs-setup-layout">{guide(true)}<aside className="gs-card dark gs-client-form" aria-labelledby={`${id}-form-heading`}>
      <p className="eyebrow">Bước 4 · Trong Gather</p><h3 id={`${id}-form-heading`}>Lưu ứng dụng Web</h3><p className="muted">Thả tệp JSON vừa tải về hoặc nhập mã và bí mật ứng dụng.</p>
      <form className="stack" onSubmit={save} aria-busy={busy || reading}>
        <fieldset className="gs-input-mode" disabled={locked}><legend>Cách nhập cấu hình</legend><div>
          <label data-selected={mode === 'json'}><input type="radio" name={`${id}-mode`} checked={mode === 'json'} onChange={() => { clearCredentials(); setMode('json'); setError(''); }} />Tệp JSON</label>
          <label data-selected={mode === 'paste'}><input type="radio" name={`${id}-mode`} checked={mode === 'paste'} onChange={() => { clearCredentials(); setMode('paste'); setError(''); }} />Mã &amp; bí mật</label>
        </div></fieldset>
        {mode === 'paste' ? <><label>Mã ứng dụng (Client ID)<input ref={firstField} required disabled={locked} autoComplete="off" value={clientId} onChange={(event) => setClientId(event.target.value)} /></label><label>Bí mật ứng dụng (Client Secret)<input type="password" required disabled={locked} autoComplete="new-password" value={secret} onChange={(event) => setSecret(event.target.value)} /></label></>
          : <><label className="gs-file-drop" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); readFile(event.dataTransfer.files); }}><Upload aria-hidden="true" /><strong>Thả tệp JSON vào đây</strong><span>hoặc chọn tệp trên máy · tối đa 16 KiB</span><input ref={fileInput} type="file" accept=".json,application/json" disabled={locked} aria-label="Chọn tệp JSON của ứng dụng Web" onChange={(event) => { const files = event.currentTarget.files; readFile(files); event.currentTarget.value = ''; }} /></label>
            {reading && <p role="status">Đang đọc tệp JSON…</p>}<label>Nội dung JSON của ứng dụng Web<textarea ref={jsonField} required disabled={locked} autoComplete="off" spellCheck={false} rows={5} value={json} onChange={(event) => { abortReader(); setJson(event.target.value); }} /></label></>}
        <label>Mật khẩu quản trị hiện tại<input type="password" required disabled={locked} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        {client?.configured && savedCount > 0 && <p className="gs-dark-note">Thay mã ứng dụng sẽ khiến mọi tài khoản đã lưu phải kết nối lại. Hãy giữ cùng dự án Google Cloud.</p>}
        <div className="gs-actions"><button type="submit" className="google-accent" disabled={locked || reading}>Lưu cấu hình</button><button type="button" disabled={busy || Boolean(dialog)} onClick={() => { clearCredentials(); setError(''); if (editing) { setEditing(false); requestAnimationFrame(() => editButton.current?.focus()); } }}>{editing ? 'Hủy thay đổi' : 'Xóa nội dung'}</button></div>
        <p className="gs-dark-note"><LockKeyhole aria-hidden="true" />Được mã hóa trước khi lưu và không hiển thị lại. Cấu hình biến môi trường trên máy chủ được ưu tiên.</p>
      </form>
    </aside></div>}
    <div className={`gs-accounts-layout${formVisible ? ' gs-accounts-only' : ''}`}>
      <section className="gs-account-section" aria-labelledby={`${id}-accounts-heading`}>
        <div className="gs-row"><div className="gs-section-title"><h3 id={`${id}-accounts-heading`}>Tài khoản</h3>{!loading && !loadFailed && <span className="gs-meta">{accounts.length} tài khoản · tối đa 10 tài khoản đã lưu; không tính biến môi trường</span>}</div><div className="gs-actions"><button disabled={busy || loading || Boolean(dialog)} aria-label="Làm mới tài khoản" onClick={() => { void refresh(); }}><RefreshCw aria-hidden="true" />Làm mới</button>{(accounts.length > 0 || loading || loadFailed) && <button className="google-accent" disabled={cannotConnect} onClick={connect}><Plus aria-hidden="true" />Kết nối tài khoản Google</button>}</div></div>
        {!loading && !loadFailed && accounts.length === 0 && <div className="gs-card gs-empty"><div><h4>Chưa có tài khoản Google</h4><p className="muted">{client?.configured ? 'Kết nối tài khoản đầu tiên. ' : 'Lưu cấu hình để mở nút kết nối. '}Mỗi tài khoản mới tự có thư mục “Gather Uploads”, không đụng tới file khác trong Drive.</p></div><button className="google-accent" disabled={cannotConnect} onClick={connect}><Plus aria-hidden="true" />Kết nối tài khoản Google</button></div>}
        <ul className="gs-account-grid">{accounts.map((account, index) => <li className="gs-card gs-account-card" key={account.id}>
          <article aria-labelledby={`${id}-account-${index}`}><div className="gs-account-identity"><AccountAvatar account={account} /><div><h4 id={`${id}-account-${index}`}>{accountLabel(account)}</h4>{account.displayName && <p className="muted">{account.displayName}</p>}</div></div>
            <div className="gs-badges"><span className={`chip ${account.status === 'active' ? 'ok' : account.status === 'disabled' ? '' : 'warn'}`}>{accountStatusLabels[account.status]}</span>{account.isDefault && <span className="chip">★ Mặc định</span>}{account.id === 'env' && <span className="chip">Biến môi trường</span>}</div>
            <AccountHealth account={account} /><AccountQuota account={account} />
            <div className="gs-account-meta"><span><Folder aria-hidden="true" />{account.rootFolderId ? accountRootLabel(account) : 'Thư mục gốc chưa sẵn sàng'}</span><span><Link aria-hidden="true" />{account.shareCount} link</span></div>
            {account.status === 'needs_reauth' && <p className="gs-warning">Hãy kết nối lại và chọn đúng {accountLabel(account)} ở Google để khôi phục quyền.</p>}
            {account.status === 'provisioning' && <p className="gs-help">Thư mục gốc chưa sẵn sàng. Kết nối lại cùng tài khoản để tiếp tục tạo thư mục.</p>}
            {account.status === 'disabled' && <p className="gs-help">Không nhận lượt tải lên mới; file đã nhận vẫn giữ nguyên.</p>}
            <div className="gs-actions gs-card-actions"><button disabled={locked} aria-label={`Kiểm tra ${accountLabel(account)}`} onClick={() => { void perform(async (signal) => { await api.checkGoogleAccount(account.id, signal); return `Đã kiểm tra tài khoản ${accountLabel(account)}.`; }); }}>Kiểm tra</button>
              {account.id === 'env' ? <p className="gs-help">Thông tin đăng nhập được quản lý trên máy chủ; không thể đặt mặc định, tắt, xóa hay kết nối lại tại đây.</p> : <>
                <button disabled={locked || account.status !== 'active' || account.isDefault} aria-label={`Đặt mặc định ${accountLabel(account)}`} onClick={() => { void perform(async (signal) => { await api.setDefaultGoogleAccount(account.id, signal); return `Đã đặt ${accountLabel(account)} làm mặc định cho link mới.`; }); }}>★ Đặt mặc định</button>
                {account.status === 'disabled' && <button disabled={locked} aria-label={`Bật ${accountLabel(account)}`} onClick={() => { void perform(async (signal) => { await api.setGoogleAccountDisabled(account.id, false, signal); return 'Đã bật tài khoản.'; }); }}>Bật lại</button>}
                {(account.status === 'needs_reauth' || account.status === 'provisioning') && <button className="google-accent" disabled={locked || !client?.configured} aria-label={`Kết nối lại ${accountLabel(account)}`} onClick={connect}>Kết nối lại</button>}
                {account.status === 'active' && <button className="gs-icon" disabled={locked} aria-label={`Tắt ${accountLabel(account)}`} title="Tắt tài khoản" onClick={() => { void perform(async (signal) => { await api.setGoogleAccountDisabled(account.id, true, signal); return 'Đã tắt tài khoản. Không nhận lượt tải lên mới; file đã nhận vẫn giữ nguyên.'; }); }}><Power aria-hidden="true" /></button>}
                <button className="gs-icon gs-delete" disabled={locked} aria-label={`Xóa ${accountLabel(account)}`} title="Xóa tài khoản" onClick={() => { setDialogError(''); setDialog({ kind: 'delete', account }); }}><Trash2 aria-hidden="true" /></button>
              </>}
            </div>
          </article>
        </li>)}{!loading && !loadFailed && accounts.length > 0 && <li className="gs-add-item"><button className="gs-add-card" disabled={cannotConnect} onClick={connect}><Plus aria-hidden="true" /><strong>Kết nối tài khoản Google</strong><span>Còn {remaining} chỗ · Chỉ xin quyền drive.file và tự tạo thư mục “Gather Uploads”.</span></button></li>}</ul>
        {remaining === 0 && <p className="gs-help">Đã đạt giới hạn 10 tài khoản. Xóa tài khoản không dùng trước khi thêm mới; vẫn có thể kết nối lại tài khoản hiện có.</p>}
      </section>
      {client && !formVisible && <aside className="gs-card dark gs-oauth" aria-labelledby={`${id}-oauth-heading`}><p className="eyebrow">Kết nối Google Drive</p><h3 id={`${id}-oauth-heading`}>Ứng dụng OAuth</h3>
        <dl><div><dt>Trạng thái</dt><dd>{client.configured ? 'Đã cấu hình' : 'Chưa cấu hình'}</dd></div><div><dt>Mã ứng dụng</dt><dd>{client.clientIdHint || 'Chưa có'}</dd></div><div><dt>Nơi lưu</dt><dd>{client.source === 'env' ? 'Biến môi trường' : client.source === 'db' ? 'Trang quản trị, đã mã hóa' : 'Chưa lưu'}</dd></div><div><dt>Quyền</dt><dd><code>drive.file</code></dd></div></dl>
        {redirectControl()}<p className="gs-dark-note">Bí mật ứng dụng không hiển thị lại. Đổi mã ứng dụng thì mọi tài khoản đã lưu phải kết nối lại.</p>
        {client.source === 'env' && <p className="gs-dark-note">Cấu hình chỉ đọc. Hãy cập nhật biến môi trường trên máy chủ để thay đổi ứng dụng OAuth.</p>}
        <div className="gs-actions">{client.configured && client.source === 'db' && <button ref={editButton} disabled={locked} onClick={() => { clearCredentials(); setEditing(true); requestAnimationFrame(() => { if (mode === 'json') jsonField.current?.focus(); else firstField.current?.focus(); }); }}>Thay cấu hình ứng dụng</button>}<button disabled={busy} aria-expanded={guideVisible} aria-controls={`${id}-guide`} onClick={() => setGuideVisible((value) => !value)}>{guideVisible ? 'Ẩn hướng dẫn' : 'Xem hướng dẫn'}</button></div>
      </aside>}
    </div>
    {!formVisible && guideVisible && client && guide(false)}
    <AdminDialog open={Boolean(dialog)} title={dialog?.kind === 'client' ? 'Thay mã ứng dụng?' : dialog ? `${dialog.kind === 'in-use' ? 'Chưa thể xóa' : 'Xóa'} ${accountLabel(dialog.account)}${dialog.kind === 'delete' ? ' khỏi Gather?' : ''}` : ''} busy={busy} onCancel={cancelDialog} fallbackFocusRef={heading} onSubmit={async () => {
      if (dialog?.kind === 'client') await saveClient();
      else if (dialog?.kind === 'delete') await remove(dialog.account);
      else if (dialog?.kind === 'in-use' && dialog.account.status !== 'disabled') await disableInUse(dialog.account);
    }} actions={<>{dialog?.kind === 'client' ? <button type="submit" className="primary">Tiếp tục thay</button> : dialog?.kind === 'delete' ? <button type="submit" className="google-danger"><Trash2 aria-hidden="true" />Xóa tài khoản</button> : dialog?.kind === 'in-use' && dialog.account.status !== 'disabled' ? <button type="submit">Tắt tài khoản</button> : null}<button type="button" onClick={cancelDialog}>{dialog?.kind === 'client' ? 'Giữ cấu hình cũ' : dialog?.kind === 'in-use' ? 'Đóng' : 'Hủy'}</button></>}>
      {dialog?.kind === 'client' ? <><p className="gs-warning">{savedCount} tài khoản đã lưu sẽ cần kết nối lại sau khi thay mã ứng dụng.</p><p>Giữ cùng dự án Google Cloud để Gather vẫn ghi được vào các thư mục đã tạo. Đổi sang dự án khác, các link cũ có thể ngừng nhận file.</p></>
        : dialog?.kind === 'delete' ? <><ul className="gs-consequences"><li>Gather xóa token đăng nhập và thu hồi quyền ở Google nếu có thể.</li><li>File và thư mục trong Drive vẫn giữ nguyên, không bị xóa.</li><li>Muốn dùng lại, hãy kết nối lại cùng tài khoản.</li></ul><p className="gs-warning">Nếu cùng tài khoản Google này đang dùng trong biến môi trường, quyền đó cũng có thể bị thu hồi.</p></>
          : dialog?.kind === 'in-use' ? <><p className="gs-error" role="alert">Tài khoản còn link hoặc lượt tải lên chưa hoàn tất. Hãy chuyển các link hoặc chờ lượt tải lên hoàn tất trước khi xóa.</p><p>Chỉ muốn ngừng nhận file mới thì tắt tài khoản là đủ. File cũ vẫn giữ nguyên.</p></> : null}
      {dialogError && <p className="gs-error" role="alert">{dialogError}</p>}
    </AdminDialog>
  </section>;
}

export default GoogleAccounts;

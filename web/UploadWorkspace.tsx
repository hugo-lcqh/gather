import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties } from 'react';
import { ArrowUpFromLine, Check, FileImage, LockKeyhole, Pause, Play, RotateCcw, X } from 'lucide-react';
import { ALLOWED_MIME_TYPES } from '../shared/contracts';
import type { ShareDto } from '../shared/contracts';
import type { ApiClient } from './api';
import { UploadMachine } from './upload-machine';
import type { UploadItem, UploadMachineOptions, UploadState } from './upload-machine';
import { PreviewStore, formatBytes } from './previews';
import type { LocalPreview } from './previews';
import { BatchMetricsTracker, calculateBatchMetrics } from './batch-metrics';
import type { BatchStatus } from './batch-metrics';
import './sender-v2.css';

const batchStates: Record<BatchStatus, string> = {
  empty: 'Chưa có file', running: 'Đang xử lý', paused: 'Đã tạm dừng',
  finished_success: 'Đã lưu tất cả vào Drive', finished_with_issues: 'Đã kết thúc — có file lỗi hoặc đã hủy',
};

export type MachineFactory = (options: UploadMachineOptions) => UploadMachine;
export const defaultMachineFactory: MachineFactory = (options) => new UploadMachine(options);
const states: Record<UploadState, string> = {
  queued: 'Đang chờ', preparing: 'Đang chuẩn bị', uploading: 'Đang tải lên', paused: 'Đã tạm dừng',
  retrying: 'Đang kết nối lại', verifying: 'Đang xác minh', succeeded: 'Đã lưu vào Drive', cancelled: 'Đã hủy', failed: 'Chưa tải lên được',
};
export interface UploadWorkspaceProps {
  api: ApiClient;
  slug: string;
  sender: string;
  share: ShareDto;
  createMachine?: MachineFactory;
}

export function UploadWorkspace({ api, slug, sender, share, createMachine = defaultMachineFactory }: UploadWorkspaceProps) {
  const [machine, setMachine] = useState<UploadMachine>();
  useEffect(() => {
    // The machine owns telemetry reporting and disposal; no second UI subscription is needed.
    const queue = createMachine({ api: api.forShare(slug, sender), telemetry: api, maxFileBytes: share.maxFileBytes });
    setMachine(queue);
    return () => queue.dispose();
  }, [api, slug, sender, share.maxFileBytes, createMachine]);
  return <><div className="section-heading"><div><p className="eyebrow">02 / GỬI FILE</p><h1>Xin chào, {sender}.</h1></div></div>
    {machine && <UploadQueue machine={machine} maxFileBytes={share.maxFileBytes} />}</>;
}
function UploadQueue({ machine, maxFileBytes }: { machine: UploadMachine; maxFileBytes: number }) {
  const items = useSyncExternalStore(machine.subscribe, machine.getSnapshot, machine.getSnapshot);
  const [previews] = useState(() => new PreviewStore());
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [dragging, setDragging] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [tracker] = useState(() => new BatchMetricsTracker());
  const [speed, setSpeed] = useState(0);
  // Observe every snapshot for baselines/rollback, but publish the clock-driven rate at most 4 Hz.
  useEffect(() => { tracker.sample(items); }, [items, tracker]);
  useEffect(() => {
    const timer = window.setInterval(() => setSpeed(tracker.sample(machine.getSnapshot()).goodputBytesPerSecond), 250);
    return () => { window.clearInterval(timer); tracker.reset(); };
  }, [machine, tracker]);
  const metrics = calculateBatchMetrics(items, speed);
  const { counts } = metrics;
  const pendingCancellation = items.some((item) => item.cancelPending);
  const canClear = items.length > 0 && !pendingCancellation && !counts.active && !counts.queued && !counts.paused;
  const summary = `${batchStates[metrics.status]}. ${counts.succeeded} file đã lưu; ${counts.active} đang tải; ${counts.failed} lỗi; ${counts.queued} đang chờ; ${counts.paused} tạm dừng; ${counts.cancelled} đã hủy.${pendingCancellation ? ' Đang đối soát yêu cầu hủy.' : ''}`;
  const eta = metrics.verifyingOnly ? 'Đang xác minh' : metrics.etaSeconds === null ? '—' : `${Math.floor(metrics.etaSeconds / 60)} phút ${metrics.etaSeconds % 60} giây`;
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnouncement(summary), 700);
    return () => window.clearTimeout(timer);
  }, [summary]);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const input = useRef<HTMLInputElement>(null);
  const active = pendingCancellation || items.some((item) => !['succeeded', 'cancelled', 'failed'].includes(item.state));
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
      setMessage(`Đã thêm ${files.length} file vào tổng tiến độ.${duplicate ? ' Có file trùng trong lần chọn này. Mỗi bản được xếp riêng; bạn có thể hủy bản không cần.' : ''}`);
    } catch { setError(`Chọn tối đa 50 ảnh/video hợp lệ, không rỗng và không quá ${formatBytes(maxFileBytes)} mỗi file. Tối đa 200 file chưa xóa trong tab; hãy xóa đợt đã kết thúc trước khi thêm.`); }
  }
  return <>
    <div className={`dropzone${dragging ? ' is-dragging' : ''}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
      onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
      onDrop={(event) => { event.preventDefault(); setDragging(false); select(Array.from(event.dataTransfer.files)); }}>
      <span className="upload-symbol" aria-hidden="true"><ArrowUpFromLine /></span><h3>Thả file vào đây</h3><p>Ảnh đẹp, video dài — cứ gửi nguyên bản.</p>
      <button className="primary" onClick={() => input.current?.click()}>Chọn ảnh & video</button>
      <input ref={input} className="visually-hidden" tabIndex={-1} type="file" multiple accept={ALLOWED_MIME_TYPES.join(',')} aria-label="Chọn ảnh và video" onChange={(event) => { select(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <small>Tối đa 50 file / lần · {formatBytes(maxFileBytes)} / file</small>
    </div>
    {error && <p className="notice" role="alert">{error}</p>}<p className="selection-message" role="status">{message}</p><p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true" aria-label="Trạng thái đợt tải">{announcement}</p>
    <section className="batch-summary" aria-labelledby="batch-title">
      <div className="batch-heading"><div><h3 id="batch-title">Tiến độ tổng thể</h3><div className="batch-percent">{metrics.percent}<span>%</span></div></div><span className={`chip ${metrics.status === 'running' ? 'run' : metrics.status === 'finished_success' ? 'ok' : ''}`}>{batchStates[metrics.status]}</span></div>
      <div className="progress-track batch-progress" role="progressbar" aria-label="Tiến độ tổng thể" aria-valuemin={0} aria-valuemax={100} aria-valuenow={metrics.percent} aria-valuetext={`${metrics.percent}%, ${formatBytes(metrics.progressBytes)} / ${formatBytes(metrics.totalBytes)} đã truyền; ${formatBytes(metrics.verifiedBytes)} đã xác minh`}>
        <span style={{ '--progress': metrics.percent / 100 } as CSSProperties} />
      </div>
      <dl className="batch-metrics">
        <div><dt>Đã truyền / tổng dung lượng</dt><dd>{formatBytes(metrics.progressBytes)} / {formatBytes(metrics.totalBytes)}</dd></div>
        <div><dt>Đã xác minh trên Drive</dt><dd>{formatBytes(metrics.verifiedBytes)} / {formatBytes(metrics.totalBytes)}</dd></div>
        <div><dt>Tốc độ dữ liệu xác nhận</dt><dd>{metrics.goodputBytesPerSecond > 0 ? new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(metrics.goodputBytesPerSecond / 1_000_000) : '—'} MB/s</dd></div>
        <div><dt>Thời gian còn lại (ETA)</dt><dd>{eta}</dd></div>
      </dl>
      <ul className="batch-counts" aria-label="Số file theo trạng thái">
        <li>Đã lưu: <strong>{counts.succeeded}</strong></li><li>Đang tải: <strong>{counts.active}</strong></li><li>Lỗi: <strong>{counts.failed}</strong></li>
        <li>Đang chờ: <strong>{counts.queued}</strong></li><li>Tạm dừng: <strong>{counts.paused}</strong></li><li>Đã hủy: <strong>{counts.cancelled}</strong></li>
      </ul>
      {pendingCancellation && <p className="muted">Đang đối soát yêu cầu hủy; chưa thể xóa đợt này.</p>}
      <div className="batch-controls">
        <div className="concurrency-control"><span id="concurrency-label">Số luồng upload đồng thời</span><div className="seg concurrency-seg" id="upload-concurrency" role="group" aria-labelledby="concurrency-label" aria-describedby="batch-help">
          {[1, 2, 3, 4].map((value) => <button type="button" key={value} aria-pressed={machine.getConcurrency() === value} onClick={() => machine.setConcurrency(value)}>{value} luồng</button>)}
        </div></div>
        <button type="button" disabled={!canClear} aria-describedby="batch-clear-help" onClick={() => {
          if (!machine.clearTerminal()) { setMessage('Đang kết thúc tác vụ. Vui lòng thử xóa lại.'); return; }
          previews.dispose(); tracker.reset(); setSpeed(0); setHidden(new Set()); setError(''); setMessage('Đã xóa đợt khỏi tab. File đã lưu trên Drive không bị xóa.');
        }}>Xóa đợt đã kết thúc</button>
      </div>
      <p id="batch-help" className="batch-help">Tốc độ và ETA là ước tính, không phải cam kết. Giảm số luồng không dừng file đang chạy.</p>
      <p id="batch-clear-help" className="batch-help">Chỉ xóa khi tất cả file đã kết thúc và yêu cầu hủy đã được đối soát. Ẩn một file không thay đổi tổng tiến độ.</p>
    </section>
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
  return <li className={`file-row file-${item.state}`}>
    <div className="thumbnail">{preview && !broken ? preview.kind === 'image' ? <img src={preview.url} alt={`Xem trước ${item.name}`} loading="lazy" onError={previewFailed} /> : <video src={preview.url} aria-label={`Xem trước ${item.name}`} preload="metadata" muted playsInline onError={previewFailed} /> : <FileImage aria-label="Không có bản xem trước" />}</div>
    <div className="file-detail"><strong className="file-name">{item.name}</strong><div className="file-meta"><span>{formatBytes(item.file.size)}</span><span>{!terminal && item.state !== 'queued' ? `${label} · ` : ''}{item.percent}%</span></div>
      <div className="progress-track" role="progressbar" aria-label={`Tiến trình ${item.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={item.percent} aria-valuetext={`${label}, ${item.percent}%`}><span style={progressStyle} /></div>
      {item.state === 'failed' && <p className="file-warning">File chưa được xác nhận lưu. Thử lại hoặc liên hệ quản trị viên nếu lỗi tiếp diễn.</p>}
      {item.state === 'cancelled' && <p className="file-warning">{item.cancelPending ? 'Chưa xác nhận hủy trên máy chủ. Bạn có thể kiểm tra lại.' : item.upstreamRevoked === false ? 'Đã dừng trong tab này. Phiên Google đã cấp có thể vẫn còn hiệu lực.' : 'Đã dừng tải file.'}</p>}
    </div>
    <div className="file-actions">
      {(terminal || item.state === 'queued') && <span className={`chip ${item.state === 'succeeded' ? 'ok' : item.state === 'failed' ? 'bad' : ''}`}>{label}</span>}
      {item.state === 'paused' ? <button className="icon-button" aria-label={`Tiếp tục ${item.name}`} onClick={() => machine.resume(item.id)}><Play aria-hidden="true" /></button> : !terminal && <button className="icon-button" aria-label={`Tạm dừng ${item.name}`} onClick={() => machine.pause(item.id)}><Pause aria-hidden="true" /></button>}
      {item.state === 'failed' && !item.cancelPending && <button className="icon-button" aria-label={`Thử lại ${item.name}`} onClick={() => machine.retry(item.id)}><RotateCcw aria-hidden="true" /></button>}
      {item.state !== 'succeeded' && (item.state !== 'cancelled' || item.cancelPending) && <button className="icon-button" aria-label={`${item.cancelPending ? 'Kiểm tra hủy' : 'Hủy'} ${item.name}`} onClick={() => { void machine.cancel(item.id); }}><X aria-hidden="true" /></button>}
      {item.state === 'succeeded' && <Check className="success-icon" aria-label="Hoàn tất" />}
      {terminal && !item.cancelPending && <button className="icon-button" aria-label={`Bỏ khỏi danh sách ${item.name}`} onClick={onRemove}><X aria-hidden="true" /></button>}
    </div>
  </li>;
}

export default UploadWorkspace;

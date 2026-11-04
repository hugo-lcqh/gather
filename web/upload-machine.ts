import { createUploadRequestSchema, MAX_FILE_BYTES } from '../shared/contracts';
import type { CreateUploadRequest, UploadSessionResponse, CreateUploadResponse } from '../shared/contracts';
import { ApiError } from './api';
import type { UploadApi } from './api';
import { DriveTransportError, XhrDriveTransport, CHUNK_ALIGNMENT } from './drive-transport';
import type { DriveTransport } from './drive-transport';
import { UploadTelemetryReporter } from './upload-telemetry';
import type { UploadTelemetryApi, UploadTelemetrySample } from './upload-telemetry';

export type UploadState = 'queued' | 'preparing' | 'uploading' | 'paused' | 'retrying' | 'verifying' | 'succeeded' | 'cancelled' | 'failed';
export interface UploadItem {
  id: string;
  file: File;
  name: string;
  state: UploadState;
  confirmedBytes: number;
  /** Unique bytes acknowledged by PUT, excluding probe corrections and retransmits. */
  goodputBytes?: number;
  progressBytes: number;
  percent: number;
  attempts: number;
  /** Earliest automatic resume time for a long server rate-limit pause. */
  retryAt?: number;
  uploadId?: string;
  errorCode?: string;
  cancelPending?: boolean;
  upstreamRevoked?: boolean;
}
interface Entry {
  view: UploadItem;
  metadata: CreateUploadRequest;
  key: string;
  session?: UploadSessionResponse;
  needsQuery: boolean;
  mustVerify: boolean;
  acknowledgedHighWater: number;
  creationStarted?: boolean;
  controller?: AbortController;
}
export interface UploadMachineOptions {
  api: UploadApi;
  /** Pass the authenticated ApiClient; telemetry never participates in upload retries. */
  telemetry?: UploadTelemetryApi;
  transport?: DriveTransport;
  concurrency?: number;
  maxFileBytes?: number;
  maxRetries?: number;
  random?: () => number;
  createId?: () => string;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}
export function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const abort = (): void => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
export function retryDelay(attempt: number, random: () => number = Math.random, minimum = 0): number {
  // The 60s cap applies to jitter, not the server's rate-limit deadline.
  return Math.min(3_600_000, Math.max(minimum, Math.floor(Math.max(0, Math.min(1, random())) * Math.min(60_000, 1000 * 2 ** attempt))));
}

/** In-memory, same-tab only. Reload requires an explicit new upload, not file-name matching. */
export class UploadMachine {
  private readonly entries = new Map<string, Entry>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly UploadItem[] = [];
  private disposed = false;
  private readonly transport: DriveTransport;
  private readonly telemetry?: UploadTelemetryReporter;
  private concurrency: number;
  private pumping = false;
  private readonly maxRetries: number;
  private readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;
  constructor(private readonly options: UploadMachineOptions) {
    this.transport = options.transport ?? new XhrDriveTransport();
    this.concurrency = options.concurrency ?? 3;
    this.maxRetries = options.maxRetries ?? 8;
    if (![1, 2, 3, 4].includes(this.concurrency) || !Number.isInteger(this.maxRetries) || this.maxRetries < 0 || this.maxRetries > 8) throw new Error('Invalid queue limits');
    this.wait = options.wait ?? abortableWait;
    if (options.telemetry) this.telemetry = new UploadTelemetryReporter(options.telemetry);
  }
  getSnapshot = (): readonly UploadItem[] => this.snapshot;
  getConcurrency = (): number => this.concurrency;
  setConcurrency(concurrency: number): void {
    if (![1, 2, 3, 4].includes(concurrency)) throw new Error('Invalid queue limits');
    this.concurrency = concurrency;
    // Reducing the limit never aborts work already holding a slot.
    this.emit(); this.pump();
  }
  /** Start a new batch only once every entry is terminal and cancellation is settled. */
  clearTerminal(): boolean {
    if (this.running.size || [...this.entries.values()].some(({ view }) =>
      view.cancelPending || !['succeeded', 'failed', 'cancelled'].includes(view.state))) return false;
    this.entries.clear(); this.emit(); return true;
  }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private emit(): void {
    this.snapshot = Object.freeze([...this.entries.values()].map(({ view }) => Object.freeze({ ...view })));
    if (this.telemetry && !this.disposed) {
      const samples: UploadTelemetrySample[] = [];
      for (const view of this.snapshot) {
        if (!view.uploadId || view.state === 'succeeded') continue;
        samples.push({ uploadId: view.uploadId, observedBytes: view.progressBytes,
          phase: view.state === 'queued' ? 'preparing' : view.state });
      }
      this.telemetry.update(samples);
    }
    for (const listener of this.listeners) listener();
  }
  enqueue(files: readonly File[]): string[] {
    if (this.disposed) throw new Error('Upload queue disposed');
    if (files.length > 50 || this.entries.size + files.length > 200) throw new ApiError('INVALID_FILE', 400, false);
    // Validate the entire selection before allocating anything; no whole-file reads.
    const metadata = files.map((file) => {
      if (file.size > Math.min(this.options.maxFileBytes ?? MAX_FILE_BYTES, MAX_FILE_BYTES)) throw new ApiError('INVALID_FILE', 413, false);
      return createUploadRequestSchema.parse({ name: file.name, mimeType: file.type, sizeBytes: file.size });
    });
    const ids = files.map((file, index) => {
      const id = (this.options.createId ?? (() => crypto.randomUUID()))();
      this.entries.set(id, { view: { id, file, name: metadata[index].name, state: 'queued', confirmedBytes: 0, goodputBytes: 0, progressBytes: 0, percent: 0, attempts: 0 }, metadata: metadata[index], key: id, needsQuery: false, mustVerify: false, acknowledgedHighWater: 0 });
      return id;
    });
    this.emit(); this.pump(); return ids;
  }
  pause(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || ['succeeded', 'cancelled', 'failed', 'paused'].includes(entry.view.state)) return;
    entry.view.state = 'paused'; entry.needsQuery = true; entry.controller?.abort(); this.emit(); this.pump();
  }
  resume(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.view.state !== 'paused' || this.disposed) return;
    // Manual resume must not bypass a server deadline or its active timer.
    if (entry.view.retryAt !== undefined && (Date.now() < entry.view.retryAt || this.running.has(id))) return;
    entry.view.retryAt = undefined;
    entry.view.state = 'queued'; this.emit(); this.pump();
  }
  retry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || entry.view.state !== 'failed' || entry.view.cancelPending || this.disposed) return;
    entry.view.state = 'queued'; entry.view.errorCode = undefined; entry.view.attempts = 0;
    entry.needsQuery = true; this.emit(); this.pump();
  }
  async cancel(id: string): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry || entry.view.state === 'succeeded' || (entry.view.state === 'cancelled' && !entry.view.cancelPending)) return;
    entry.view.state = 'cancelled'; entry.view.cancelPending = true; entry.controller?.abort();
    this.emit();
    // Creation is intentionally not aborted: recover its logical ID before cancelling.
    await this.running.get(id);
    try {
      // A lost create response may still have reserved a server upload. Replay the
      // same key solely to discover that ID; never report a confirmed local cancel.
      if (!entry.view.uploadId && entry.creationStarted) {
        const created = await this.options.api.create(entry.metadata, entry.key);
        entry.view.uploadId = created.id;
      }
      if (entry.view.uploadId) {
        const result = await this.options.api.cancel(entry.view.uploadId);
        entry.view.cancelPending = result.state === 'cancel_requested';
        entry.view.upstreamRevoked = result.upstreamRevoked;
      } else entry.view.cancelPending = false;
      entry.session = undefined;
      entry.view.errorCode = undefined;
    } catch (error) {
      entry.view.errorCode = error instanceof ApiError ? error.code : 'CANCEL_UNCONFIRMED';
      // A completed/cancel race is resolved by the backend, never by deleting a file.
      if (entry.view.uploadId) {
        try {
          const result = await this.options.api.get(entry.view.uploadId);
          if (result.state === 'completed') { this.succeed(entry); entry.view.cancelPending = false; }
        } catch { /* Leave cancellation visibly unconfirmed and retryable by cancel(). */ }
      }
    }
    this.emit(); this.pump();
  }
  /** Unmount/logout stops work and drops capabilities; it does not promise upstream revocation. */
  dispose(): void {
    this.disposed = true;
    this.telemetry?.dispose();
    for (const entry of this.entries.values()) { this.pause(entry.view.id); entry.controller?.abort(); entry.session = undefined; }
    this.listeners.clear();
  }
  private pump(): void {
    if (this.disposed || this.pumping) return;
    this.pumping = true;
    try {
      for (const entry of this.entries.values()) {
        if (this.running.size >= this.concurrency) break;
        if (entry.view.state !== 'queued' || this.running.has(entry.view.id)) continue;
        entry.controller = new AbortController();
        const work = this.run(entry, entry.controller.signal).finally(() => {
          this.running.delete(entry.view.id); entry.controller = undefined; this.pump();
        });
        this.running.set(entry.view.id, work);
      }
    } finally { this.pumping = false; }
  }
  private check(signal: AbortSignal): void { if (signal.aborted || this.disposed) throw new DOMException('Aborted', 'AbortError'); }
  private progress(entry: Entry, bytes: number): void {
    entry.view.progressBytes = Math.max(0, Math.min(entry.metadata.sizeBytes, bytes));
    entry.view.percent = Math.min(99, Math.floor(entry.view.progressBytes / entry.metadata.sizeBytes * 100));
    this.emit();
  }
  private succeed(entry: Entry): void {
    entry.view.state = 'succeeded'; entry.view.percent = 100;
    entry.view.progressBytes = entry.view.confirmedBytes = entry.metadata.sizeBytes;
    entry.view.errorCode = undefined; entry.session = undefined;
  }
  private async verify(entry: Entry, signal: AbortSignal): Promise<boolean> {
    entry.view.state = 'verifying'; this.emit();
    const result = await this.options.api.complete(entry.view.uploadId!, signal);
    this.check(signal);
    if (result.state === 'completed') { this.succeed(entry); this.emit(); return true; }
    if (['failed', 'expired', 'cancelled', 'cancel_requested'].includes(result.state)) throw new ApiError('UPLOAD_MISMATCH', 409, false);
    throw new ApiError('DRIVE_UNAVAILABLE', 202, true, 'retryAfterMs' in result ? result.retryAfterMs : 1000);
  }
  private async prepare(entry: Entry, signal: AbortSignal): Promise<void> {
    entry.view.state = 'preparing'; this.emit();
    let result: CreateUploadResponse;
    if (!entry.view.uploadId) {
      entry.creationStarted = true;
      result = await this.options.api.create(entry.metadata, entry.key);
      entry.view.uploadId = result.id;
      this.emit();
    } else result = await this.options.api.session(entry.view.uploadId, signal);
    this.check(signal);
    if (result.state !== 'ready') {
      if (result.state === 'verifying') entry.mustVerify = true;
      throw new ApiError('DRIVE_UNAVAILABLE', 202, true, result.retryAfterMs);
    }
    if (result.id !== entry.view.uploadId || !Number.isSafeInteger(result.chunkSizeBytes) || result.chunkSizeBytes <= 0 || result.chunkSizeBytes % CHUNK_ALIGNMENT !== 0 || !Number.isFinite(Date.parse(result.leaseExpiresAt)) || Date.parse(result.leaseExpiresAt) <= Date.now()) {
      throw new ApiError('SESSION_EXPIRED', 410, false);
    }
    entry.session = result;
  }
  private async run(entry: Entry, signal: AbortSignal): Promise<void> {
    let attempts = 0;
    while (!signal.aborted && !this.disposed) {
      try {
        if (entry.mustVerify) { if (await this.verify(entry, signal)) return; }
        if (!entry.session) await this.prepare(entry, signal);
        this.check(signal);
        const session = entry.session!;
        if (Date.parse(session.leaseExpiresAt) <= Date.now()) throw new DriveTransportError('HTTP', 410, false, 0, true);
        const request = { url: session.uploadUrl, total: entry.metadata.sizeBytes, signal };
        if (entry.needsQuery) {
          const result = await this.transport.query(request);
          this.check(signal);
          entry.needsQuery = false;
          entry.view.confirmedBytes = result.offset;
          // Probes reconcile offsets, but are not new transfer goodput.
          entry.acknowledgedHighWater = Math.max(entry.acknowledgedHighWater, result.offset);
          this.progress(entry, result.offset);
          if (result.complete || result.offset === request.total) { entry.mustVerify = true; continue; }
        }
        entry.view.state = 'uploading'; this.emit();
        const offset = entry.view.confirmedBytes;
        const result = await this.transport.putChunk({ ...request, file: entry.view.file, offset, chunkSize: session.chunkSizeBytes,
          onProgress: (loaded) => { if (!signal.aborted) this.progress(entry, offset + loaded); },
        });
        this.check(signal);
        entry.view.confirmedBytes = result.offset;
        entry.view.goodputBytes = (entry.view.goodputBytes ?? 0) + Math.max(0, result.offset - entry.acknowledgedHighWater);
        entry.acknowledgedHighWater = Math.max(entry.acknowledgedHighWater, result.offset);
        this.progress(entry, result.offset);
        attempts = 0; entry.view.attempts = 0;
        if (result.complete || result.offset === request.total) entry.mustVerify = true;
      } catch (caught) {
        let error: unknown = caught;
        if (signal.aborted || this.disposed) return;
        entry.needsQuery = true;
        this.progress(entry, entry.view.confirmedBytes);
        if (error instanceof DriveTransportError && error.reconcile && entry.view.uploadId) {
          // Expired capability or impossible Range: verify the original logical ID first.
          entry.mustVerify = true;
          entry.session = undefined;
          try { if (await this.verify(entry, signal)) return; }
          catch (verificationError) { error = verificationError; }
        }
        if (signal.aborted || this.disposed) return;
        if ((error instanceof ApiError || error instanceof DriveTransportError) && error.retryable && error.status === 429 && error.retryAfterMs > 60_000) {
          const delay = retryDelay(attempts, this.options.random, error.retryAfterMs);
          entry.view.state = 'paused'; entry.view.errorCode = error.code;
          entry.view.retryAt = Date.now() + delay; this.emit();
          // Waiting on a server quota window does not spend the transient retry budget.
          try { await this.wait(delay, signal); }
          catch { return; }
          finally { entry.view.retryAt = undefined; }
          if (signal.aborted || this.disposed) return;
          entry.view.state = 'queued'; entry.view.errorCode = undefined;
          this.emit(); continue;
        }
        if (!(error instanceof ApiError || error instanceof DriveTransportError) || !error.retryable || attempts >= this.maxRetries) {
          entry.view.state = 'failed';
          entry.view.errorCode = error instanceof ApiError || error instanceof DriveTransportError ? error.code : 'UPLOAD_FAILED';
          this.emit(); return;
        }
        entry.view.state = 'retrying'; entry.view.attempts = ++attempts; this.emit();
        try { await this.wait(retryDelay(attempts - 1, this.options.random, error.retryAfterMs), signal); }
        catch { return; }
      }
    }
  }
}

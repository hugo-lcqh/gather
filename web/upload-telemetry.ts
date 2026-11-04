import type { ObservedUploadPhase, UploadProgressRequest, UploadProgressResponse } from '../shared/contracts';
import { ApiError } from './api';

export interface UploadTelemetryApi {
  reportUploadProgress(id: string, input: UploadProgressRequest, signal?: AbortSignal): Promise<UploadProgressResponse>;
}

/** Deliberately excludes File, filenames, sessions, URLs and credentials. */
export interface UploadTelemetrySample {
  uploadId: string;
  observedBytes: number;
  phase: ObservedUploadPhase;
}
interface Entry {
  latest: UploadTelemetrySample;
  sequence: number;
  lastSentAt: number;
  lastPhase?: ObservedUploadPhase;
  pending: boolean;
  stopped: boolean;
  controller?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
}
const PROGRESS_INTERVAL_MS = 2000;
const STATE_INTERVAL_MS = 500;
const MAX_ENTRIES = 200;
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Best-effort metadata only: one latest sample and one request per logical upload. */
export class UploadTelemetryReporter {
  private readonly entries = new Map<string, Entry>();
  private disposed = false;
  private retryAt = 0;

  constructor(private readonly api: UploadTelemetryApi, private readonly now: () => number = () => performance.now()) {}

  /** The snapshot is authoritative; omission releases timers, requests and metadata. */
  update(samples: readonly UploadTelemetrySample[]): void {
    if (this.disposed) return;
    const retained = new Set(samples.map(({ uploadId }) => uploadId));
    for (const [id, entry] of this.entries) {
      if (!retained.has(id)) { this.stop(entry); this.entries.delete(id); }
    }
    for (const sample of samples) {
      // Copy only allowed fields, even when callers pass structurally wider objects.
      const latest = { uploadId: sample.uploadId, observedBytes: sample.observedBytes, phase: sample.phase };
      let entry = this.entries.get(latest.uploadId);
      if (!entry) {
        if (this.entries.size >= MAX_ENTRIES) continue;
        entry = { latest, sequence: 0, lastSentAt: -Infinity, pending: true, stopped: false };
        this.entries.set(latest.uploadId, entry);
      } else if (entry.latest.phase !== latest.phase || entry.latest.observedBytes !== latest.observedBytes) {
        entry.latest = latest;
        entry.pending = true;
      }
      this.schedule(entry);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) this.stop(entry);
    this.entries.clear();
  }

  private stop(entry: Entry): void {
    entry.stopped = true;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.controller?.abort();
  }

  private schedule(entry: Entry): void {
    if (this.disposed || entry.stopped || entry.controller || !entry.pending) return;
    clearTimeout(entry.timer);
    const interval = entry.lastPhase !== entry.latest.phase ? STATE_INTERVAL_MS : PROGRESS_INTERVAL_MS;
    const deadline = Math.max(this.retryAt, entry.lastSentAt + interval);
    const delay = Math.max(0, deadline - this.now());
    // Timers cannot represent a delay above a signed 32-bit integer; recheck the deadline on wake.
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (this.now() < Math.max(this.retryAt, deadline)) { this.schedule(entry); return; }
      void this.send(entry);
    }, Math.min(delay, MAX_TIMER_MS));
  }

  private async send(entry: Entry): Promise<void> {
    if (this.disposed || entry.stopped || entry.controller || !entry.pending) return;
    if (entry.sequence >= Number.MAX_SAFE_INTEGER) { this.stop(entry); return; }
    const { uploadId, observedBytes, phase } = entry.latest;
    const body: UploadProgressRequest = { sequence: ++entry.sequence, observedBytes, phase };
    entry.pending = false;
    entry.lastSentAt = this.now();
    entry.lastPhase = phase;
    const controller = new AbortController();
    entry.controller = controller;
    try {
      // Neither synchronous throws nor rejected promises escape into the upload scheduler.
      await this.api.reportUploadProgress(uploadId, body, controller.signal);
    } catch (error) {
      if (this.disposed || entry.stopped || controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { this.dispose(); return; }
      if (error instanceof ApiError && error.status === 404) { this.stop(entry); return; }
      if (error instanceof ApiError && error.status === 429) {
        const delay = Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0;
        // The bucket is sender-scoped, so all entries honor its deadline, without a 60s clamp.
        this.retryAt = Math.max(this.retryAt, this.now() + Math.max(PROGRESS_INTERVAL_MS, delay));
      }
      // Drop the failed body; only the latest observation is eligible for a later attempt.
      entry.pending = true;
      entry.lastPhase = entry.latest.phase;
    } finally {
      entry.controller = undefined;
      this.schedule(entry);
    }
  }
}

import type { UploadItem, UploadState } from './upload-machine';

export type BatchStatus = 'empty' | 'running' | 'paused' | 'finished_success' | 'finished_with_issues';
export interface BatchCounts {
  succeeded: number;
  failed: number;
  cancelled: number;
  paused: number;
  queued: number;
  active: number;
}
export interface BatchMetrics {
  status: BatchStatus;
  counts: BatchCounts;
  totalFiles: number;
  totalBytes: number;
  progressBytes: number;
  verifiedBytes: number;
  percent: number;
  goodputBytesPerSecond: number;
  etaSeconds: number | null;
  verifyingOnly: boolean;
}
const activeStates: readonly UploadState[] = ['preparing', 'uploading', 'retrying', 'verifying'];
const boundedBytes = (bytes: number, size: number): number => Number.isFinite(bytes) ? Math.max(0, Math.min(size, bytes)) : 0;

/** Byte-weighted observed progress is separate from backend-verified completion. */
export function calculateBatchMetrics(items: readonly UploadItem[], goodputBytesPerSecond = 0): BatchMetrics {
  const counts: BatchCounts = { succeeded: 0, failed: 0, cancelled: 0, paused: 0, queued: 0, active: 0 };
  let totalBytes = 0;
  let progressBytes = 0;
  let verifiedBytes = 0;
  let remainingBytes = 0;
  for (const item of items) {
    const size = item.file.size;
    const progress = item.state === 'succeeded' ? size : boundedBytes(item.progressBytes, size);
    totalBytes += size;
    progressBytes += progress;
    if (item.state === 'succeeded') verifiedBytes += size;
    if (activeStates.includes(item.state)) counts.active++;
    else counts[item.state as keyof Omit<BatchCounts, 'active'>]++;
    if (activeStates.includes(item.state) || item.state === 'queued') remainingBytes += size - progress;
  }
  const pendingCancellation = items.some((item) => item.cancelPending);
  const allSucceeded = items.length > 0 && counts.succeeded === items.length;
  const status: BatchStatus = !items.length ? 'empty'
    : counts.active || counts.queued || pendingCancellation ? 'running'
      : counts.paused ? 'paused' : allSucceeded ? 'finished_success' : 'finished_with_issues';
  const verifyingOnly = counts.active > 0 && counts.queued === 0
    && items.filter((item) => activeStates.includes(item.state)).every((item) => item.state === 'verifying');
  const speed = counts.active && Number.isFinite(goodputBytesPerSecond) && goodputBytesPerSecond > 0 ? goodputBytesPerSecond : 0;
  const canEstimate = speed > 0 && !verifyingOnly && !counts.failed && !counts.cancelled && !counts.paused && !pendingCancellation;
  return {
    status, counts, totalFiles: items.length, totalBytes, progressBytes, verifiedBytes,
    percent: allSucceeded ? 100 : totalBytes > 0 ? Math.min(99, Math.floor(100 * progressBytes / totalBytes)) : 0,
    goodputBytesPerSecond: speed,
    etaSeconds: canEstimate ? Math.ceil(remainingBytes / speed) : null,
    verifyingOnly,
  };
}

interface Sample { at: number; bytes: number }

/**
 * Feed snapshots on change and on a UI timer (at most 4 Hz). Samples are retained
 * at 1-second intervals for a rolling 5-second rate; the clock is monotonic ms.
 * No timers or File references are retained here. Machine goodput counters exclude
 * query adjustments; the confirmedBytes fallback supports older snapshot producers.
 */
export class BatchMetricsTracker {
  private readonly highWater = new Map<string, number>();
  private samples: Sample[] = [];
  private bytes = 0;
  private lastProgressAt: number | null = null;
  private lastNow = -Infinity;

  constructor(private readonly now: () => number = () => performance.now()) {}

  reset(): void {
    this.highWater.clear();
    this.samples = [];
    this.bytes = 0;
    this.lastProgressAt = null;
    this.lastNow = -Infinity;
  }

  sample(items: readonly UploadItem[]): BatchMetrics {
    if (!items.length) { this.reset(); return calculateBatchMetrics(items); }
    const reading = this.now();
    if (!Number.isFinite(reading) || reading < this.lastNow) return calculateBatchMetrics(items);
    this.lastNow = reading;
    const ids = new Set(items.map((item) => item.id));
    for (const id of this.highWater.keys()) if (!ids.has(id)) this.highWater.delete(id);
    for (const item of items) {
      const confirmed = boundedBytes(item.goodputBytes ?? item.confirmedBytes, item.file.size);
      const previous = this.highWater.get(item.id);
      // Establish a baseline for newly observed entries rather than counting old bytes.
      if (previous !== undefined && confirmed > previous) {
        this.bytes += confirmed - previous;
        this.lastProgressAt = reading;
      }
      this.highWater.set(item.id, Math.max(previous ?? 0, confirmed));
    }
    if (!items.some((item) => activeStates.includes(item.state))) {
      this.samples = [{ at: reading, bytes: this.bytes }];
      this.lastProgressAt = null;
      return calculateBatchMetrics(items);
    }
    this.samples = this.samples.filter((sample) => sample.at >= reading - 5000);
    if (!this.samples.length || reading - this.samples[this.samples.length - 1].at >= 1000) {
      this.samples.push({ at: reading, bytes: this.bytes });
    }
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const fresh = this.lastProgressAt !== null && reading - this.lastProgressAt <= 3000;
    const speed = fresh && last.at > first.at ? (last.bytes - first.bytes) * 1000 / (last.at - first.at) : 0;
    return calculateBatchMetrics(items, speed);
  }
}

import { describe, expect, it } from 'vitest';
import { BatchMetricsTracker, calculateBatchMetrics } from '../web/batch-metrics';
import type { UploadItem, UploadState } from '../web/upload-machine';

function item(id: string, size = 1000, state: UploadState = 'uploading', progressBytes = 0, confirmedBytes = progressBytes): UploadItem {
  return { id, file: new File([new Uint8Array(size)], `${id}.mp4`, { type: 'video/mp4' }), name: id, state, progressBytes, confirmedBytes, percent: 0, attempts: 0 };
}

describe('byte-weighted batch summary', () => {
  it('returns safe empty metrics', () => {
    expect(calculateBatchMetrics([])).toEqual({
      status: 'empty', totalFiles: 0, totalBytes: 0, progressBytes: 0, verifiedBytes: 0, percent: 0,
      goodputBytesPerSecond: 0, etaSeconds: null, verifyingOnly: false,
      counts: { succeeded: 0, failed: 0, cancelled: 0, paused: 0, queued: 0, active: 0 },
    });
  });
  it('weights by file size, includes queued bytes in ETA, and only verifies succeeded bytes', () => {
    const metrics = calculateBatchMetrics([item('small', 100, 'succeeded'), item('large', 900, 'uploading', 450), item('queued', 1000, 'queued')], 100);
    expect(metrics).toMatchObject({ totalBytes: 2000, progressBytes: 550, verifiedBytes: 100, percent: 27, etaSeconds: 15 });
  });
  it('caps transfer at 99 until every file is backend verified', () => {
    expect(calculateBatchMetrics([item('one', 100, 'verifying', 100)], 100)).toMatchObject({ percent: 99, verifyingOnly: true, etaSeconds: null });
    expect(calculateBatchMetrics([item('one', 100, 'succeeded')])).toMatchObject({ percent: 100, verifiedBytes: 100, status: 'finished_success' });
    expect(calculateBatchMetrics([item('one', 100, 'failed', 100)])).toMatchObject({ percent: 99, status: 'finished_with_issues' });
  });
  it('partitions all states without counting cancellations as failures', () => {
    const states: UploadState[] = ['succeeded', 'failed', 'cancelled', 'paused', 'queued', 'preparing', 'uploading', 'retrying', 'verifying'];
    expect(calculateBatchMetrics(states.map((state) => item(state, 100, state))).counts)
      .toEqual({ succeeded: 1, failed: 1, cancelled: 1, paused: 1, queued: 1, active: 4 });
  });
  it.each(['failed', 'cancelled', 'paused'] as const)('withholds ETA when %s needs intervention', (state) => {
    expect(calculateBatchMetrics([item('active'), item('blocked', 100, state, 20)], 50).etaSeconds).toBeNull();
  });
  it('distinguishes paused, terminal issues and cancellation still pending', () => {
    expect(calculateBatchMetrics([item('one', 100, 'paused')]).status).toBe('paused');
    expect(calculateBatchMetrics([item('one', 100, 'cancelled')]).status).toBe('finished_with_issues');
    expect(calculateBatchMetrics([{ ...item('one', 100, 'cancelled'), cancelPending: true }]).status).toBe('running');
  });
  it('clamps invalid progress and speed, and allows retry rollback and additions to reduce progress', () => {
    expect(calculateBatchMetrics([item('one', 100, 'uploading', 200), item('two', 100, 'queued', -10)], Infinity))
      .toMatchObject({ percent: 50, progressBytes: 100, goodputBytesPerSecond: 0, etaSeconds: null });
    expect(calculateBatchMetrics([item('one', 100, 'uploading', NaN)], NaN).percent).toBe(0);
    expect(calculateBatchMetrics([item('one', 100, 'uploading', 80)]).percent).toBe(80);
    expect(calculateBatchMetrics([item('one', 100, 'retrying', 20)]).percent).toBe(20);
    expect(calculateBatchMetrics([item('one', 100, 'uploading', 80), item('new', 100, 'queued')]).percent).toBe(40);
  });
});

describe('rolling confirmed-byte goodput', () => {
  function fixture() {
    let now = 0;
    const tracker = new BatchMetricsTracker(() => now);
    return { tracker, at: (time: number, items: UploadItem[]) => { now = time; return tracker.sample(items); } };
  }
  it('requires two one-second samples and ignores optimistic XHR progress', () => {
    const { at } = fixture();
    expect(at(0, [item('one')]).goodputBytesPerSecond).toBe(0);
    expect(at(250, [item('one', 1000, 'uploading', 900, 100)]).goodputBytesPerSecond).toBe(0);
    expect(at(1000, [item('one', 1000, 'uploading', 900, 100)])).toMatchObject({ goodputBytesPerSecond: 100, etaSeconds: 1 });
  });
  it('sums concurrent unique acknowledged deltas and rounds ETA up', () => {
    const { at } = fixture();
    at(0, [item('a'), item('b')]);
    expect(at(1000, [item('a', 1000, 'uploading', 100), item('b', 1000, 'uploading', 200)]))
      .toMatchObject({ goodputBytesPerSecond: 300, etaSeconds: 6 });
  });
  it('uses the machine goodput counter rather than probe offset increases', () => {
    const { at } = fixture();
    at(0, [{ ...item('one'), goodputBytes: 0 }]);
    expect(at(1000, [{ ...item('one', 1000, 'uploading', 600), goodputBytes: 0 }]).goodputBytesPerSecond).toBe(0);
    expect(at(2000, [{ ...item('one', 1000, 'uploading', 800), goodputBytes: 200 }]).goodputBytesPerSecond).toBe(100);
  });
  it('does not count negative deltas or retransmitted bytes twice', () => {
    const { at } = fixture();
    at(0, [item('one')]);
    expect(at(1000, [item('one', 1000, 'uploading', 400)]).goodputBytesPerSecond).toBe(400);
    expect(at(2000, [item('one', 1000, 'retrying', 100)]).goodputBytesPerSecond).toBe(200);
    expect(at(3000, [item('one', 1000, 'uploading', 400)]).goodputBytesPerSecond).toBeCloseTo(400 / 3);
    expect(at(4000, [item('one', 1000, 'uploading', 500)]).goodputBytesPerSecond).toBe(125);
  });
  it('expires rate after three seconds without new goodput and uses only the last five seconds', () => {
    const { at } = fixture();
    at(0, [item('one', 10000)]);
    at(1000, [item('one', 10000, 'uploading', 1000)]);
    expect(at(4001, [item('one', 10000, 'uploading', 1000)])).toMatchObject({ goodputBytesPerSecond: 0, etaSeconds: null });
    at(5000, [item('one', 10000, 'uploading', 1000)]);
    expect(at(6000, [item('one', 10000, 'uploading', 1500)]).goodputBytesPerSecond).toBe(100);
    expect(at(20000, [item('one', 10000, 'uploading', 2000)]).goodputBytesPerSecond).toBe(0);
  });
  it('zeros inactive batches, resets on clear, and excludes preexisting bytes of newly observed entries', () => {
    const { at } = fixture();
    at(0, [item('one')]);
    at(1000, [item('one', 1000, 'uploading', 100)]);
    expect(at(2000, [item('one', 1000, 'paused', 100)]).goodputBytesPerSecond).toBe(0);
    expect(at(3000, [item('one', 1000, 'uploading', 100)]).goodputBytesPerSecond).toBe(0);
    expect(at(4000, []).status).toBe('empty');
    expect(at(5000, [item('new', 1000, 'uploading', 500)]).goodputBytesPerSecond).toBe(0);
    expect(at(6000, [item('new', 1000, 'uploading', 600)]).goodputBytesPerSecond).toBe(100);
    expect(at(7000, [item('new', 1000, 'succeeded')]).goodputBytesPerSecond).toBe(0);
  });
  it('handles repeated or invalid clock readings without NaN or Infinity', () => {
    const { at } = fixture();
    at(0, [item('one')]);
    expect(at(0, [item('one', 1000, 'uploading', 100)]).goodputBytesPerSecond).toBe(0);
    expect(at(-1, [item('one')]).goodputBytesPerSecond).toBe(0);
    expect(at(NaN, [item('one')]).goodputBytesPerSecond).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../web/api';
import type { UploadApi } from '../web/api';
import { UploadMachine } from '../web/upload-machine';
import { UploadTelemetryReporter } from '../web/upload-telemetry';
import type { UploadTelemetryApi, UploadTelemetrySample } from '../web/upload-telemetry';
import type { ChunkRequest, DriveResult } from '../web/drive-transport';
import { CHUNK_ALIGNMENT } from '../web/drive-transport';

const accepted = { accepted: true, receivedAt: '2026-11-04T00:00:00.000Z' };
const sample = (observedBytes = 0, phase: UploadTelemetrySample['phase'] = 'uploading', uploadId = 'logical-1'): UploadTelemetrySample => ({ uploadId, observedBytes, phase });
function fixture() {
  const reportUploadProgress = vi.fn<UploadTelemetryApi['reportUploadProgress']>().mockResolvedValue(accepted);
  const reporter = new UploadTelemetryReporter({ reportUploadProgress }, Date.now);
  return { reportUploadProgress, reporter };
}
async function flush(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve(); }

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('coalesced upload telemetry', () => {
  it('copies only allowlisted fields, coalesces progress at 2s and keeps increasing sequence after rollback', async () => {
    const { reporter, reportUploadProgress } = fixture();
    reporter.update([{ ...sample(), uploadUrl: 'secret-capability', file: 'private-file', csrfToken: 'secret-token' } as UploadTelemetrySample]);
    await vi.advanceTimersByTimeAsync(0);
    expect(reportUploadProgress.mock.calls[0][1]).toEqual({ sequence: 1, observedBytes: 0, phase: 'uploading' });
    for (let bytes = 1; bytes <= 100; bytes++) reporter.update([sample(bytes)]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(reportUploadProgress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reportUploadProgress.mock.calls[1][1]).toEqual({ sequence: 2, observedBytes: 100, phase: 'uploading' });
    reporter.update([sample(10, 'retrying')]);
    await vi.advanceTimersByTimeAsync(500);
    reporter.update([sample(20, 'uploading')]);
    await vi.advanceTimersByTimeAsync(500);
    expect(reportUploadProgress.mock.calls.map(([, body]) => body.sequence)).toEqual([1, 2, 3, 4]);
    expect(reportUploadProgress.mock.calls[2][1].observedBytes).toBe(10);
    expect(JSON.stringify(reportUploadProgress.mock.calls)).not.toMatch(/secret|private-file|uploadUrl|csrfToken/);
    reporter.dispose();
  });

  it('never sends state changes more frequently than 500ms and drops intermediate states', async () => {
    const { reporter, reportUploadProgress } = fixture();
    reporter.update([sample()]); await vi.advanceTimersByTimeAsync(0);
    reporter.update([sample(2, 'paused')]);
    await vi.advanceTimersByTimeAsync(200);
    reporter.update([sample(3, 'retrying')]);
    await vi.advanceTimersByTimeAsync(299);
    expect(reportUploadProgress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reportUploadProgress.mock.calls[1][1]).toEqual({ sequence: 2, observedBytes: 3, phase: 'retrying' });
    reporter.dispose();
  });

  it('allows only one request in flight per file and retains only the latest update', async () => {
    const { reporter, reportUploadProgress } = fixture();
    let resolve!: (value: typeof accepted) => void;
    reportUploadProgress.mockImplementationOnce(() => new Promise((yes) => { resolve = yes; }));
    reporter.update([sample()]); await vi.advanceTimersByTimeAsync(0);
    for (let bytes = 1; bytes <= 1000; bytes++) reporter.update([sample(bytes)]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reportUploadProgress).toHaveBeenCalledTimes(1);
    resolve(accepted); await flush(); await vi.advanceTimersByTimeAsync(0);
    expect(reportUploadProgress).toHaveBeenCalledTimes(2);
    expect(reportUploadProgress.mock.calls[1][1].observedBytes).toBe(1000);
    reporter.dispose();
  });

  it('swallows synchronous/network failures and later sends latest rather than the failed body', async () => {
    const { reporter, reportUploadProgress } = fixture();
    reportUploadProgress.mockImplementationOnce(() => { throw new Error('offline'); });
    reporter.update([sample(1)]); await vi.advanceTimersByTimeAsync(0);
    reporter.update([sample(9)]); await vi.advanceTimersByTimeAsync(2000);
    expect(reportUploadProgress.mock.calls.map(([, body]) => body.observedBytes)).toEqual([1, 9]);
    reporter.dispose();
  });

  it('honors sender-wide 429 deadlines longer than 60 seconds, including new entries', async () => {
    const { reporter, reportUploadProgress } = fixture();
    reportUploadProgress.mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 429, true, 120_000));
    reporter.update([sample()]); await vi.advanceTimersByTimeAsync(0);
    reporter.update([sample(5, 'paused'), sample(3, 'uploading', 'logical-2')]);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(reportUploadProgress).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reportUploadProgress).toHaveBeenCalledTimes(3);
    reporter.dispose();
  });

  it.each([401, 404])('stops unauthorized telemetry on %i without resurrecting the entry', async (status) => {
    const { reporter, reportUploadProgress } = fixture();
    reportUploadProgress.mockRejectedValueOnce(new ApiError('INVALID_REQUEST', status, false));
    reporter.update([sample()]); await vi.advanceTimersByTimeAsync(0);
    reporter.update([sample(10), sample(1, 'uploading', 'logical-2')]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reportUploadProgress).toHaveBeenCalledTimes(status === 401 ? 1 : 2);
    reporter.dispose();
  });

  it('dispose aborts pending requests, drops timers and ignores late settlements', async () => {
    const { reporter, reportUploadProgress } = fixture();
    let reject!: (reason: unknown) => void;
    reportUploadProgress.mockImplementationOnce(() => new Promise((_yes, no) => { reject = no; }));
    reporter.update([sample()]); await vi.advanceTimersByTimeAsync(0);
    const signal = reportUploadProgress.mock.calls[0][2]!;
    reporter.update([sample(5), sample(1, 'paused', 'logical-2')]);
    reporter.dispose(); reporter.dispose();
    expect(signal.aborted).toBe(true);
    reject(new Error('late error')); await flush();
    reporter.update([sample(9)]); await vi.advanceTimersByTimeAsync(10_000);
    expect(reportUploadProgress).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds entry storage and releases removed snapshots', async () => {
    const { reporter, reportUploadProgress } = fixture();
    reporter.update(Array.from({ length: 300 }, (_, index) => sample(0, 'paused', `logical-${index}`)));
    await vi.advanceTimersByTimeAsync(0);
    expect(reportUploadProgress).toHaveBeenCalledTimes(200);
    reporter.update([]);
    reporter.update([sample(1, 'uploading', 'new-batch')]); await vi.advanceTimersByTimeAsync(0);
    expect(reportUploadProgress).toHaveBeenCalledTimes(201);
    reporter.dispose();
  });
});

function machineFixture(reportUploadProgress: UploadTelemetryApi['reportUploadProgress']) {
  let chunk!: ChunkRequest;
  let finish!: (value: DriveResult) => void;
  const api: UploadApi = {
    create: vi.fn(async () => ({ id: 'logical-1', state: 'ready' as const, uploadUrl: 'https://www.googleapis.com/upload?upload_id=secret', chunkSizeBytes: CHUNK_ALIGNMENT, leaseExpiresAt: '2099-01-01T00:00:00.000Z' })),
    session: vi.fn(), get: vi.fn(), cancel: vi.fn(),
    complete: vi.fn(async () => ({ id: 'logical-1', state: 'completed' as const, name: 'private.mp4', mimeType: 'video/mp4' as const, sizeBytes: 10, googleOffset: 10, createdAt: '', completedAt: '', lastErrorCode: null })),
  };
  const machine = new UploadMachine({ api, telemetry: { reportUploadProgress }, transport: {
    query: vi.fn(),
    putChunk: (request) => { chunk = request; return new Promise((resolve) => { finish = resolve; }); },
  } });
  machine.enqueue([new File([new Uint8Array(10)], 'private.mp4', { type: 'video/mp4' })]);
  return { machine, api, chunk: () => chunk, finish: () => finish({ complete: true, offset: 10 }) };
}

describe('upload machine telemetry integration', () => {
  it('reports safe progress and completes successfully despite reporter failure', async () => {
    const report = vi.fn<UploadTelemetryApi['reportUploadProgress']>().mockRejectedValue(new Error('offline'));
    const { machine, api, chunk, finish } = machineFixture(report);
    await flush(); chunk().onProgress?.(7); await vi.advanceTimersByTimeAsync(0);
    expect(report.mock.calls[0][1]).toEqual({ sequence: 1, observedBytes: 7, phase: 'uploading' });
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/secret|private.mp4|uploadUrl/);
    finish(); await flush(); await vi.advanceTimersByTimeAsync(10_000);
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'succeeded', percent: 100 });
    expect(api.complete).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
    machine.dispose();
  });

  it('finishes verification without waiting for telemetry and never reports client completion', async () => {
    const report = vi.fn<UploadTelemetryApi['reportUploadProgress']>(() => new Promise(() => {}));
    const { machine, api, finish } = machineFixture(report);
    await flush(); await vi.advanceTimersByTimeAsync(0);
    finish(); await flush();
    expect(api.complete).toHaveBeenCalledOnce();
    expect(machine.getSnapshot()[0].state).toBe('succeeded');
    expect(report.mock.calls[0][2]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0][1].phase).toBe('uploading');
    machine.dispose();
  });

  it('does not wait for telemetry and aborts pending telemetry on machine disposal', async () => {
    const report = vi.fn<UploadTelemetryApi['reportUploadProgress']>(() => new Promise(() => {}));
    const { machine, chunk } = machineFixture(report);
    await flush(); await vi.advanceTimersByTimeAsync(0);
    expect(machine.getSnapshot()[0].state).toBe('uploading');
    machine.dispose();
    expect(report.mock.calls[0][2]?.aborted).toBe(true);
    expect(chunk().signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(report).toHaveBeenCalledOnce();
  });
});

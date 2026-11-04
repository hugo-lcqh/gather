import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TELEMETRY_TTL_MS, UploadTelemetryStore } from '../server/upload-telemetry.js';
import type { TelemetryUpload } from '../server/upload-telemetry.js';
import { CHUNK_ALIGNMENT, XhrDriveTransport, retryAfterMs } from '../web/drive-transport';
import { UploadMachine } from '../web/upload-machine';
import type { UploadApi } from '../web/api';
import type { UploadSessionResponse } from '../shared/contracts';

const now = Date.parse('2026-01-01T00:00:00.000Z');
const upload = (): TelemetryUpload => ({ id: randomUUID(), sender_id: randomUUID(), status: 'ready', file_size: 100 });
const sample = { sequence: 10, observedBytes: 50, phase: 'uploading' };

// Drive responses are fixtures, not requests to Google or a live CORS check.
class RateLimitedXhr {
  status = 429;
  responseURL = '';
  upload = { onprogress: null };
  onload: (() => void) | null = null;
  open(): void {}
  setRequestHeader(): void {}
  getResponseHeader(name: string): string | null { return name === 'Retry-After' ? '120' : null; }
  send(): void { queueMicrotask(() => this.onload?.()); }
  abort(): void {}
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

afterEach(() => { vi.useRealTimers(); });

describe('v2 security regressions', () => {
  it('ships both migrations in the Docker runtime, not just in the build stage', () => {
    const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
    const runtime = dockerfile.split(/^FROM .* AS runtime\s*$/mu)[1];
    expect(runtime).toBeDefined();
    for (const name of ['schema.sql', 'schema-v2.sql']) {
      expect(runtime).toContain(`COPY --from=build /app/server/${name} ./server/${name}`);
      expect(readFileSync(new URL(`../server/${name}`, import.meta.url), 'utf8')).not.toBe('');
    }
  });

  it('preserves long delta/date Retry-After values and rejects unusable delays', () => {
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs('86400', now)).toBe(86_400_000);
    expect(retryAfterMs(new Date(now + 180_000).toUTCString(), now)).toBe(180_000);
    for (const value of [null, '', 'invalid', '-1', '1e309', new Date(now - 1000).toUTCString()]) {
      expect(retryAfterMs(value, now)).toBe(0);
    }
  });

  it('passes the real XHR deadline to the machine without early resume or spending retries', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(now);
    const session: UploadSessionResponse = {
      id: randomUUID(), state: 'ready', chunkSizeBytes: CHUNK_ALIGNMENT,
      uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture',
      leaseExpiresAt: new Date(now + 600_000).toISOString(),
    };
    const api: UploadApi = {
      create: vi.fn().mockResolvedValue(session),
      session: vi.fn().mockResolvedValue(session),
      get: vi.fn(),
      complete: vi.fn().mockResolvedValue({ state: 'completed' }),
      cancel: vi.fn(),
    };
    let requests = 0;
    const transport = new XhrDriveTransport(() => {
      const xhr = new RateLimitedXhr();
      if (++requests > 1) xhr.status = 200;
      return xhr as unknown as XMLHttpRequest;
    });
    const machine = new UploadMachine({ api, transport, maxRetries: 0 });
    try {
      const [id] = machine.enqueue([new File(['fixture'], 'fixture.png', { type: 'image/png' })]);
      await flush();
      expect(machine.getSnapshot()[0]).toMatchObject({ state: 'paused', retryAt: now + 120_000, attempts: 0 });
      await vi.advanceTimersByTimeAsync(60_000);
      machine.resume(id);
      await flush();
      expect(requests).toBe(1);
      expect(machine.getSnapshot()[0].state).toBe('paused');
      await vi.advanceTimersByTimeAsync(59_999);
      machine.resume(id);
      expect(requests).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(machine.getSnapshot()[0]).toMatchObject({ state: 'succeeded', attempts: 0 });
      expect(requests).toBe(2); // Resume reconciles through a probe before any PUT.
      expect(api.create).toHaveBeenCalledOnce();
      expect(api.complete).toHaveBeenCalledOnce();
    } finally { machine.dispose(); }
  });

  it.each(['failed', 'cancelled'])('retains a hidden %s watermark and rejects old/equal samples', (phase) => {
    const store = new UploadTelemetryStore();
    const current = upload();
    expect(store.record(current, sample).accepted).toBe(true);
    expect(store.record(current, { ...sample, sequence: 20, phase }).accepted).toBe(true);
    expect(store.get(current)).toBeNull();
    for (const sequence of [0, 10, 19, 20]) {
      expect(store.record(current, { ...sample, sequence }).accepted).toBe(false);
      expect(store.get(current)).toBeNull();
    }
    expect(store.record({ ...current, sender_id: randomUUID() }, { ...sample, sequence: 21 }).accepted).toBe(false);
    expect(current.status).toBe('ready');
    expect(store.record(current, { ...sample, sequence: 21, phase: 'retrying' }).accepted).toBe(true);
    expect(store.get(current)).toMatchObject({ bytes: 50, phase: 'retrying' });
  });

  it('bounds tombstones by capacity and TTL without letting replays refresh expiry', () => {
    let time = now;
    const store = new UploadTelemetryStore({ clock: () => time, maxEntries: 1 });
    const current = upload();
    const other = upload();
    expect(store.record(current, { ...sample, phase: 'failed' }).accepted).toBe(true);
    expect(store.record(other, { ...sample, phase: 'cancelled' }).accepted).toBe(false);
    expect(store.record(other, sample).accepted).toBe(false);
    time += 1000;
    expect(store.record(current, { ...sample, sequence: 11, phase: 'cancelled' }).accepted).toBe(true);
    time += TELEMETRY_TTL_MS - 1;
    expect(store.record(current, sample).accepted).toBe(false);
    expect(store.record(other, sample).accepted).toBe(false);
    time++;
    expect(store.get(current)).toBeNull();
    expect(store.record(other, sample).accepted).toBe(true);
  });
});

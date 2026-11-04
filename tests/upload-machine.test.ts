import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from '../web/api';
import type { UploadApi } from '../web/api';
import { UploadMachine, abortableWait, retryDelay } from '../web/upload-machine';
import { CHUNK_ALIGNMENT, DriveTransportError } from '../web/drive-transport';
import type { ChunkRequest, DriveResult, DriveTransport } from '../web/drive-transport';
import type { UploadDto, UploadSessionResponse } from '../shared/contracts';

const session: UploadSessionResponse = { id: 'logical-1', state: 'ready', uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture', chunkSizeBytes: CHUNK_ALIGNMENT, leaseExpiresAt: '2099-01-01T00:00:00.000Z' };
const completed: UploadDto = { id: session.id, state: 'completed', name: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: 10, googleOffset: 10, createdAt: '', completedAt: '', lastErrorCode: null };
const makeFile = (size = 10, name = 'clip.mp4'): File => new File([new Uint8Array(size)], name, { type: 'video/mp4' });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve(); }
function fixture(overrides: Partial<UploadApi> = {}, transportOverrides: Partial<DriveTransport> = {}) {
  const api = {
    create: vi.fn<UploadApi['create']>().mockResolvedValue(session),
    session: vi.fn<UploadApi['session']>().mockResolvedValue(session),
    get: vi.fn<UploadApi['get']>().mockResolvedValue(completed),
    complete: vi.fn<UploadApi['complete']>().mockResolvedValue(completed),
    cancel: vi.fn<UploadApi['cancel']>().mockResolvedValue({ id: session.id, state: 'cancelled', upstreamRevoked: false }),
    ...overrides,
  };
  const transport = {
    query: vi.fn<DriveTransport['query']>().mockResolvedValue({ complete: false, offset: 0 }),
    putChunk: vi.fn<DriveTransport['putChunk']>().mockImplementation(async ({ total }) => ({ complete: true, offset: total })),
    ...transportOverrides,
  };
  let sequence = 0;
  const wait = vi.fn(async () => {});
  const machine = new UploadMachine({ api, transport, wait, random: () => 0.5, createId: () => `key-${++sequence}` });
  return { api, transport, machine, wait };
}

describe('same-tab upload queue', () => {
  it('only reaches 100% after backend verification, never exposes a capability in snapshots', async () => {
    const verification = deferred<UploadDto>();
    const { machine, transport } = fixture({ complete: () => verification.promise });
    machine.enqueue([makeFile()]); await flush();
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'verifying', percent: 99 });
    expect(JSON.stringify(machine.getSnapshot())).not.toContain('upload_id');
    expect(transport.putChunk).toHaveBeenCalledOnce();
    verification.resolve(completed); await flush();
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'succeeded', percent: 100 });
  });
  it('defaults to three pipelines while partial failure leaves other files independent', async () => {
    const chunks: ReturnType<typeof deferred<DriveResult>>[] = [];
    const { machine } = fixture({}, { putChunk: () => { const chunk = deferred<DriveResult>(); chunks.push(chunk); return chunk.promise; } });
    machine.enqueue([makeFile(), makeFile(), makeFile(), makeFile()]); await flush();
    expect(machine.getConcurrency()).toBe(3);
    expect(chunks).toHaveLength(3);
    expect(machine.getSnapshot().map((item) => item.state)).toEqual(['uploading', 'uploading', 'uploading', 'queued']);
    chunks[0].reject(new ApiError('DRIVE_QUOTA_EXCEEDED', 403, false)); await flush();
    expect(chunks).toHaveLength(4);
    for (const chunk of chunks.slice(1)) chunk.resolve({ complete: true, offset: 10 });
    await flush();
    expect(machine.getSnapshot().map((item) => item.state)).toEqual(['failed', 'succeeded', 'succeeded', 'succeeded']);
  });
  it.each([1, 2, 3, 4])('bounds parallel pipelines at concurrency %i', async (concurrency) => {
    const { machine, transport } = fixture({}, { putChunk: vi.fn(() => new Promise<DriveResult>(() => {})) });
    machine.setConcurrency(concurrency);
    machine.enqueue(Array.from({ length: 5 }, () => makeFile())); await flush();
    expect(transport.putChunk).toHaveBeenCalledTimes(concurrency);
    expect(machine.getSnapshot().filter((item) => item.state === 'queued')).toHaveLength(5 - concurrency);
    machine.dispose();
  });
  it('changes concurrency without aborting existing requests or starting duplicate workers', async () => {
    const requests: ChunkRequest[] = [];
    const chunks: ReturnType<typeof deferred<DriveResult>>[] = [];
    const { machine } = fixture({}, { putChunk: (request) => {
      requests.push(request); const chunk = deferred<DriveResult>(); chunks.push(chunk); return chunk.promise;
    } });
    machine.enqueue(Array.from({ length: 6 }, () => makeFile())); await flush();
    machine.setConcurrency(1);
    expect(requests.every((request) => !request.signal?.aborted)).toBe(true);
    chunks[0].resolve({ complete: true, offset: 10 }); await flush();
    chunks[1].resolve({ complete: true, offset: 10 }); await flush();
    expect(chunks).toHaveLength(3);
    chunks[2].resolve({ complete: true, offset: 10 }); await flush();
    expect(chunks).toHaveLength(4);
    machine.setConcurrency(4); await flush();
    expect(chunks).toHaveLength(6);
    for (const chunk of chunks.slice(3)) chunk.resolve({ complete: true, offset: 10 });
    await flush();
    expect(machine.getSnapshot().every((item) => item.state === 'succeeded')).toBe(true);
  });
  it('keeps slots occupied through preparation, backoff and verification', async () => {
    const creation = deferred<UploadSessionResponse>();
    const verification = deferred<UploadDto>();
    const backoff = deferred<void>();
    const { api, transport } = fixture({ create: vi.fn(() => creation.promise), complete: () => verification.promise }, {
      putChunk: vi.fn<DriveTransport['putChunk']>().mockRejectedValueOnce(new DriveTransportError('NETWORK', 0, true))
        .mockResolvedValue({ offset: 10, complete: true }),
    });
    const machine = new UploadMachine({ api, transport, concurrency: 1, wait: () => backoff.promise });
    machine.enqueue([makeFile(), makeFile()]); await flush();
    expect(api.create).toHaveBeenCalledOnce();
    creation.resolve(session); await flush();
    expect(machine.getSnapshot().map((item) => item.state)).toEqual(['retrying', 'queued']);
    backoff.resolve(); await flush();
    expect(machine.getSnapshot().map((item) => item.state)).toEqual(['verifying', 'queued']);
    verification.resolve(completed); await flush();
    expect(api.create).toHaveBeenCalledTimes(2);
  });
  it('does not reenter the scheduler when a subscriber changes concurrency', async () => {
    const { machine, transport } = fixture();
    let changed = false;
    machine.subscribe(() => {
      if (!changed && machine.getSnapshot().some((item) => item.state === 'preparing')) {
        changed = true; machine.setConcurrency(1);
      }
    });
    machine.enqueue([makeFile(), makeFile()]); await flush();
    expect(transport.putChunk).toHaveBeenCalledTimes(2);
    expect(machine.getSnapshot().every((item) => item.state === 'succeeded')).toBe(true);
  });
  it('retries uncertain chunks by querying the acknowledged offset, not optimistic progress', async () => {
    const offsets: number[] = [];
    const { machine, transport, wait } = fixture({}, {
      query: vi.fn(async () => ({ complete: false, offset: 4 })),
      putChunk: vi.fn(async (request: ChunkRequest) => {
        offsets.push(request.offset); request.onProgress?.(6);
        if (offsets.length === 1) throw new DriveTransportError('TIMEOUT', 0, true);
        return { complete: true, offset: 10 };
      }),
    });
    machine.enqueue([makeFile()]); await flush();
    expect(offsets).toEqual([0, 4]); expect(transport.query).toHaveBeenCalledOnce();
    expect(machine.getSnapshot()[0].goodputBytes).toBe(6);
    expect(wait).toHaveBeenCalledWith(500, expect.any(AbortSignal));
    expect(machine.getSnapshot()[0].state).toBe('succeeded');
  });
  it('lost final response probes completion and never resends or creates a second upload', async () => {
    const { machine, api, transport } = fixture({}, {
      putChunk: vi.fn(async () => { throw new DriveTransportError('NETWORK', 0, true); }),
      query: vi.fn(async () => ({ complete: true, offset: 10 })),
    });
    machine.enqueue([makeFile()]); await flush();
    expect(api.create).toHaveBeenCalledOnce(); expect(transport.putChunk).toHaveBeenCalledOnce(); expect(api.complete).toHaveBeenCalledOnce();
    expect(machine.getSnapshot()[0].state).toBe('succeeded');
  });
  it('pause aborts a chunk; immediate resume waits for the old worker and queries status', async () => {
    let calls = 0;
    const { machine, transport } = fixture({}, {
      putChunk: vi.fn((request) => {
        if (++calls > 1) return Promise.resolve({ complete: true, offset: 10 });
        return new Promise<DriveResult>((_resolve, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
      }),
    });
    const [id] = machine.enqueue([makeFile()]); await flush();
    machine.pause(id); expect(machine.getSnapshot()[0].state).toBe('paused'); machine.resume(id); await flush();
    expect(transport.query).toHaveBeenCalledOnce(); expect(calls).toBe(2); expect(machine.getSnapshot()[0].state).toBe('succeeded');
  });
  it('pause during preparation retains the logical ID and never issues media until resumed', async () => {
    const creation = deferred<UploadSessionResponse>();
    const { machine, api, transport } = fixture({ create: vi.fn(() => creation.promise) });
    const [id] = machine.enqueue([makeFile()]); machine.pause(id);
    creation.resolve(session); await flush();
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'paused', uploadId: session.id });
    expect(transport.putChunk).not.toHaveBeenCalled(); machine.resume(id); await flush();
    expect(api.create).toHaveBeenCalledOnce(); expect(api.session).toHaveBeenCalledOnce(); expect(transport.query).toHaveBeenCalledOnce();
  });
  it('cancel during creation waits for the ID and tells the backend, without claiming upstream revoke', async () => {
    const creation = deferred<UploadSessionResponse>();
    const { machine, api, transport } = fixture({ create: vi.fn(() => creation.promise) });
    const [id] = machine.enqueue([makeFile()]); const cancellation = machine.cancel(id);
    creation.resolve(session); await cancellation;
    expect(api.cancel).toHaveBeenCalledWith(session.id); expect(transport.putChunk).not.toHaveBeenCalled();
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'cancelled', cancelPending: false, upstreamRevoked: false });
  });
  it('cancel after a lost create response recovers the same logical ID before releasing it', async () => {
    const create = vi.fn<UploadApi['create']>().mockRejectedValueOnce(new ApiError('DRIVE_UNAVAILABLE', 0, true)).mockResolvedValue(session);
    const { api, transport } = fixture({ create });
    const machine = new UploadMachine({ api, transport, maxRetries: 0, createId: () => 'stable-key' });
    const [id] = machine.enqueue([makeFile()]); await flush();
    await machine.cancel(id);
    expect(create.mock.calls.map((call) => call[1])).toEqual(['stable-key', 'stable-key']);
    expect(api.cancel).toHaveBeenCalledWith(session.id);
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'cancelled', cancelPending: false });
  });
  it('sequential chunks use acknowledged boundaries and do not read the file into memory', async () => {
    const offsets: number[] = [];
    const { machine } = fixture({}, { putChunk: async (request) => {
      offsets.push(request.offset);
      const offset = Math.min(request.total, request.offset + request.chunkSize);
      return { offset, complete: offset === request.total };
    } });
    const file = makeFile(CHUNK_ALIGNMENT * 2 + 7);
    const read = vi.spyOn(file, 'arrayBuffer');
    machine.enqueue([file]); await flush();
    expect(offsets).toEqual([0, CHUNK_ALIGNMENT, CHUNK_ALIGNMENT * 2]);
    expect(read).not.toHaveBeenCalled(); expect(machine.getSnapshot()[0].state).toBe('succeeded');
  });
  it('cancel/complete race reconciles a completed file instead of deleting it', async () => {
    const verification = deferred<UploadDto>();
    const { machine, api } = fixture({ complete: () => verification.promise, cancel: vi.fn(async () => { throw new ApiError('CONFLICT', 409, false); }) });
    const [id] = machine.enqueue([makeFile()]); await flush();
    const cancellation = machine.cancel(id); verification.resolve(completed); await cancellation;
    expect(api.get).toHaveBeenCalledWith(session.id); expect(machine.getSnapshot()[0]).toMatchObject({ state: 'succeeded', percent: 100 });
    await machine.cancel(id); expect(api.cancel).toHaveBeenCalledOnce();
  });
  it.each([401, 403, 404, 410])('reconciles session HTTP %i with the original backend ID', async (status) => {
    const { machine, api } = fixture({}, { putChunk: async () => { throw new DriveTransportError('HTTP', status, false, 0, true); } });
    machine.enqueue([makeFile()]); await flush();
    expect(api.complete).toHaveBeenCalledWith(session.id, expect.any(AbortSignal)); expect(api.create).toHaveBeenCalledOnce();
    expect(machine.getSnapshot()[0].state).toBe('succeeded');
  });
  it('stops retry storms after eight retries and manual retry preserves the original idempotency key', async () => {
    const create = vi.fn<UploadApi['create']>().mockRejectedValue(new ApiError('DRIVE_UNAVAILABLE', 503, true));
    const { machine, wait } = fixture({ create }); const [id] = machine.enqueue([makeFile()]); await flush(); await flush();
    expect(create).toHaveBeenCalledTimes(9); expect(wait).toHaveBeenCalledTimes(8);
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'failed', attempts: 8 });
    create.mockResolvedValue(session); machine.retry(id); await flush();
    expect(new Set(create.mock.calls.map((call) => call[1])).size).toBe(1);
    expect(machine.getSnapshot()[0].state).toBe('succeeded');
  });
  it('does not automatically retry authentication or quota errors', async () => {
    const { machine, api, wait } = fixture({ create: vi.fn(async () => { throw new ApiError('AUTH_REQUIRED', 401, false); }) });
    machine.enqueue([makeFile()]); await flush();
    expect(api.create).toHaveBeenCalledOnce(); expect(wait).not.toHaveBeenCalled(); expect(machine.getSnapshot()[0].errorCode).toBe('AUTH_REQUIRED');
  });
  it('polls pending creation without reallocating, and polls verification without retransmitting', async () => {
    const create = vi.fn<UploadApi['create']>().mockResolvedValue({ id: session.id, state: 'initiating', retryAfterMs: 1234 });
    const complete = vi.fn<UploadApi['complete']>().mockResolvedValueOnce({ id: session.id, state: 'verifying', retryAfterMs: 2000 }).mockResolvedValue(completed);
    const { machine, api, wait, transport } = fixture({ create, complete });
    machine.enqueue([makeFile()]); await flush();
    expect(create).toHaveBeenCalledOnce(); expect(api.session).toHaveBeenCalledOnce(); expect(transport.putChunk).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledWith(1234, expect.any(AbortSignal)); expect(wait).toHaveBeenCalledWith(2000, expect.any(AbortSignal));
    expect(machine.getSnapshot()[0].state).toBe('succeeded');
  });
  it('rejects invalid selection atomically and caps configured concurrency', () => {
    const { machine, api } = fixture();
    expect(() => machine.enqueue([makeFile(), makeFile(0)])).toThrow();
    expect(() => machine.enqueue(Array.from({ length: 51 }, () => makeFile()))).toThrow();
    expect(() => machine.enqueue([new File(['x'], 'x.txt', { type: 'text/plain' })])).toThrow();
    expect(machine.getSnapshot()).toEqual([]); expect(api.create).not.toHaveBeenCalled();
    for (const concurrency of [0, 5, 1.5, NaN, Infinity]) {
      expect(() => new UploadMachine({ api, concurrency })).toThrow('Invalid queue limits');
      expect(() => machine.setConcurrency(concurrency)).toThrow('Invalid queue limits');
    }
    for (const concurrency of [1, 2, 3, 4]) expect(new UploadMachine({ api, concurrency }).getConcurrency()).toBe(concurrency);
  });
  it('caps retained entries at 200 atomically and clears references only after the batch settles', async () => {
    const { machine } = fixture();
    for (let i = 0; i < 4; i++) machine.enqueue(Array.from({ length: 50 }, () => makeFile()));
    expect(machine.getSnapshot()).toHaveLength(200);
    expect(() => machine.enqueue([makeFile(), makeFile()])).toThrow();
    expect(machine.getSnapshot()).toHaveLength(200);
    expect(machine.clearTerminal()).toBe(false);
    for (let i = 0; i < 30; i++) await flush();
    expect(machine.getSnapshot().every((item) => item.state === 'succeeded')).toBe(true);
    expect(machine.clearTerminal()).toBe(true);
    expect(machine.getSnapshot()).toEqual([]);
    expect(machine.enqueue([makeFile()])).toHaveLength(1);
    await flush();
  });
  it('cannot clear a pending cancellation, but can clear after backend confirmation', async () => {
    const { machine, api } = fixture({ cancel: vi.fn<UploadApi['cancel']>().mockResolvedValueOnce({ id: session.id, state: 'cancel_requested', upstreamRevoked: false }) }, {
      putChunk: (request) => new Promise((_resolve, reject) => request.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))),
    });
    const [id] = machine.enqueue([makeFile()]); await flush();
    await machine.cancel(id);
    expect(machine.clearTerminal()).toBe(false);
    vi.mocked(api.cancel).mockResolvedValue({ id: session.id, state: 'cancelled', upstreamRevoked: false });
    await machine.cancel(id);
    expect(machine.clearTerminal()).toBe(true);
  });
  it('excludes probe adjustments and retransmitted bytes from goodput counters', async () => {
    const offsets: number[] = [];
    const { machine } = fixture({}, {
      query: async () => ({ complete: false, offset: 2 }),
      putChunk: async ({ offset }) => {
        offsets.push(offset);
        if (offsets.length === 1) return { complete: false, offset: 6 };
        if (offsets.length === 2) throw new DriveTransportError('NETWORK', 0, true);
        return { complete: true, offset: 10 };
      },
    });
    machine.enqueue([makeFile()]); await flush();
    expect(offsets).toEqual([0, 6, 2]);
    expect(machine.getSnapshot()[0]).toMatchObject({ confirmedBytes: 10, goodputBytes: 10 });
  });
  it.each([2_400_000, 3_600_000])('pauses HTTP 429 until the %i ms deadline without spending retries or blocking other active files', async (delay) => {
    vi.useFakeTimers();
    const create = vi.fn<UploadApi['create']>()
      .mockRejectedValueOnce(new ApiError('RATE_LIMITED', 429, true, delay))
      .mockResolvedValue(session);
    const { api, transport } = fixture({ create });
    const machine = new UploadMachine({ api, transport, maxRetries: 0 });
    const deadline = Date.now() + delay;
    const [id] = machine.enqueue([makeFile(), makeFile()]); await flush();
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'paused', retryAt: deadline, attempts: 0 });
    expect(machine.getSnapshot()[1].state).toBe('succeeded');
    machine.resume(id); await flush();
    await vi.advanceTimersByTimeAsync(60_001);
    expect(create).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(delay - 60_002);
    expect(create).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); await flush();
    expect(create).toHaveBeenCalledTimes(3);
    expect(create.mock.calls[2][1]).toBe(create.mock.calls[0][1]);
    expect(machine.getSnapshot()[0]).toMatchObject({ state: 'succeeded', retryAt: undefined, attempts: 0 });
    machine.dispose();
  });
  it.each(['cancel', 'dispose'] as const)('%s aborts a long rate-limit pause timer', async (action) => {
    vi.useFakeTimers();
    const create = vi.fn<UploadApi['create']>()
      .mockRejectedValueOnce(new ApiError('RATE_LIMITED', 429, true, 2_400_000))
      .mockResolvedValue(session);
    const { api, transport } = fixture({ create });
    const machine = new UploadMachine({ api, transport });
    const [id] = machine.enqueue([makeFile()]); await flush();
    expect(vi.getTimerCount()).toBe(1);
    if (action === 'cancel') await machine.cancel(id);
    else machine.dispose();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    const calls = create.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(create).toHaveBeenCalledTimes(calls);
    expect(transport.putChunk).not.toHaveBeenCalled();
  });
  it('uses bounded full-jitter backoff respecting server minimums', () => {
    expect(retryDelay(0, () => 0)).toBe(0); expect(retryDelay(1, () => 0.5)).toBe(1000);
    expect(retryDelay(20, () => 1)).toBe(60_000); expect(retryDelay(0, () => 0, 8000)).toBe(8000);
    expect(retryDelay(0, () => 0, 2_400_000)).toBe(2_400_000);
    expect(retryDelay(0, () => 0, 3_600_000)).toBe(3_600_000);
    expect(retryDelay(0, () => 0, 7_200_000)).toBe(3_600_000);
  });
  it('disposal aborts pending retry timers and prevents queued work from starting', async () => {
    vi.useFakeTimers();
    const { api, transport } = fixture({ create: vi.fn(async () => { throw new ApiError('DRIVE_UNAVAILABLE', 503, true); }) });
    const machine = new UploadMachine({ api, transport, concurrency: 1, random: () => 1 });
    machine.enqueue([makeFile(), makeFile()]); await flush(); expect(vi.getTimerCount()).toBe(1);
    machine.dispose(); await flush(); expect(vi.getTimerCount()).toBe(0); expect(api.create).toHaveBeenCalledOnce();
    expect(machine.getSnapshot().every((item) => item.state === 'paused')).toBe(true);
  });
  it('abortable wait resolves normally and rejects on abort', async () => {
    vi.useFakeTimers(); const controller = new AbortController();
    const waiting = abortableWait(100, controller.signal); await vi.advanceTimersByTimeAsync(100); await waiting;
    controller.abort(); await expect(abortableWait(100, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
  afterEach(() => vi.useRealTimers());
});

describe('Admin and Member Share JSON API contract', () => {
  it('calls all admin/member routes with same-origin cookies, in-memory CSRF, encoded segments and no media', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (path) => {
      if (String(path).endsWith('/logout') || (String(path).includes('/admin/shares/') && fetcher.mock.calls.at(-1)?.[1]?.method === 'DELETE')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ csrfToken: 'memory-only', ...session }), { status: 200 });
    });
    const client = new ApiClient(fetcher);
    await client.login({ password: 'fixture' }); await client.authSession();
    expect(JSON.parse(fetcher.mock.calls[0][1]?.body as string)).toEqual({ password: 'fixture' });
    await client.listShares(); await client.createShare({ title: 'Team', folderId: 'fixed' });
    await client.updateShare('share/id', { active: false }); await client.deleteShare('share/id'); await client.listShareUploads('share/id');
    await client.getShare('a/b'); await client.unlockShare('a/b', '1234');
    const member = client.forShare('a/b', 'Member');
    await member.create({ name: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: 10 }, 'stable-key');
    await member.get('logical/id'); await member.session('logical/id'); await member.complete('logical/id'); await member.cancel('logical/id');
    await client.logout();
    expect(fetcher.mock.calls.map(([path, init]) => `${init?.method} ${path}`)).toEqual([
      'POST /api/auth/login', 'GET /api/auth/session', 'GET /api/admin/shares', 'POST /api/admin/shares',
      'PATCH /api/admin/shares/share%2Fid', 'DELETE /api/admin/shares/share%2Fid', 'GET /api/admin/shares/share%2Fid/uploads',
      'GET /api/shares/a%2Fb', 'POST /api/shares/a%2Fb/unlock', 'POST /api/shares/a%2Fb/uploads',
      'GET /api/uploads/logical%2Fid', 'POST /api/uploads/logical%2Fid/session', 'POST /api/uploads/logical%2Fid/complete', 'DELETE /api/uploads/logical%2Fid', 'POST /api/auth/logout',
    ]);
    const memberCall = fetcher.mock.calls[9][1]!;
    expect(memberCall.headers).toMatchObject({ 'X-CSRF-Token': 'memory-only', 'Idempotency-Key': 'stable-key' });
    expect(JSON.parse(memberCall.body as string)).toEqual({ name: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: 10, uploaderName: 'Member' });
    for (const [, init] of fetcher.mock.calls) expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' });
    await client.createShare({ title: 'Team', folderId: 'fixed' });
    expect(fetcher.mock.calls.at(-1)?.[1]?.headers).not.toHaveProperty('X-CSRF-Token');
  });
  it('keeps Admin and Share CSRF tokens separate when both cookies are present', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({ role: 'admin', csrfToken: 'admin-token' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'share-token' }))).mockImplementation(async () => new Response('{}'));
    const client = new ApiClient(fetcher);
    await client.login({ password: 'fixture' }); await client.unlockShare('team', '1234');
    await client.createShare({ title: 'x', folderId: 'x' }); await client.completeUpload('id');
    expect(fetcher.mock.calls[2][1]?.headers).toHaveProperty('X-CSRF-Token', 'admin-token');
    expect(fetcher.mock.calls[3][1]?.headers).toHaveProperty('X-CSRF-Token', 'share-token');
  });
  it('returns safe structured errors and clears credentials after 401', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({ csrfToken: 'secret' }))).mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'AUTH_REQUIRED', message: session.uploadUrl, retryable: false } }), { status: 401 })).mockResolvedValue(new Response('{}'));
    const client = new ApiClient(fetcher); await client.unlockShare('team', '1234');
    await expect(client.getShare('team')).rejects.toMatchObject({ code: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED', retryable: false });
    await client.createShare({ title: 'x', folderId: 'x' }); expect(fetcher.mock.calls.at(-1)?.[1]?.headers).not.toHaveProperty('X-CSRF-Token');
  });
  it('sanitizes network and non-JSON errors rather than leaking response content', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(session.uploadUrl)).mockResolvedValueOnce(new Response('<html>secret</html>', { status: 502 }));
    const client = new ApiClient(fetcher);
    await expect(client.getShare('team')).rejects.toMatchObject({ message: 'DRIVE_UNAVAILABLE', retryable: true });
    await expect(client.getShare('team')).rejects.toMatchObject({ message: 'INVALID_REQUEST', status: 502 });
  });
});

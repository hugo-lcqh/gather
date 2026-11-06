import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardDriveStatusReader } from '../server/admin-dashboard.js';
import { DashboardNotFoundError } from '../server/dashboard-store.js';
import {
  DRIVE_STATUS_CONCURRENCY, DRIVE_STATUS_FRESH_MS, DRIVE_STATUS_MAX_ENTRIES,
  DRIVE_STATUS_REFRESH_MS, DriveStatusCache,
} from '../server/drive-status.js';
import { GoogleDriveError } from '../server/google.js';
import { driveStatusResponseSchema } from '../shared/contracts.js';

let now: number;
beforeEach(() => { now = Date.parse('2026-11-04T00:00:00.000Z'); });
const timestamp = () => new Date(now).toISOString();
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function setup(maxEntries?: number) {
  const shares = new Map<string, { folder_id: string }>();
  const checkFolderAccess = vi.fn(async (_folderId: string): Promise<unknown> => undefined);
  const cache = new DriveStatusCache({
    defaultFolderId: 'default-folder', shares: { getShare: id => shares.get(id) },
    drive: { checkFolderAccess }, clock: () => now, maxEntries,
  });
  const addShare = (folder_id: string) => {
    const id = randomUUID();
    shares.set(id, { folder_id });
    return id;
  };
  return { cache, shares, checkFolderAccess, addShare };
}

describe('scoped Drive status cache', () => {
  it('implements the dashboard reader and returns unknown before any upstream call', async () => {
    const { cache, checkFolderAccess } = setup();
    const reader: DashboardDriveStatusReader = cache;
    const first = reader.getStatus({});
    expect(first).toEqual({
      generatedAt: timestamp(), scope: 'default', shareId: null, state: 'unknown',
      checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null,
    });
    expect(driveStatusResponseSchema.parse(first)).toEqual(first);
    expect(checkFolderAccess).not.toHaveBeenCalled();
    await cache.refresh();
    expect(checkFolderAccess).toHaveBeenCalledExactlyOnceWith('default-folder');
    expect(cache.getStatus({})).toMatchObject({ state: 'connected', checkedAt: timestamp(), lastSuccessAt: timestamp(), stale: false });
    await cache.close();
  });

  it('dedupes aliases/default scope by folder while keeping scope and share IDs separate', async () => {
    const { cache, addShare, checkFolderAccess } = setup();
    const first = addShare('default-folder');
    const second = addShare('default-folder');
    const gate = deferred();
    checkFolderAccess.mockReturnValue(gate.promise);
    cache.getStatus({});
    for (let i = 0; i < 20; i++) {
      expect(cache.getStatus({ shareId: first })).toMatchObject({ scope: 'share', shareId: first, state: 'unknown' });
      cache.getStatus({ shareId: second });
    }
    const work = cache.refresh([first, second]);
    expect(checkFolderAccess).toHaveBeenCalledTimes(1);
    expect(cache.refresh()).toBe(work);
    gate.resolve();
    await work;
    expect(cache.getStatus({ shareId: second })).toMatchObject({ scope: 'share', shareId: second, state: 'connected' });
    expect(cache.getStatus({})).toMatchObject({ scope: 'default', shareId: null, state: 'connected' });
    await cache.close();
  });

  it('does not reuse a connected default badge for a share with lost folder permission', async () => {
    const { cache, addShare, checkFolderAccess } = setup();
    const shareId = addShare('private-folder');
    checkFolderAccess.mockImplementation(async folder => {
      if (folder === 'private-folder') throw new GoogleDriveError('INVALID_FOLDER');
    });
    await cache.refresh([shareId]);
    expect(cache.getStatus({})).toMatchObject({ state: 'connected', errorCode: null });
    const share = cache.getStatus({ shareId });
    expect(share).toMatchObject({ state: 'permission_error', lastSuccessAt: null, errorCode: 'DRIVE_UNAVAILABLE', stale: false });
    expect(driveStatusResponseSchema.parse(share)).toEqual(share);
    await cache.close();
  });

  it('refreshes at 60s, is fresh through 120s, and does not stamp reads or in-flight probes', async () => {
    const { cache, checkFolderAccess } = setup();
    await cache.refresh();
    const success = timestamp();
    now += DRIVE_STATUS_REFRESH_MS - 1;
    await cache.refresh();
    expect(checkFolderAccess).toHaveBeenCalledTimes(1);
    const gate = deferred();
    checkFolderAccess.mockReturnValue(gate.promise);
    now++;
    const work = cache.refresh();
    expect(checkFolderAccess).toHaveBeenCalledTimes(2);
    now += DRIVE_STATUS_FRESH_MS - DRIVE_STATUS_REFRESH_MS;
    expect(cache.getStatus({})).toMatchObject({ stale: false, checkedAt: success, lastSuccessAt: success });
    now++;
    const stale = cache.getStatus({});
    expect(stale).toMatchObject({ state: 'connected', stale: true, checkedAt: success });
    expect(checkFolderAccess).toHaveBeenCalledTimes(2);
    gate.reject(new GoogleDriveError('DRIVE_UNAVAILABLE', true, 503));
    await work;
    expect(cache.getStatus({})).toMatchObject({ state: 'unavailable', checkedAt: timestamp(), lastSuccessAt: success, stale: false });
    now += DRIVE_STATUS_REFRESH_MS;
    checkFolderAccess.mockResolvedValue(undefined);
    await cache.refresh();
    expect(cache.getStatus({})).toMatchObject({ state: 'connected', lastSuccessAt: timestamp(), errorCode: null });
    // A caller cannot mutate the cached entry through its DTO.
    stale.state = 'auth_error';
    expect(cache.getStatus({}).state).toBe('connected');
    await cache.close();
  });

  it.each([
    [new GoogleDriveError('DRIVE_AUTH_UNAVAILABLE'), 'auth_error', 'DRIVE_AUTH_UNAVAILABLE'],
    [new GoogleDriveError('INVALID_FOLDER'), 'permission_error', 'DRIVE_UNAVAILABLE'],
    [new GoogleDriveError('DRIVE_QUOTA_EXCEEDED'), 'quota_exceeded', 'DRIVE_QUOTA_EXCEEDED'],
    [new GoogleDriveError('DRIVE_UNAVAILABLE', true, 429), 'unavailable', 'DRIVE_UNAVAILABLE'],
    [new GoogleDriveError('DRIVE_UNAVAILABLE', true, 503), 'unavailable', 'DRIVE_UNAVAILABLE'],
    [new DOMException('secret timeout payload', 'TimeoutError'), 'unavailable', 'DRIVE_UNAVAILABLE'],
    [{ code: 'DRIVE_AUTH_UNAVAILABLE', message: 'secret token' }, 'unavailable', 'DRIVE_UNAVAILABLE'],
    [null, 'unavailable', 'DRIVE_UNAVAILABLE'],
  ])('maps only trusted errors into safe status categories (%s)', async (error, state, errorCode) => {
    const { cache, checkFolderAccess } = setup();
    checkFolderAccess.mockRejectedValue(error);
    await expect(cache.refresh()).resolves.toBeUndefined();
    const result = cache.getStatus({});
    expect(result).toEqual({ generatedAt: timestamp(), scope: 'default', shareId: null,
      state, errorCode, checkedAt: timestamp(), lastSuccessAt: null, stale: false });
    expect(driveStatusResponseSchema.parse(result)).toEqual(result);
    expect(JSON.stringify(result)).not.toContain('secret');
    await cache.close();
  });

  it('contains synchronous adapter failures too and continues probing other folders', async () => {
    const { cache, checkFolderAccess, addShare } = setup();
    checkFolderAccess.mockImplementationOnce(() => { throw new Error('upstream secret'); });
    const shareId = addShare('good-folder');
    await cache.refresh([shareId]);
    expect(cache.getStatus({}).state).toBe('unavailable');
    expect(cache.getStatus({ shareId }).state).toBe('connected');
    await cache.close();
  });

  it('limits queued/in-flight folders to 100 and simultaneous probes to two', async () => {
    const { cache, checkFolderAccess, addShare } = setup();
    const gates = Array.from({ length: DRIVE_STATUS_MAX_ENTRIES }, deferred);
    let started = 0;
    let running = 0;
    let peak = 0;
    checkFolderAccess.mockImplementation(() => {
      running++;
      peak = Math.max(peak, running);
      return gates[started++].promise.finally(() => { running--; });
    });
    cache.getStatus({});
    const shareIds = Array.from({ length: DRIVE_STATUS_MAX_ENTRIES }, (_, index) => addShare(`folder-${index}`));
    for (const shareId of shareIds) cache.getStatus({ shareId });
    expect(checkFolderAccess).not.toHaveBeenCalled();
    const work = cache.refresh();
    expect(started).toBe(DRIVE_STATUS_CONCURRENCY);
    // Overflow has no entry and repeated GETs cannot create duplicate in-flight work.
    for (let i = 0; i < 50; i++) expect(cache.getStatus({ shareId: shareIds.at(-1)! }).state).toBe('unknown');
    gates.forEach(gate => gate.resolve());
    await work;
    expect(started).toBe(DRIVE_STATUS_MAX_ENTRIES);
    expect(peak).toBe(DRIVE_STATUS_CONCURRENCY);
    expect(checkFolderAccess.mock.calls.map(([folder]) => folder)).not.toContain(`folder-${DRIVE_STATUS_MAX_ENTRIES - 1}`);
    // Completed least-recently-viewed folders can be evicted to admit a newly viewed share.
    cache.getStatus({ shareId: shareIds.at(-1)! });
    checkFolderAccess.mockResolvedValue(undefined);
    await cache.refresh();
    expect(cache.getStatus({ shareId: shareIds.at(-1)! }).state).toBe('connected');
    expect(cache.getStatus({}).state).toBe('connected');
    await cache.close();
  });

  it('uses LRU eviction without evicting default or pending entries', async () => {
    const { cache, addShare, checkFolderAccess } = setup(3);
    const first = addShare('first');
    const second = addShare('second');
    const third = addShare('third');
    await cache.refresh([first, second]);
    cache.getStatus({ shareId: first });
    cache.getStatus({ shareId: third });
    await cache.refresh();
    expect(cache.getStatus({ shareId: first }).state).toBe('connected');
    expect(cache.getStatus({}).state).toBe('connected');
    expect(cache.getStatus({ shareId: second }).state).toBe('unknown');
    await cache.close();
    expect(checkFolderAccess.mock.calls.filter(([folder]) => folder === 'default-folder')).toHaveLength(1);
  });

  it('resolves share folders on every read; missing/invalid scopes never probe a client folder or URL', async () => {
    const { cache, shares, addShare, checkFolderAccess } = setup();
    const shareId = addShare('original');
    await cache.refresh([shareId]);
    shares.set(shareId, { folder_id: 'replacement' });
    expect(cache.getStatus({ shareId }).state).toBe('unknown');
    await cache.refresh();
    expect(checkFolderAccess).toHaveBeenCalledWith('replacement');
    shares.delete(shareId);
    expect(() => cache.getStatus({ shareId })).toThrow(DashboardNotFoundError);
    const count = checkFolderAccess.mock.calls.length;
    for (const query of [{ folderId: 'attacker' }, { shareId: 'https://attacker.example' }, { url: 'https://attacker.example' }]) {
      expect(() => cache.getStatus(query as never)).toThrow();
    }
    shares.set(shareId, { folder_id: 'https://attacker.example' });
    expect(() => cache.getStatus({ shareId })).toThrow(TypeError);
    expect(checkFolderAccess).toHaveBeenCalledTimes(count);
    await cache.close();
  });

  it('drains admitted probes on close and never schedules more work after shutdown', async () => {
    const { cache, checkFolderAccess, addShare } = setup();
    const gate = deferred();
    checkFolderAccess.mockReturnValue(gate.promise);
    cache.getStatus({});
    const closing = cache.close();
    expect(checkFolderAccess).toHaveBeenCalledTimes(1);
    cache.getStatus({ shareId: addShare('after-close') });
    await cache.refresh();
    gate.resolve();
    await closing;
    now += DRIVE_STATUS_FRESH_MS + 1;
    expect(cache.getStatus({})).toMatchObject({ stale: true, state: 'connected' });
    await cache.refresh();
    expect(checkFolderAccess).toHaveBeenCalledTimes(1);
  });

  it('isolates account/folder/revision, shares quota for 120s, and invalidates readiness on fresh DB changes', async () => {
    const shares = new Map<string, { folder_id: string; account_id: string }>();
    const a = randomUUID(), b = randomUUID(), first = randomUUID(), second = randomUUID();
    shares.set(first, { folder_id: 'same-folder', account_id: a });
    shares.set(second, { folder_id: 'same-folder', account_id: b });
    let accounts = [a, b].map(id => ({ id, rootFolderId: 'root', revision: '1', usable: true }));
    const probes = new Map([a, b].map(id => [String(id), { checkFolderAccess: vi.fn(async () => undefined),
      getAboutUser: vi.fn(async () => ({ storageQuota: { limit: '90071992547409930', usage: id === a ? '1' : '2' } })) }]));
    const cache = new DriveStatusCache({ registry: { forAccount: id => probes.get(id!)! }, accounts: () => accounts,
      shares: { getShare: id => shares.get(id) }, defaultAccountId: () => a, clock: () => now });
    expect(cache.isReady()).toBe(false);
    await cache.refresh([first, second]);
    expect(cache.isReady()).toBe(true);
    expect(probes.get(a)!.checkFolderAccess).toHaveBeenCalledWith('same-folder');
    expect(probes.get(b)!.checkFolderAccess).toHaveBeenCalledWith('same-folder');
    expect(probes.get(a)!.getAboutUser).toHaveBeenCalledTimes(1);
    expect(cache.getQuota(a)).toEqual({ limit: '90071992547409930', usage: '1' });
    now += DRIVE_STATUS_REFRESH_MS;
    await cache.refresh();
    expect(probes.get(a)!.getAboutUser).toHaveBeenCalledTimes(1);
    now += DRIVE_STATUS_REFRESH_MS;
    expect(cache.getQuota(a)).toBeNull();
    await cache.refresh();
    expect(probes.get(a)!.getAboutUser).toHaveBeenCalledTimes(2);
    accounts = accounts.map(account => ({ ...account, revision: '2' }));
    expect(cache.isReady()).toBe(false);
    expect(cache.getQuota(a)).toBeNull();
    expect(cache.getStatus({ shareId: first }).state).toBe('unknown');
    await cache.refresh();
    expect(cache.isReady()).toBe(true);
    now += DRIVE_STATUS_FRESH_MS + 1;
    expect(cache.isReady()).toBe(false);
    await cache.refresh();
    expect(cache.isReady()).toBe(true);
    accounts = accounts.map(account => ({ ...account, usable: false }));
    expect(cache.isReady()).toBe(false);
    expect(cache.getStatus({ shareId: first }).state).toBe('auth_error');
    accounts = [];
    expect(cache.isReady()).toBe(true);
    await cache.close();
    expect(cache.isReady()).toBe(false);
  });

  it('forces one account health/quota before TTL, dedupes pending checks, and preserves refresh throttling', async () => {
    const a = randomUUID(), b = randomUUID();
    const accounts = [a, b].map(id => ({ id, rootFolderId: 'root', revision: '1', usable: true }));
    const probes = new Map([a, b].map(id => [String(id), {
      checkFolderAccess: vi.fn(async () => undefined),
      getAboutUser: vi.fn(async () => ({ storageQuota: { limit: null, usage: '1' } })),
    }]));
    const cache = new DriveStatusCache({ registry: { forAccount: id => probes.get(id!)! }, accounts: () => accounts,
      shares: { getShare: () => undefined }, clock: () => now });
    await cache.refresh();
    const gate = deferred();
    probes.get(a)!.getAboutUser.mockImplementationOnce(async () => {
      await gate.promise;
      return { storageQuota: { limit: null, usage: '9007199254740993' } };
    });
    const first = cache.refreshAccount(a);
    const second = cache.refreshAccount(a);
    await Promise.resolve();
    expect(probes.get(a)!.getAboutUser).toHaveBeenCalledTimes(2);
    gate.resolve();
    await Promise.all([first, second]);
    expect(cache.getQuota(a)).toEqual({ limit: null, usage: '9007199254740993' });
    expect(probes.get(a)!.checkFolderAccess).toHaveBeenCalledTimes(2);
    expect(probes.get(b)!.checkFolderAccess).toHaveBeenCalledTimes(1);
    expect(probes.get(b)!.getAboutUser).toHaveBeenCalledTimes(1);
    await cache.refresh();
    expect(probes.get(a)!.checkFolderAccess).toHaveBeenCalledTimes(2);
    expect(probes.get(b)!.checkFolderAccess).toHaveBeenCalledTimes(1);
    await expect(cache.refreshAccount('missing')).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    accounts[0].usable = false;
    await expect(cache.refreshAccount(a)).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
    expect(cache.getQuota(a)).toBeNull();
    await cache.close();
    await expect(cache.refreshAccount(b)).rejects.toMatchObject({ code: 'DRIVE_AUTH_UNAVAILABLE' });
  });

  it('updates cached health and clears quota when an explicit quota check fails', async () => {
    const getAboutUser = vi.fn(async () => ({ storageQuota: { limit: null, usage: '1' } }));
    const cache = new DriveStatusCache({ drive: { checkFolderAccess: async () => undefined, getAboutUser },
      defaultFolderId: 'root', shares: { getShare: () => undefined }, clock: () => now });
    await cache.refresh();
    expect(cache.isReady()).toBe(true);
    getAboutUser.mockRejectedValueOnce(new Error('private-token'));
    await expect(cache.refreshAccount('env')).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE' });
    expect(cache.getQuota('env')).toBeNull();
    expect(cache.isReady()).toBe(false);
    expect(cache.getStatus({})).toMatchObject({ state: 'unavailable', errorCode: 'DRIVE_UNAVAILABLE' });
    await cache.close();
  });

  it('discards an in-flight old revision for reads/readiness and drains quota on close', async () => {
    const gate = deferred();
    let revision = '1';
    const getAboutUser = vi.fn(async () => { await gate.promise; return { storageQuota: { limit: null, usage: '1' } }; });
    const cache = new DriveStatusCache({ registry: { forAccount: () => ({ checkFolderAccess: async () => undefined, getAboutUser }) },
      accounts: () => [{ id: 'env', rootFolderId: 'root', revision, usable: true }], defaultAccountId: () => 'env',
      shares: { getShare: () => undefined }, clock: () => now });
    const work = cache.refresh();
    await Promise.resolve();
    revision = '2';
    expect(cache.isReady()).toBe(false);
    expect(cache.getQuota('env')).toBeNull();
    const closing = cache.close();
    gate.resolve();
    await work;
    await closing;
    expect(cache.getStatus({}).state).toBe('unknown');
    expect(cache.getQuota('env')).toBeNull();
    expect(getAboutUser).toHaveBeenCalledTimes(1);
  });

  it('validates configurable bounds and starts unknown after restart', async () => {
    for (const max of [0, -1, 0.5, 101, NaN, Infinity]) expect(() => setup(max)).toThrow(TypeError);
    const { cache } = setup();
    await cache.refresh();
    const restarted = setup().cache;
    expect(restarted.getStatus({}).state).toBe('unknown');
    await restarted.close();
    await cache.close();
  });
});

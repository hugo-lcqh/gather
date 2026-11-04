import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError } from '../web/api';
import type { CreateShareRequest } from '../shared/contracts';

const key = '7bde3319-366f-4e9c-883b-f4b5733d7fad';
const input: CreateShareRequest = { title: 'Ngày hội', folderMode: 'auto', passcode: '1234' };
const share = { id: 'share-1', slug: 'event', title: 'Ngày hội', folderId: 'child-1' };
afterEach(() => { vi.useRealTimers(); });

describe('share creation client', () => {
  it('forwards the explicit key with CSRF and same-origin protections; auto omits folderId', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ role: 'admin', csrfToken: 'csrf-token' }))
      .mockResolvedValueOnce(Response.json(share, { status: 201 }));
    const api = new ApiClient(fetcher);
    await api.login({ password: 'admin-password' });
    expect(await api.createShare(input, key)).toEqual(share);
    expect(fetcher).toHaveBeenLastCalledWith('/api/admin/shares', expect.objectContaining({
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: expect.objectContaining({ 'X-CSRF-Token': 'csrf-token', 'Idempotency-Key': key }),
      body: JSON.stringify(input),
    }));
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).not.toHaveProperty('folderId');
  });

  it('keeps legacy manual creation without a key and forwards a supplied manual key', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(share));
    const api = new ApiClient(fetcher);
    const manual: CreateShareRequest = { title: 'Manual', folderId: 'folder-1' };
    await api.createShare(manual);
    expect(fetcher.mock.calls[0][1]?.headers).not.toHaveProperty('Idempotency-Key');
    await api.createShare({ ...manual, folderMode: 'manual' }, key);
    expect(fetcher.mock.calls[1][1]?.headers).toHaveProperty('Idempotency-Key', key);
  });

  it('never retries automatically and allows explicit same-key, same-body replay after network loss', async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('private upstream detail'))
      .mockResolvedValueOnce(Response.json(share, { status: 201 }));
    const api = new ApiClient(fetcher);
    await expect(api.createShare(input, key)).rejects.toMatchObject({ code: 'DRIVE_UNAVAILABLE', status: 0, retryable: true });
    expect(fetcher).toHaveBeenCalledOnce();
    await api.createShare(input, key);
    expect(fetcher.mock.calls[1]).toEqual(fetcher.mock.calls[0]);
  });

  it.each([
    ['2', 3000, 3000],
    ['5', 2000, 5000],
    ['Wed, 04 Nov 2026 10:00:07 GMT', 2000, 7000],
  ])('preserves the longer retry deadline from header %s and body', async (header, bodyDelay, expected) => {
    vi.useFakeTimers(); vi.setSystemTime('2026-11-04T10:00:00Z');
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code: 'CONFLICT', retryable: true, retryAfterMs: bodyDelay } }, { status: 409, headers: { 'Retry-After': header } }));
    const api = new ApiClient(fetcher);
    await expect(api.createShare(input, key)).rejects.toMatchObject({ code: 'CONFLICT', status: 409, retryable: true, retryAfterMs: expected });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('sanitizes permanent errors without retaining PIN or upstream response details', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code: 'CONFLICT', retryable: false, message: 'private-folder', passcode: '1234' } }, { status: 409 }));
    const api = new ApiClient(fetcher);
    const error = await api.createShare(input, key).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ retryable: false });
    expect(JSON.stringify(error)).not.toMatch(/private-folder|1234/);
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

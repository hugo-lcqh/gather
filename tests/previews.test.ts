import { describe, expect, it, vi } from 'vitest';
import { MAX_PREVIEWS, PreviewStore, formatBytes, previewKind } from '../web/previews';

const photo = () => new File(['photo'], 'photo.jpg', { type: 'image/jpeg' });
function fixture(limit = MAX_PREVIEWS) {
  let id = 0;
  const urls = { createObjectURL: vi.fn(() => `blob:local-${++id}`), revokeObjectURL: vi.fn() };
  return { urls, store: new PreviewStore(urls, limit) };
}
describe('bounded local previews', () => {
  it('reuses a URL and revokes it once on removal or repeated cleanup', () => {
    const { urls, store } = fixture(); const file = photo();
    const preview = store.acquire('a', file);
    expect(preview).toEqual({ url: 'blob:local-1', kind: 'image' });
    expect(store.acquire('a', file)).toBe(preview);
    expect(urls.createObjectURL).toHaveBeenCalledTimes(1);
    store.release('a'); store.release('a'); store.dispose();
    expect(urls.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:local-1');
  });
  it('releases an old file before replacing a key and releases all remaining URLs', () => {
    const { store, urls } = fixture();
    store.acquire('a', photo()); store.acquire('a', photo()); store.acquire('b', photo());
    expect(urls.revokeObjectURL).toHaveBeenCalledWith('blob:local-1');
    store.dispose(); store.dispose();
    expect(urls.revokeObjectURL.mock.calls).toEqual([['blob:local-1'], ['blob:local-2'], ['blob:local-3']]);
    expect(store.acquire('c', photo())).not.toBeNull(); // StrictMode effect replay is safe.
    store.dispose();
  });
  it('bounds allocation and falls back for unsupported codecs without reading bytes', () => {
    const { store, urls } = fixture(2);
    const file = photo(); const reader = vi.spyOn(file, 'arrayBuffer');
    store.acquire('1', file); store.acquire('2', file);
    expect(store.acquire('3', file)).toBeNull();
    expect(store.acquire('4', new File(['x'], 'image.heic', { type: 'image/heic' }))).toBeNull();
    expect(urls.createObjectURL).toHaveBeenCalledTimes(2); expect(reader).not.toHaveBeenCalled();
    store.release('1'); expect(store.acquire('3', file)).not.toBeNull(); store.dispose();
  });
  it('tolerates unavailable ObjectURL APIs and recognizes video previews', () => {
    const store = new PreviewStore({ createObjectURL: () => { throw new Error('unavailable'); }, revokeObjectURL: vi.fn() });
    expect(store.acquire('a', photo())).toBeNull();
    expect(previewKind({ type: 'video/mp4' })).toBe('video');
    expect(previewKind({ type: 'video/x-matroska' })).toBeNull();
  });
  it('formats byte units without claiming decimal GB', () => {
    expect(formatBytes(1024 ** 3)).toBe('1 GiB');
    expect(formatBytes(0)).toBe('0 B'); expect(formatBytes(Number.NaN)).toBe('0 B');
    expect(formatBytes(23)).toBe('23 B');
  });
});

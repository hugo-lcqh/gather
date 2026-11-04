import { describe, expect, it, vi } from 'vitest';
import { CHUNK_ALIGNMENT, DriveTransportError, XhrDriveTransport, parseDriveRange, retryAfterMs, validateUploadUrl } from '../web/drive-transport';

const url = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture';
class FakeXhr {
  method = ''; url = ''; withCredentials = true; timeout = 0; status = 0; responseURL = '';
  headers: Record<string, string> = {};
  responseHeaders: Record<string, string> = {};
  body: Blob | null = null;
  upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(method: string, target: string): void { this.method = method; this.url = target; }
  setRequestHeader(key: string, value: string): void { this.headers[key] = value; }
  getResponseHeader(key: string): string | null { return this.responseHeaders[key] ?? null; }
  send(body: Blob | null): void { this.body = body; }
  abort = vi.fn(() => this.onabort?.());
  respond(status: number, range?: string): void { this.status = status; if (range !== undefined) this.responseHeaders.Range = range; this.onload?.(); }
}
function setup() {
  const xhr = new FakeXhr();
  const transport = new XhrDriveTransport(() => xhr as unknown as XMLHttpRequest, 1234);
  return { xhr, transport };
}
const file = new Blob([new Uint8Array(CHUNK_ALIGNMENT + 7)], { type: 'video/mp4' });

describe('direct Drive XHR contract (not a live CORS test)', () => {
  it('slices aligned chunks, sends only allowed headers and reports chunk-local progress', async () => {
    const { xhr, transport } = setup();
    const onProgress = vi.fn();
    const promise = transport.putChunk({ url, file, total: file.size, offset: 0, chunkSize: CHUNK_ALIGNMENT, onProgress });
    expect(xhr.method).toBe('PUT'); expect(xhr.url).toBe(url);
    expect(xhr.body?.size).toBe(CHUNK_ALIGNMENT);
    expect(xhr.headers).toEqual({ 'Content-Range': `bytes 0-${CHUNK_ALIGNMENT - 1}/${file.size}`, 'Content-Type': 'video/mp4' });
    expect(xhr.withCredentials).toBe(false); expect(xhr.timeout).toBe(1234);
    xhr.upload.onprogress?.({ loaded: CHUNK_ALIGNMENT + 100 });
    expect(onProgress).toHaveBeenLastCalledWith(CHUNK_ALIGNMENT);
    xhr.respond(308, `bytes=0-${CHUNK_ALIGNMENT - 1}`);
    await expect(promise).resolves.toEqual({ complete: false, offset: CHUNK_ALIGNMENT });
    expect(xhr.upload.onprogress).toBeNull(); expect(xhr.onload).toBeNull();
  });
  it.each([200, 201])('accepts a short final chunk with status %i', async (status) => {
    const { xhr, transport } = setup();
    const promise = transport.putChunk({ url, file, total: file.size, offset: CHUNK_ALIGNMENT, chunkSize: CHUNK_ALIGNMENT });
    expect(xhr.body?.size).toBe(7);
    expect(xhr.headers['Content-Range']).toBe(`bytes ${CHUNK_ALIGNMENT}-${file.size - 1}/${file.size}`);
    xhr.respond(status);
    await expect(promise).resolves.toEqual({ complete: true, offset: file.size });
  });
  it('sends a zero-body status probe, missing Range means zero', async () => {
    const { xhr, transport } = setup();
    const promise = transport.query({ url, total: file.size });
    expect(xhr.body).toBeNull(); expect(xhr.headers).toEqual({ 'Content-Range': `bytes */${file.size}` });
    xhr.respond(308);
    await expect(promise).resolves.toEqual({ complete: false, offset: 0 });
  });
  it('recovers a lost final response through status query', async () => {
    const { xhr, transport } = setup();
    const promise = transport.query({ url, total: file.size }); xhr.respond(200);
    await expect(promise).resolves.toEqual({ complete: true, offset: file.size });
  });
  it.each(['bytes=1-4', 'bytes=0--1', 'bytes=0-9007199254740992', 'bytes=0-100', '', 'garbage'])('rejects malformed or impossible Range %s', (range) => {
    expect(() => parseDriveRange(range, 100)).toThrow(DriveTransportError);
  });
  it.each([undefined, 'bytes=0-0', `bytes=0-${file.size - 1}`])('rejects nonadvancing or over-acknowledged chunk offsets', async (range) => {
    const { xhr, transport } = setup();
    const promise = transport.putChunk({ url, file, total: file.size, offset: 1, chunkSize: CHUNK_ALIGNMENT });
    xhr.respond(308, range);
    await expect(promise).rejects.toMatchObject({ code: 'PROTOCOL', reconcile: true });
  });
  it('rejects a premature final response', async () => {
    const { xhr, transport } = setup();
    const promise = transport.putChunk({ url, file, total: file.size, offset: 0, chunkSize: CHUNK_ALIGNMENT }); xhr.respond(200);
    await expect(promise).rejects.toMatchObject({ code: 'PROTOCOL' });
  });
  it.each([408, 429, 500, 503])('classifies HTTP %i as transient with the full Retry-After', async (status) => {
    const { xhr, transport } = setup();
    const promise = transport.query({ url, total: 10 }); xhr.responseHeaders['Retry-After'] = '120'; xhr.respond(status);
    await expect(promise).rejects.toMatchObject({ retryable: true, retryAfterMs: 120_000 });
  });
  it.each([401, 403, 404, 410])('requires backend reconciliation for HTTP %i', async (status) => {
    const { xhr, transport } = setup();
    const promise = transport.query({ url, total: 10 }); xhr.respond(status);
    await expect(promise).rejects.toMatchObject({ retryable: false, reconcile: true });
  });
  it.each(['onerror', 'ontimeout'] as const)('handles %s without exposing the URL', async (event) => {
    const { xhr, transport } = setup();
    const promise = transport.query({ url, total: 10 }); xhr[event]?.();
    await expect(promise).rejects.toMatchObject({ retryable: true });
    await expect(promise).rejects.not.toThrow('fixture');
  });
  it('aborts active XHR and clears handlers; pre-aborted requests never open', async () => {
    const { xhr, transport } = setup(); const controller = new AbortController();
    const promise = transport.query({ url, total: 10, signal: controller.signal }); controller.abort();
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(xhr.abort).toHaveBeenCalledOnce(); expect(xhr.onload).toBeNull();
    const next = setup(); await expect(next.transport.query({ url, total: 10, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(next.xhr.url).toBe('');
  });
  it.each(['http://www.googleapis.com/upload/drive/v3/files?upload_id=x', 'https://evil.test/upload/drive/v3/files?upload_id=x', 'https://www.googleapis.com.evil.test/?upload_id=x', 'https://user@www.googleapis.com/upload/drive/v3/files?upload_id=x', `${url}#secret`, 'https://www.googleapis.com:444/upload/drive/v3/files?upload_id=x', 'https://www.googleapis.com/upload/drive/v3/files'])('rejects unsafe capability without including it in errors', (value) => {
    expect(() => validateUploadUrl(value)).toThrow('Drive upload: INVALID_SESSION');
  });
  it('rejects redirected responses (CSP/live gate must also constrain redirects)', async () => {
    const { xhr, transport } = setup(); const promise = transport.query({ url, total: 10 });
    xhr.responseURL = 'https://evil.test/'; xhr.respond(200);
    await expect(promise).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('rejects invalid sizes and unaligned chunk configuration before sending', async () => {
    const { xhr, transport } = setup();
    await expect(transport.putChunk({ url, file, total: file.size, offset: 0, chunkSize: 3 })).rejects.toThrow(DriveTransportError);
    await expect(transport.query({ url, total: 0 })).rejects.toThrow(DriveTransportError);
    expect(xhr.url).toBe('');
  });
  it('parses delta/date Retry-After safely', () => {
    expect(retryAfterMs('2')).toBe(2000);
    expect(retryAfterMs('Thu, 01 Jan 1970 00:00:02 GMT', 0)).toBe(2000);
    expect(retryAfterMs('invalid')).toBe(0); expect(retryAfterMs('-1')).toBe(0);
  });
});

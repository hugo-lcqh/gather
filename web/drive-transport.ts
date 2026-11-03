export const CHUNK_ALIGNMENT = 256 * 1024;
export type DriveResult = { complete: boolean; offset: number };
export interface DriveRequest {
  url: string;
  total: number;
  signal?: AbortSignal;
}
export interface ChunkRequest extends DriveRequest {
  file: Blob;
  offset: number;
  chunkSize: number;
  onProgress?: (loaded: number) => void;
}
export interface DriveTransport {
  query(request: DriveRequest): Promise<DriveResult>;
  putChunk(request: ChunkRequest): Promise<DriveResult>;
}
export class DriveTransportError extends Error {
  constructor(
    readonly code: 'NETWORK' | 'TIMEOUT' | 'HTTP' | 'PROTOCOL' | 'INVALID_SESSION',
    readonly status = 0, readonly retryable = false, readonly retryAfterMs = 0,
    readonly reconcile = false,
  ) { super(`Drive upload: ${code}`); this.name = 'DriveTransportError'; }
}

/** Exact provisional host contract; live origin/CORS/redirect behavior is gated in T10. */
export function validateUploadUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'www.googleapis.com' || url.port ||
      url.username || url.password || url.hash || url.pathname !== '/upload/drive/v3/files' ||
      !url.searchParams.get('upload_id')) throw new Error();
    return url.href;
  } catch { throw new DriveTransportError('INVALID_SESSION'); }
}

export function parseDriveRange(range: string | null, total: number): number {
  if (range === null) return 0;
  const match = /^bytes=0-(\d+)$/u.exec(range);
  const end = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(end) || end < 0 || end >= total) throw new DriveTransportError('PROTOCOL', 308, false, 0, true);
  return end + 1;
}

export function retryAfterMs(value: string | null, now = Date.now()): number {
  if (!value) return 0;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.min(60_000, Math.max(0, delay)) : 0;
}

/** XMLHttpRequest sends Blob slices, never buffers a whole file or attaches OAuth/cookies. */
export class XhrDriveTransport implements DriveTransport {
  constructor(private readonly createXhr: () => XMLHttpRequest = () => new XMLHttpRequest(), private readonly timeoutMs = 120_000) {}

  query(request: DriveRequest): Promise<DriveResult> {
    return this.send(request, null, `bytes */${request.total}`);
  }
  putChunk(request: ChunkRequest): Promise<DriveResult> {
    const { file, offset, total, chunkSize } = request;
    if (file.size !== total || !Number.isSafeInteger(offset) || offset < 0 || offset >= total ||
      !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize % CHUNK_ALIGNMENT !== 0) {
      return Promise.reject(new DriveTransportError('PROTOCOL'));
    }
    const end = Math.min(total, offset + chunkSize);
    const body = file.slice(offset, end, file.type || 'application/octet-stream');
    return this.send(request, body, `bytes ${offset}-${end - 1}/${total}`, offset, end, request.onProgress);
  }

  private send(request: DriveRequest, body: Blob | null, contentRange: string, start = 0, end = request.total, progress?: (loaded: number) => void): Promise<DriveResult> {
    return new Promise((resolve, reject) => {
      let url: string;
      try {
        url = validateUploadUrl(request.url);
        if (!Number.isSafeInteger(request.total) || request.total <= 0) throw new DriveTransportError('PROTOCOL');
      } catch (error) { reject(error); return; }
      if (request.signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
      const xhr = this.createXhr();
      let settled = false;
      const finish = (result?: DriveResult, error?: Error): void => {
        if (settled) return;
        settled = true;
        request.signal?.removeEventListener('abort', abort);
        xhr.onload = xhr.onerror = xhr.ontimeout = xhr.onabort = null;
        xhr.upload.onprogress = null;
        if (error) reject(error);
        else resolve(result!);
      };
      const abort = (): void => { finish(undefined, new DOMException('Aborted', 'AbortError')); xhr.abort(); };
      request.signal?.addEventListener('abort', abort, { once: true });
      try {
        xhr.open('PUT', url, true);
        xhr.withCredentials = false;
        xhr.timeout = this.timeoutMs;
        xhr.setRequestHeader('Content-Range', contentRange);
        if (body) xhr.setRequestHeader('Content-Type', body.type);
        // Content-Length is forbidden in browsers and must be left to the user agent.
        xhr.upload.onprogress = (event) => {
          if (!settled && body) progress?.(Math.max(0, Math.min(body.size, event.loaded)));
        };
        xhr.onload = () => {
          try {
            // XHR cannot disable automatic redirects. CSP must constrain connect-src;
            // this post-response check is not a replacement for the live redirect gate.
            if (xhr.responseURL && xhr.responseURL !== url) throw new DriveTransportError('INVALID_SESSION');
            if (xhr.status === 200 || xhr.status === 201) {
              if (body && end !== request.total) throw new DriveTransportError('PROTOCOL', xhr.status, false, 0, true);
              finish({ complete: true, offset: request.total });
            } else if (xhr.status === 308) {
              const offset = parseDriveRange(xhr.getResponseHeader('Range'), request.total);
              if (body && (offset <= start || offset > end)) throw new DriveTransportError('PROTOCOL', 308, false, 0, true);
              finish({ complete: false, offset });
            } else {
              const status = xhr.status;
              throw new DriveTransportError(status === 0 ? 'NETWORK' : 'HTTP', status,
                status === 0 || status === 408 || status === 429 || status >= 500,
                retryAfterMs(xhr.getResponseHeader('Retry-After')), [401, 403, 404, 410].includes(status));
            }
          } catch (error) {
            finish(undefined, error instanceof DriveTransportError ? error : new DriveTransportError('PROTOCOL'));
          }
        };
        xhr.onerror = () => finish(undefined, new DriveTransportError('NETWORK', 0, true));
        xhr.ontimeout = () => finish(undefined, new DriveTransportError('TIMEOUT', 0, true));
        xhr.onabort = () => finish(undefined, new DOMException('Aborted', 'AbortError'));
        xhr.send(body);
      } catch { finish(undefined, new DriveTransportError('NETWORK', 0, true)); }
    });
  }
}

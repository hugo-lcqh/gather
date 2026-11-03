export type PreviewKind = 'image' | 'video';
export interface LocalPreview { url: string; kind: PreviewKind }
export interface ObjectUrlApi {
  createObjectURL(file: Blob): string;
  revokeObjectURL(url: string): void;
}
export const MAX_PREVIEWS = 12;

/** HEIC/HEIF and unknown codecs get a placeholder without rejecting the upload. */
export function previewKind(file: Pick<File, 'type'>): PreviewKind | null {
  if (['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'].includes(file.type)) return 'image';
  if (['video/mp4', 'video/quicktime', 'video/webm'].includes(file.type)) return 'video';
  return null;
}

/** Owns only local URLs. Idempotent release, bounded allocation, no whole-file reads. */
export class PreviewStore {
  private readonly previews = new Map<string, { file: File; preview: LocalPreview }>();
  constructor(private readonly urls: ObjectUrlApi = URL, private readonly limit = MAX_PREVIEWS) {}

  acquire(id: string, file: File): LocalPreview | null {
    const existing = this.previews.get(id);
    if (existing?.file === file) return existing.preview;
    if (existing) this.release(id);
    const kind = previewKind(file);
    if (!kind || this.previews.size >= this.limit) return null;
    try {
      const preview = { url: this.urls.createObjectURL(file), kind };
      this.previews.set(id, { file, preview });
      return preview;
    } catch { return null; }
  }

  release(id: string): void {
    const entry = this.previews.get(id);
    if (!entry) return;
    this.previews.delete(id);
    this.urls.revokeObjectURL(entry.preview.url);
  }

  dispose(): void {
    for (const id of this.previews.keys()) this.release(id);
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${new Intl.NumberFormat('vi-VN', { maximumFractionDigits: index === 0 ? 0 : 1 }).format(bytes / 1024 ** index)} ${units[index]}`;
}

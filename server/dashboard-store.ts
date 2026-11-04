import { createHash } from 'node:crypto';
import type { UploaderDatabase, UploadRecord } from './db.js';
import type { UploadTelemetryReader } from './upload-telemetry.js';
import {
  ContractValidationError, adminUploadsQuerySchema, analyticsQuerySchema,
  observedUploadDtoSchema, uploadersQuerySchema,
} from '../shared/contracts.js';
import type {
  AdminMonitoredUploadDto, AdminUploadsQuery, AdminUploadsResponse, AnalyticsQuery,
  AnalyticsResponse, MediaKindCounts, UploaderSummary, UploadersQuery, UploadersResponse,
} from '../shared/contracts.js';

const ACTIVE = "('allocating','initiating','ready','verifying','retryable_error','cancel_requested')";
const TERMINAL = "('completed','cancelled','expired','failed')";
const isTerminal = (state: string) => ['completed', 'cancelled', 'expired', 'failed'].includes(state);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalizedName = (name: string) => name.trim().normalize('NFC');
/** Grouping is an admin reporting key, never an authorization identity. */
export function uploaderKey(upload: Pick<UploadRecord, 'sender_id' | 'member_id' | 'share_id' | 'uploader_name'>): string {
  if (upload.sender_id) return `session:${upload.sender_id}`;
  if (upload.member_id) return `member:${upload.member_id}`;
  return `legacy:${digest([upload.share_id, normalizedName(upload.uploader_name)])}`;
}

export class DashboardNotFoundError extends Error {
  constructor() { super('Dashboard scope not found'); this.name = 'DashboardNotFoundError'; }
}
export class DashboardAggregateOverflowError extends Error {
  constructor() { super('Dashboard aggregate exceeds safe integer range'); this.name = 'DashboardAggregateOverflowError'; }
}
function safe(value: unknown): number {
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  throw new DashboardAggregateOverflowError();
}
type Row = Record<string, unknown>;
function kinds(row: Row): MediaKindCounts {
  return { image: safe(row.image), video: safe(row.video), other: safe(row.other) };
}
const kindSql = (condition: string) => `
  coalesce(sum(CASE WHEN ${condition} AND mime_type LIKE 'image/%' THEN 1 ELSE 0 END),0) AS image,
  coalesce(sum(CASE WHEN ${condition} AND mime_type LIKE 'video/%' THEN 1 ELSE 0 END),0) AS video,
  coalesce(sum(CASE WHEN ${condition} AND mime_type NOT LIKE 'image/%' AND mime_type NOT LIKE 'video/%' THEN 1 ELSE 0 END),0) AS other`;
const completed = "status='completed' AND (@from IS NULL OR (completed_at >= @from AND completed_at < @to))";
// Select reporting metadata only. Ciphertext, hashes, leases and Drive IDs never enter this read model.
const source = `WITH source AS (
  SELECT id, share_id, sender_id, member_id, uploader_name, file_name, file_size, mime_type,
    status, google_offset, created_at, updated_at, completed_at, last_error_code,
    dashboard_uploader_key(sender_id,member_id,share_id,uploader_name) AS uploader_key,
    dashboard_normalized_name(uploader_name) AS normalized_name
  FROM uploads WHERE (@shareId IS NULL OR share_id=@shareId)
)`;

interface Cursor { v: 1; filter: string; last: string[] }
function encodeCursor(filter: string, last: string[]): string {
  return Buffer.from(JSON.stringify({ v: 1, filter, last })).toString('base64url');
}
function decodeCursor(value: string | undefined, filter: string, type: 'uploaders' | 'uploads'): string[] | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new ContractValidationError('cursor');
  try {
    if (value.length > 1024 || !/^[A-Za-z0-9_-]+$/u.test(value)) throw invalid();
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw invalid();
    const data = JSON.parse(bytes.toString('utf8')) as Cursor;
    if (!data || Object.keys(data).sort().join(',') !== 'filter,last,v' || data.v !== 1 || data.filter !== filter
      || !Array.isArray(data.last) || data.last.length !== (type === 'uploaders' ? 1 : 2)
      || data.last.some((entry) => typeof entry !== 'string')) throw invalid();
    if (type === 'uploaders') {
      if (!/^(session:|member:|legacy:).{1,256}$/u.test(data.last[0])
        || [...data.last[0]].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw invalid();
    } else {
      const [time, id] = data.last;
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(time) || new Date(time).toISOString() !== time
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)) throw invalid();
    }
    return data.last;
  } catch { throw invalid(); }
}

/** SQL aggregates cover the entire scope, never the first page returned by listUploads. */
export class DashboardStore {
  constructor(private readonly db: Pick<UploaderDatabase, 'connection' | 'getShare'>,
    private readonly options: { clock?: () => Date; telemetry?: UploadTelemetryReader } = {}) {
    db.connection.function('dashboard_uploader_key', { deterministic: true }, (sender, member, share, name) => uploaderKey({
      sender_id: sender as string | null, member_id: member as string | null,
      share_id: share as string | null, uploader_name: name as string,
    }));
    db.connection.function('dashboard_normalized_name', { deterministic: true }, (name) => normalizedName(name as string));
  }
  private now(): string { return (this.options.clock?.() ?? new Date()).toISOString(); }
  private scope(query: AnalyticsQuery): { shareId: string | null; from: string | null; to: string | null } {
    if (query.shareId !== undefined && !this.db.getShare(query.shareId)) throw new DashboardNotFoundError();
    return { shareId: query.shareId ?? null, from: query.from ?? null, to: query.to ?? null };
  }
  analytics(input: AnalyticsQuery = {}): AnalyticsResponse {
    const query = analyticsQuerySchema.parse(input);
    const scope = this.scope(query);
    const row = this.db.connection.prepare(`${source} SELECT
      coalesce(sum(CASE WHEN ${completed} THEN 1 ELSE 0 END),0) AS files,
      coalesce(sum(CASE WHEN ${completed} THEN file_size ELSE 0 END),0) AS bytes,
      count(DISTINCT CASE WHEN ${completed} THEN uploader_key END) AS sender_groups,
      ${kindSql(completed)},
      coalesce(sum(CASE WHEN status IN ${ACTIVE} THEN 1 ELSE 0 END),0) AS active,
      coalesce(sum(CASE WHEN status='failed' THEN 1 ELSE 0 END),0) AS failed,
      coalesce(sum(CASE WHEN status='expired' THEN 1 ELSE 0 END),0) AS expired,
      coalesce(sum(CASE WHEN status='cancelled' THEN 1 ELSE 0 END),0) AS cancelled
      FROM source`).safeIntegers(true).get(scope) as Row;
    return { generatedAt: this.now(), scope,
      completed: { files: safe(row.files), bytes: safe(row.bytes), byKind: kinds(row), senderGroups: safe(row.sender_groups) },
      current: { active: safe(row.active), failed: safe(row.failed), expired: safe(row.expired), cancelled: safe(row.cancelled) } };
  }
  uploaders(input: UploadersQuery): UploadersResponse {
    const { cursor, ...filters } = input;
    const query = uploadersQuerySchema.parse({ ...filters, limit: String(input.limit), ...(cursor !== undefined ? { cursor } : {}) });
    const scope = this.scope(query);
    const filter = digest(['uploaders', scope]);
    const last = decodeCursor(query.cursor, filter, 'uploaders');
    const rows = this.db.connection.prepare(`${source}, ranked AS (
      SELECT *, row_number() OVER (PARTITION BY uploader_key ORDER BY created_at DESC,id DESC) AS recency FROM source
    ), grouped AS (
      SELECT uploader_key,
        max(CASE WHEN recency=1 THEN uploader_name END) AS display_name,
        max(CASE WHEN recency=1 THEN CASE WHEN sender_id IS NOT NULL THEN 'session' WHEN member_id IS NOT NULL THEN 'member' ELSE 'legacy_name' END END) AS identity_kind,
        count(DISTINCT normalized_name) AS name_variants,
        coalesce(sum(CASE WHEN ${completed} THEN 1 ELSE 0 END),0) AS files,
        coalesce(sum(CASE WHEN ${completed} THEN file_size ELSE 0 END),0) AS bytes,
        ${kindSql(completed)},
        sum(CASE WHEN status IN ${ACTIVE} THEN 1 ELSE 0 END) AS active,
        sum(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
        max(updated_at) AS last_activity
      FROM ranked GROUP BY uploader_key
      HAVING @from IS NULL OR files > 0 OR active > 0
    ) SELECT * FROM grouped WHERE (@last IS NULL OR uploader_key > @last)
      ORDER BY uploader_key ASC LIMIT @limit`).safeIntegers(true)
      .all({ ...scope, last: last?.[0] ?? null, limit: query.limit + 1 }) as Row[];
    const more = rows.length > query.limit;
    const page = rows.slice(0, query.limit);
    const uploaders = page.map((row): UploaderSummary => ({
      uploaderKey: row.uploader_key as string, identityKind: row.identity_kind as UploaderSummary['identityKind'],
      displayName: row.display_name as string, nameVariantCount: safe(row.name_variants),
      completedFiles: safe(row.files), completedBytes: safe(row.bytes), byKind: kinds(row),
      activeFiles: safe(row.active), failedFiles: safe(row.failed), lastActivityAt: row.last_activity as string,
    }));
    return { generatedAt: this.now(), uploaders, nextCursor: more ? encodeCursor(filter, [uploaders.at(-1)!.uploaderKey]) : null };
  }
  uploads(input: AdminUploadsQuery): AdminUploadsResponse {
    const { cursor, ...filters } = input;
    const query = adminUploadsQuerySchema.parse({ ...filters, limit: String(input.limit), ...(cursor !== undefined ? { cursor } : {}) });
    const { shareId } = this.scope(query);
    const filter = digest(['uploads', shareId, query.state]);
    const last = decodeCursor(query.cursor, filter, 'uploads');
    const stateSql = query.state === 'active' ? `status IN ${ACTIVE}` : query.state === 'terminal' ? `status IN ${TERMINAL}` : '1=1';
    const rows = this.db.connection.prepare(`${source} SELECT * FROM source WHERE ${stateSql}
      AND (@time IS NULL OR created_at < @time OR (created_at = @time AND id < @id))
      ORDER BY created_at DESC,id DESC LIMIT @limit`).all({ shareId, time: last?.[0] ?? null, id: last?.[1] ?? null, limit: query.limit + 1 }) as ReportingUpload[];
    const generatedAt = this.now();
    const page = rows.slice(0, query.limit);
    const uploads = page.map((row): AdminMonitoredUploadDto => {
      const sample = this.options.telemetry?.get(row) ?? null;
      const observed = sample && !isTerminal(row.status) ? observedUploadDtoSchema.parse({
        bytes: sample.bytes, phase: sample.phase, receivedAt: sample.receivedAt,
        freshness: Date.parse(generatedAt) - Date.parse(sample.receivedAt) <= 10_000 ? 'live' : 'stale',
      }) : null;
      if (observed && observed.bytes > row.file_size) throw new TypeError('Invalid observed size');
      return { id: row.id, shareId: row.share_id, uploaderKey: row.uploader_key, uploaderName: row.uploader_name,
        name: row.file_name, mimeType: row.mime_type, sizeBytes: row.file_size, state: row.status,
        googleOffset: row.google_offset, createdAt: row.created_at, completedAt: row.completed_at,
        lastErrorCode: row.last_error_code, observed };
    });
    const tail = page.at(-1);
    return { generatedAt, uploads, nextCursor: rows.length > query.limit ? encodeCursor(filter, [tail!.created_at, tail!.id]) : null };
  }
}
type ReportingUpload = Pick<UploadRecord, 'id' | 'share_id' | 'sender_id' | 'uploader_name' | 'file_name' | 'file_size' |
  'mime_type' | 'status' | 'google_offset' | 'created_at' | 'completed_at' | 'last_error_code'> & { uploader_key: string };

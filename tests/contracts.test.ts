import { describe, expect, it } from 'vitest';
import {
  ALLOWED_MIME_TYPES, MAX_FILE_BYTES, ContractValidationError,
  completeUploadRequestSchema, createShareRequestSchema, createUploadRequestSchema,
  idempotencyKeySchema, loginRequestSchema, legacyMemberLoginRequestSchema, memberUploadRequestSchema,
  normalizeFileName, normalizeFolderName, unlockShareRequestSchema, updateShareRequestSchema,
  adminMonitoredUploadDtoSchema, adminUploadsQuerySchema, adminUploadsResponseSchema,
  analyticsQuerySchema, analyticsResponseSchema, apiErrorResponseSchema, authResponseSchema, driveStatusQuerySchema,
  driveStatusResponseSchema, observedUploadDtoSchema, sessionResponseSchema,
  uploaderSummarySchema, uploadersQuerySchema, uploadersResponseSchema,
  uploadProgressRequestSchema, uploadProgressResponseSchema, uuidV4Schema,
} from '../shared/contracts.js';
import type { AdminShareDto, ApiContracts, ShareDto } from '../shared/contracts.js';

const file = { name: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 100 };
const id = '7d9e4bba-3f1d-46b1-a542-89a48948af42';
const now = '2026-11-04T10:00:00.000Z';
const later = '2026-11-05T10:00:00.000Z';
const kinds = { image: 1, video: 0, other: 0 };

describe('strict upload contracts', () => {
  it('accepts supported media and byte boundaries', () => {
    for (const mimeType of ALLOWED_MIME_TYPES) {
      expect(createUploadRequestSchema.parse({ ...file, mimeType, sizeBytes: MAX_FILE_BYTES })).toEqual({ ...file, mimeType, sizeBytes: MAX_FILE_BYTES });
    }
    expect(memberUploadRequestSchema.parse({ ...file, uploaderName: ' Alice ' })).toEqual({ ...file, uploaderName: 'Alice' });
  });
  it.each([0, -1, 0.5, MAX_FILE_BYTES + 1, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '100', null])('rejects invalid size %s', (sizeBytes) => {
    expect(createUploadRequestSchema.safeParse({ ...file, sizeBytes }).success).toBe(false);
  });
  it.each(['folderId', 'parentId', 'ownerId', 'uploadUrl', 'fileId', 'driveFileId', 'status', 'shareId', 'accountId', 'accountEmail'])('rejects injected %s', (field) => {
    expect(() => createUploadRequestSchema.parse({ ...file, [field]: 'attacker' })).toThrow(ContractValidationError);
    expect(() => memberUploadRequestSchema.parse({ ...file, uploaderName: 'Alice', [field]: 'attacker' })).toThrow(ContractValidationError);
  });
  it('rejects malformed bodies, missing fields and unsupported MIME', () => {
    for (const body of [null, [], 'text', {}, { ...file, mimeType: 'application/octet-stream' }, { ...file, mimeType: 'image/*' }, { ...file, name: undefined }]) {
      expect(createUploadRequestSchema.safeParse(body).success).toBe(false);
    }
    expect(memberUploadRequestSchema.safeParse({ ...file, uploaderName: ' ' }).success).toBe(false);
    expect(memberUploadRequestSchema.safeParse(file).success).toBe(false);
  });
  it('rejects custom prototypes, symbols and JSON prototype pollution keys', () => {
    expect(createUploadRequestSchema.safeParse(Object.create(file)).success).toBe(false);
    expect(createUploadRequestSchema.safeParse({ ...file, [Symbol('secret')]: 1 }).success).toBe(false);
    expect(createUploadRequestSchema.safeParse(JSON.parse('{"name":"a.jpg","mimeType":"image/jpeg","sizeBytes":1,"__proto__":{}}')).success).toBe(false);
  });
  it('normalizes Unicode and strips both path styles without removing harmless HTML text', () => {
    expect(normalizeFileName('C:\\fakepath\\cafe\u0301.jpg')).toBe('café.jpg');
    expect(normalizeFileName('../../photo.jpg')).toBe('photo.jpg');
    expect(normalizeFileName('<b>photo</b>.jpg')).toBe('b>.jpg');
    expect(normalizeFileName('<script>.jpg')).toBe('<script>.jpg');
    expect(normalizeFileName(`${'😀'.repeat(255)}`)).toHaveLength(510);
  });
  it.each(['', ' ', '.', '..', 'folder/', 'a\u0000.jpg', 'a\n.jpg', 'a\u007f.jpg', 'a'.repeat(256)])('rejects invalid file name', (name) => {
    expect(createUploadRequestSchema.safeParse({ ...file, name }).success).toBe(false);
  });
  it('requires UUID v4 idempotency keys and normalizes casing', () => {
    expect(idempotencyKeySchema.parse('7D9E4BBA-3F1D-46B1-A542-89A48948AF42')).toBe('7d9e4bba-3f1d-46b1-a542-89a48948af42');
    expect(idempotencyKeySchema.safeParse('arbitrary-key').success).toBe(false);
  });
});

describe('v2 progress contracts', () => {
  const sample = { sequence: 0, observedBytes: 0, phase: 'uploading' };
  it('allows zero and safe boundaries but never client-completed', () => {
    expect(uploadProgressRequestSchema.parse(sample)).toEqual(sample);
    expect(uploadProgressRequestSchema.parse({ ...sample, sequence: Number.MAX_SAFE_INTEGER, observedBytes: MAX_FILE_BYTES })).toMatchObject({ sequence: Number.MAX_SAFE_INTEGER });
    for (const field of ['sequence', 'observedBytes']) {
      for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
        expect(uploadProgressRequestSchema.safeParse({ ...sample, [field]: value }).success).toBe(false);
      }
    }
    expect(uploadProgressRequestSchema.safeParse({ ...sample, observedBytes: MAX_FILE_BYTES + 1 }).success).toBe(false);
    expect(uploadProgressRequestSchema.safeParse({ ...sample, phase: 'completed' }).success).toBe(false);
    expect(uploadProgressRequestSchema.safeParse({ ...sample, senderId: id }).success).toBe(false);
    expect(uploadProgressRequestSchema.safeParse({ ...sample, uploadUrl: 'secret' }).success).toBe(false);
  });
  it('validates server timestamps and acknowledgements', () => {
    expect(uploadProgressResponseSchema.parse({ accepted: false, receivedAt: null })).toEqual({ accepted: false, receivedAt: null });
    expect(uploadProgressResponseSchema.parse({ accepted: true, receivedAt: now })).toEqual({ accepted: true, receivedAt: now });
    for (const body of [{ accepted: true, receivedAt: null }, { accepted: 1, receivedAt: now }, { accepted: false, receivedAt: 'yesterday' }, { accepted: false, receivedAt: null, uploadUrl: 'secret' }]) {
      expect(uploadProgressResponseSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('v2 strict query contracts', () => {
  it('parses filters and defaults without lossy coercion', () => {
    expect(analyticsQuerySchema.parse(new URLSearchParams({ shareId: id, from: now, to: later }))).toEqual({ shareId: id, from: now, to: later });
    expect(uploadersQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(adminUploadsQuerySchema.parse(new URLSearchParams())).toEqual({ state: 'active', limit: 50 });
    expect(adminUploadsQuerySchema.parse({ shareId: id, state: 'terminal', limit: '100', cursor: 'e30' })).toEqual({ shareId: id, state: 'terminal', limit: 100, cursor: 'e30' });
    expect(driveStatusQuerySchema.parse({})).toEqual({});
    expect(driveStatusQuerySchema.parse({ shareId: id })).toEqual({ shareId: id });
  });
  it('rejects duplicate, nested and unknown query keys for every endpoint', () => {
    for (const schema of [analyticsQuerySchema, uploadersQuerySchema, adminUploadsQuerySchema, driveStatusQuerySchema]) {
      for (const input of [new URLSearchParams(`shareId=${id}&shareId=${id}`), { shareId: [id, id] }, { shareId: { value: id } }, { folderId: 'injected' }, { shareId: '' }]) {
        expect(schema.safeParse(input).success).toBe(false);
      }
    }
    expect(uploadersQuerySchema.safeParse(new URLSearchParams('limit=1&limit=2')).success).toBe(false);
    expect(adminUploadsQuerySchema.safeParse({ from: now }).success).toBe(false);
  });
  it('requires canonical UUIDv4 and real paired increasing UTC timestamps', () => {
    expect(uuidV4Schema.parse(id)).toBe(id);
    for (const shareId of [id.toUpperCase(), id.replace('-46b1-', '-16b1-'), 'not-an-id', 1]) {
      expect(analyticsQuerySchema.safeParse({ shareId }).success).toBe(false);
    }
    for (const filters of [{ from: now }, { to: later }, { from: now, to: now }, { from: later, to: now }, { from: '2026-02-30T00:00:00.000Z', to: later }, { from: '2026-11-04T10:00:00+00:00', to: later }, { from: null, to: later }]) {
      expect(analyticsQuerySchema.safeParse(filters).success).toBe(false);
    }
  });
  it('bounds pages and opaque cursor syntax/size', () => {
    for (const limit of ['0', '101', '-1', '1.5', '01', '1e2', 'Infinity', ' 2', 50, ['2']]) {
      expect(uploadersQuerySchema.safeParse({ limit }).success).toBe(false);
      expect(adminUploadsQuerySchema.safeParse({ limit }).success).toBe(false);
    }
    for (const cursor of ['', 'x'.repeat(1025), 'a', 'abc=', "'; DROP TABLE uploads", ['e30']]) {
      expect(uploadersQuerySchema.safeParse({ cursor }).success).toBe(false);
    }
    expect(adminUploadsQuerySchema.safeParse({ state: 'ready' }).success).toBe(false);
  });
});

describe('v2 response allowlists', () => {
  const analytics = {
    generatedAt: now, scope: { shareId: null, from: null, to: null },
    completed: { files: 1, bytes: 100, byKind: kinds, senderGroups: 1 },
    current: { active: 0, failed: 0, expired: 0, cancelled: 0 },
  };
  const uploader = {
    uploaderKey: `session:${id}`, identityKind: 'session', displayName: 'Alice', nameVariantCount: 1,
    completedFiles: 1, completedBytes: 100, byKind: kinds, activeFiles: 0, failedFiles: 0, lastActivityAt: now,
  };
  const observed = { bytes: 50, phase: 'uploading', receivedAt: now, freshness: 'live' };
  const upload = {
    id, shareId: id, uploaderKey: `session:${id}`, uploaderName: 'Alice', ...file, state: 'ready',
    googleOffset: 0, createdAt: now, completedAt: null, lastErrorCode: null, observed,
  };
  const drive = { generatedAt: now, scope: 'default', shareId: null, state: 'unknown', checkedAt: null, lastSuccessAt: null, stale: true, errorCode: null };
  it('roundtrips analytics, senders, monitoring and scoped Drive metadata', () => {
    expect(analyticsResponseSchema.parse(analytics)).toEqual(analytics);
    expect(uploaderSummarySchema.parse(uploader)).toEqual(uploader);
    const senders = { generatedAt: now, uploaders: [uploader], nextCursor: 'e30' };
    expect(uploadersResponseSchema.parse(senders)).toEqual(senders);
    const uploads = { generatedAt: now, uploads: [upload], nextCursor: null };
    expect(adminUploadsResponseSchema.parse(uploads)).toEqual(uploads);
    expect(driveStatusResponseSchema.parse(drive)).toEqual(drive);
    expect(driveStatusResponseSchema.parse({ ...drive, scope: 'share', shareId: id, state: 'connected', checkedAt: now, lastSuccessAt: now, stale: false })).toMatchObject({ shareId: id });
  });
  it('rejects unsafe aggregate numbers and malformed nested metadata', () => {
    for (const bytes of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, '100']) {
      expect(analyticsResponseSchema.safeParse({ ...analytics, completed: { ...analytics.completed, bytes } }).success).toBe(false);
      expect(uploaderSummarySchema.safeParse({ ...uploader, completedBytes: bytes }).success).toBe(false);
    }
    expect(analyticsResponseSchema.safeParse({ ...analytics, completed: { ...analytics.completed, byKind: { ...kinds, pdf: 1 } } }).success).toBe(false);
    expect(analyticsResponseSchema.safeParse({ ...analytics, scope: {} }).success).toBe(false);
    expect(uploaderSummarySchema.safeParse({ ...uploader, identityKind: 'email' }).success).toBe(false);
    expect(uploadersResponseSchema.safeParse({ generatedAt: now, uploaders: Array(101).fill(uploader), nextCursor: null }).success).toBe(false);
    expect(adminMonitoredUploadDtoSchema.safeParse({ ...upload, googleOffset: 101 }).success).toBe(false);
    expect(adminMonitoredUploadDtoSchema.safeParse({ ...upload, observed: { ...observed, bytes: 101 } }).success).toBe(false);
    expect(observedUploadDtoSchema.safeParse({ ...observed, phase: 'completed' }).success).toBe(false);
    expect(observedUploadDtoSchema.safeParse({ ...observed, freshness: 'fresh' }).success).toBe(false);
    expect(driveStatusResponseSchema.safeParse({ ...drive, scope: 'share' }).success).toBe(false);
    expect(driveStatusResponseSchema.safeParse({ ...drive, checkedAt: 'today' }).success).toBe(false);
    expect(driveStatusResponseSchema.safeParse({ ...drive, errorCode: 'RAW_GOOGLE_ERROR' }).success).toBe(false);
  });
  it.each(['uploadUrl', 'driveFileId', 'ciphertext', 'sessionHash', 'cookie', 'credential', 'senderId'])('rejects %s in new DTOs', (key) => {
    for (const [schema, value] of [
      [analyticsResponseSchema, analytics], [uploaderSummarySchema, uploader],
      [adminMonitoredUploadDtoSchema, upload], [driveStatusResponseSchema, drive],
    ] as const) {
      expect(schema.safeParse({ ...value, [key]: 'secret' }).success).toBe(false);
    }
    expect(adminMonitoredUploadDtoSchema.safeParse({ ...upload, observed: { ...observed, [key]: 'secret' } }).success).toBe(false);
  });
  it('preserves the error envelope and validates retry deadlines without a 60s clamp', () => {
    const error = { code: 'RATE_LIMITED', message: 'Try later', retryable: true, requestId: 'request-1', retryAfterMs: 3_600_000 };
    expect(apiErrorResponseSchema.parse({ error })).toEqual({ error });
    for (const patch of [{ code: 'RAW_ERROR' }, { retryAfterMs: Infinity }, { retryAfterMs: 0.5 }, { retryAfterMs: -1 }, { retryAfterMs: Number.MAX_SAFE_INTEGER + 1 }, { uploadUrl: 'secret' }, { retryable: 'true' }]) {
      expect(apiErrorResponseSchema.safeParse({ error: { ...error, ...patch } }).success).toBe(false);
    }
  });
  it('leaves existing create/session/complete/cancel response shapes compatible', () => {
    const session: ApiContracts['POST /api/uploads']['response'] = { id, state: 'ready', uploadUrl: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture', chunkSizeBytes: 8 * 1024 ** 2, leaseExpiresAt: later };
    const reissue: ApiContracts['POST /api/uploads/:id/session']['response'] = session;
    const completed: ApiContracts['POST /api/uploads/:id/complete']['response'] = { id, ...file, state: 'completed', googleOffset: 100, createdAt: now, completedAt: now, lastErrorCode: null };
    const cancel: ApiContracts['DELETE /api/uploads/:id']['response'] = { id, state: 'cancel_requested', upstreamRevoked: false };
    expect(reissue).toEqual(session);
    expect(completed.state).toBe('completed');
    expect(cancel.upstreamRevoked).toBe(false);
  });
});

describe('Admin share contracts', () => {
  const valid = { title: ' Team upload ', folderId: 'drive_folder-123' };
  it('defines create/update contracts and permits explicit passcode removal', () => {
    expect(createShareRequestSchema.parse(valid)).toEqual({ title: 'Team upload', folderId: valid.folderId });
    expect(createShareRequestSchema.parse({ ...valid, passcode: '1234', maxFileBytes: 100, expiresAt: null })).toMatchObject({ passcode: '1234', maxFileBytes: 100, expiresAt: null });
    expect(updateShareRequestSchema.parse({ passcode: null, active: false })).toEqual({ passcode: null, active: false });
    expect(updateShareRequestSchema.parse({ expiresAt: '2026-12-01T00:00:00.000Z' })).toEqual({ expiresAt: '2026-12-01T00:00:00.000Z' });
  });
  it('adds optional admin account selection without changing legacy output', () => {
    for (const accountId of ['env', id]) {
      expect(createShareRequestSchema.parse({ ...valid, accountId })).toEqual({ title: 'Team upload', folderId: valid.folderId, accountId });
      expect(createShareRequestSchema.parse({ title: 'Team', folderMode: 'auto', accountId })).toEqual({ title: 'Team', folderMode: 'auto', accountId });
    }
    for (const accountId of [null, undefined, '', 'ENV', id.toUpperCase(), 'not-an-id', [id]]) {
      expect(createShareRequestSchema.safeParse({ ...valid, accountId }).success).toBe(false);
    }
    expect(updateShareRequestSchema.safeParse({ accountId: id }).success).toBe(false);
  });
  it('accepts explicit auto/manual modes while preserving legacy manual output', () => {
    expect(createShareRequestSchema.parse({ ...valid, folderMode: 'manual' })).toEqual({ title: 'Team upload', folderMode: 'manual', folderId: valid.folderId });
    const auto = { title: 'Ngày hội gia đình 2026', folderMode: 'auto', passcode: '1234', maxFileBytes: 100, expiresAt: later };
    expect(createShareRequestSchema.parse(auto)).toEqual(auto);
    expect(createShareRequestSchema.parse({ title: ' Team ', folderMode: 'auto' })).toEqual({ title: 'Team', folderMode: 'auto' });
  });
  it('rejects missing, unknown or conflicting modes and destinations', () => {
    for (const body of [
      { title: 'Team' }, { title: 'Team', folderMode: 'manual' },
      { ...valid, folderMode: 'auto' },
      { title: 'Team', folderMode: 'auto', folderId: undefined },
      { title: 'Team', folderMode: 'auto', folderId: null },
      { title: 'Team', folderMode: 'auto', folderId: '' },
      ...['AUTO', 'unknown', '', null, undefined, 1, ['auto']].map((folderMode) => ({ ...valid, folderMode })),
    ]) {
      expect(createShareRequestSchema.safeParse(body).success).toBe(false);
    }
    for (const field of ['parentId', 'credentials', 'url', 'folderName', 'Idempotency-Key']) {
      for (const body of [valid, { title: 'Team', folderMode: 'auto' }]) {
        expect(createShareRequestSchema.safeParse({ ...body, [field]: 'injected' }).success).toBe(false);
      }
    }
    expect(updateShareRequestSchema.safeParse({ folderMode: 'auto' }).success).toBe(false);
  });
  it('bounds manual IDs to 200 ASCII identifier characters without accepting URLs', () => {
    for (const folderMode of [undefined, 'manual']) {
      const body = { title: 'Team', ...(folderMode ? { folderMode } : {}) };
      for (const folderId of ['a', 'A_z-09', 'a'.repeat(200)]) {
        expect(createShareRequestSchema.parse({ ...body, folderId }).folderId).toBe(folderId);
      }
      for (const folderId of ['', 'a'.repeat(201), 'a'.repeat(256), ' id ', 'café', 'folder/id', 'folder\\id', 'https://drive.google.com/drive/folders/id', null, undefined, ['id']]) {
        expect(createShareRequestSchema.safeParse({ ...body, folderId }).success).toBe(false);
      }
    }
  });
  it('shares trim/NFC auto-name normalization without changing manual title semantics', () => {
    const raw = '  Ngày hội 😀 "Team"  ';
    const normalized = raw.trim().normalize('NFC');
    expect(normalizeFolderName(raw)).toBe(normalized);
    expect(createShareRequestSchema.parse({ title: raw, folderMode: 'auto' }).title).toBe(normalized);
    expect(createShareRequestSchema.parse({ ...valid, title: raw }).title).toBe(raw.trim());
    for (const title of ['.', '..', 'folder/name', 'folder\\name']) {
      expect(createShareRequestSchema.parse({ ...valid, title }).title).toBe(title);
    }
    expect(normalizeFolderName('😀'.repeat(100))).toHaveLength(200);
    expect(normalizeFolderName('a'.repeat(200))).toHaveLength(200);
  });
  it('rejects invalid auto names before or after NFC and controls in all titles', () => {
    for (const title of ['', '   ', '.', '..', ' . ', ' .. ', 'folder/name', 'folder\\name', 'a'.repeat(201), '😀'.repeat(101), 'é'.repeat(101), '̈́'.repeat(101), null, undefined, 1]) {
      expect(() => normalizeFolderName(title)).toThrow(ContractValidationError);
      expect(createShareRequestSchema.safeParse({ title, folderMode: 'auto' }).success).toBe(false);
    }
    for (const code of [...Array.from({ length: 32 }, (_, index) => index), 127]) {
      const title = `Team${String.fromCharCode(code)}`;
      expect(() => normalizeFolderName(title)).toThrow(ContractValidationError);
      expect(createShareRequestSchema.safeParse({ title, folderMode: 'auto' }).success).toBe(false);
      expect(createShareRequestSchema.safeParse({ ...valid, title }).success).toBe(false);
      expect(updateShareRequestSchema.safeParse({ title }).success).toBe(false);
    }
  });
  it('validates common fields in auto mode as strictly as manual mode', () => {
    const auto = { title: 'Team', folderMode: 'auto' };
    for (const fields of [{ passcode: '' }, { passcode: null }, { maxFileBytes: 0 }, { maxFileBytes: '100' }, { expiresAt: 'tomorrow' }, { expiresAt: undefined }]) {
      expect(createShareRequestSchema.safeParse({ ...auto, ...fields }).success).toBe(false);
    }
  });
  it('does not accept hashes, caller-assigned slugs or folder changes', () => {
    for (const field of ['passcodeHash', 'slug', 'id', 'createdAt', 'active']) {
      expect(createShareRequestSchema.safeParse({ ...valid, [field]: 'x' }).success).toBe(false);
    }
    expect(updateShareRequestSchema.safeParse({ folderId: 'different' }).success).toBe(false);
    expect(updateShareRequestSchema.safeParse({}).success).toBe(false);
  });
  it('rejects invalid timestamps, limits and passcodes', () => {
    for (const expiresAt of ['tomorrow', '2026-02-30T00:00:00.000Z', '2026-12-01', 123, undefined]) {
      expect(createShareRequestSchema.safeParse({ ...valid, expiresAt }).success).toBe(false);
    }
    expect(createShareRequestSchema.safeParse({ ...valid, maxFileBytes: 0 }).success).toBe(false);
    expect(createShareRequestSchema.safeParse({ ...valid, passcode: '' }).success).toBe(false);
    expect(updateShareRequestSchema.safeParse({ active: 1 }).success).toBe(false);
    expect(createShareRequestSchema.safeParse({ ...valid, folderId: 'https://drive.google.com/foo' }).success).toBe(false);
  });
  it('separates public share metadata from admin-only folder metadata at type level', () => {
    const publicShare: ShareDto = {
      id: 'id', slug: 'team', title: 'Team', maxFileBytes: 100,
      expiresAt: null, createdAt: '2026-11-03T10:00:00.000Z', active: true, requiresPasscode: true,
    };
    const adminShare: AdminShareDto = { ...publicShare, folderId: 'folder' };
    const response: ApiContracts['POST /api/admin/shares']['response'] = adminShare;
    expect(Object.keys(publicShare)).not.toContain('passcodeHash');
    expect(response.folderId).toBe('folder');
  });
});

describe('auth and empty mutation bodies', () => {
  it('matches password-only runtime auth and keeps the member parser explicitly legacy', () => {
    expect(loginRequestSchema.parse({ password: ' secret ' })).toEqual({ password: ' secret ' });
    expect(loginRequestSchema.parse({ password: '\u0000secret' })).toEqual({ password: '\u0000secret' });
    expect(loginRequestSchema.safeParse({ username: 'alice', password: 'secret' }).success).toBe(false);
    expect(legacyMemberLoginRequestSchema.parse({ username: ' Alice ', password: ' secret ' })).toEqual({ username: 'alice', password: ' secret ' });
    for (const password of ['', undefined, 123, '😀'.repeat(257)]) {
      expect(loginRequestSchema.safeParse({ password }).success).toBe(false);
    }
    expect(loginRequestSchema.parse({ password: '😀'.repeat(256) }).password).toHaveLength(512);
    const response: ApiContracts['POST /api/auth/login']['response'] = { role: 'admin', csrfToken: 'csrf' };
    expect(authResponseSchema.parse(response)).toEqual(response);
    expect(sessionResponseSchema.parse(response)).toEqual(response);
    expect(authResponseSchema.safeParse({ ...response, member: { id: 'legacy' } }).success).toBe(false);
    expect(authResponseSchema.safeParse({ ...response, role: 'share' }).success).toBe(false);
  });
  it('validates passcode and rejects file IDs in completion payloads', () => {
    expect(unlockShareRequestSchema.parse({ passcode: '1234' })).toEqual({ passcode: '1234' });
    expect(unlockShareRequestSchema.safeParse({ passcode: '1234', shareId: 'other' }).success).toBe(false);
    expect(completeUploadRequestSchema.parse({})).toEqual({});
    expect(completeUploadRequestSchema.safeParse({ fileId: 'client-trusted-id' }).success).toBe(false);
    expect(completeUploadRequestSchema.safeParse(null).success).toBe(false);
  });
  it('exposes only safe validation errors, not credential values', () => {
    const parsed = legacyMemberLoginRequestSchema.safeParse({ username: 'alice', password: '\u0000secret' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.message).toBe('Invalid request field: password');
      expect(parsed.error.message).not.toContain('secret');
    }
  });
});

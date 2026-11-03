import { describe, expect, it } from 'vitest';
import {
  ALLOWED_MIME_TYPES, MAX_FILE_BYTES, ContractValidationError,
  completeUploadRequestSchema, createShareRequestSchema, createUploadRequestSchema,
  idempotencyKeySchema, loginRequestSchema, memberUploadRequestSchema,
  normalizeFileName, unlockShareRequestSchema, updateShareRequestSchema,
} from '../shared/contracts.js';
import type { AdminShareDto, ApiContracts, ShareDto } from '../shared/contracts.js';

const file = { name: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 100 };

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
  it.each(['folderId', 'parentId', 'ownerId', 'uploadUrl', 'fileId', 'driveFileId', 'status', 'shareId'])('rejects injected %s', (field) => {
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

describe('Admin share contracts', () => {
  const valid = { title: ' Team upload ', folderId: 'drive_folder-123' };
  it('defines create/update contracts and permits explicit passcode removal', () => {
    expect(createShareRequestSchema.parse(valid)).toEqual({ title: 'Team upload', folderId: valid.folderId });
    expect(createShareRequestSchema.parse({ ...valid, passcode: '1234', maxFileBytes: 100, expiresAt: null })).toMatchObject({ passcode: '1234', maxFileBytes: 100, expiresAt: null });
    expect(updateShareRequestSchema.parse({ passcode: null, active: false })).toEqual({ passcode: null, active: false });
    expect(updateShareRequestSchema.parse({ expiresAt: '2026-12-01T00:00:00.000Z' })).toEqual({ expiresAt: '2026-12-01T00:00:00.000Z' });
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
  it('normalizes usernames but never trims passwords', () => {
    expect(loginRequestSchema.parse({ username: ' Alice ', password: ' secret ' })).toEqual({ username: 'alice', password: ' secret ' });
    expect(loginRequestSchema.safeParse({ username: 'alice', password: 'secret', role: 'admin' }).success).toBe(false);
    expect(loginRequestSchema.safeParse({ username: ' ', password: 'secret' }).success).toBe(false);
  });
  it('validates passcode and rejects file IDs in completion payloads', () => {
    expect(unlockShareRequestSchema.parse({ passcode: '1234' })).toEqual({ passcode: '1234' });
    expect(unlockShareRequestSchema.safeParse({ passcode: '1234', shareId: 'other' }).success).toBe(false);
    expect(completeUploadRequestSchema.parse({})).toEqual({});
    expect(completeUploadRequestSchema.safeParse({ fileId: 'client-trusted-id' }).success).toBe(false);
    expect(completeUploadRequestSchema.safeParse(null).success).toBe(false);
  });
  it('exposes only safe validation errors, not credential values', () => {
    const parsed = loginRequestSchema.safeParse({ username: 'alice', password: '\u0000secret' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.message).toBe('Invalid request field: password');
      expect(parsed.error.message).not.toContain('secret');
    }
  });
});

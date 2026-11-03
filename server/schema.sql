-- Migration 1. Executed atomically by db.ts; never run network calls in a transaction.
CREATE TABLE members (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL UNIQUE CHECK (username = lower(trim(username)) AND length(username) BETWEEN 1 AND 64),
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  disabled_at TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE auth_sessions (
  id_hash TEXT PRIMARY KEY NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  csrf_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE INDEX auth_sessions_member ON auth_sessions(member_id);
CREATE TABLE shares (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE CHECK (length(slug) BETWEEN 1 AND 128 AND slug NOT GLOB '*[^a-zA-Z0-9_-]*'),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  folder_id TEXT NOT NULL CHECK (length(folder_id) BETWEEN 1 AND 256),
  passcode_hash TEXT,
  max_file_bytes INTEGER NOT NULL DEFAULT 10737418240 CHECK (max_file_bytes BETWEEN 1 AND 10737418240),
  expires_at TEXT,
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
) STRICT;
CREATE TABLE uploads (
  id TEXT PRIMARY KEY NOT NULL,
  share_id TEXT REFERENCES shares(id) ON DELETE RESTRICT,
  member_id TEXT REFERENCES members(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  drive_file_id TEXT UNIQUE,
  uploader_name TEXT NOT NULL CHECK (length(trim(uploader_name)) BETWEEN 1 AND 120),
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  file_size INTEGER NOT NULL CHECK (file_size BETWEEN 1 AND 10737418240),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/gif','image/webp','image/avif','image/heic','image/heif','video/mp4','video/quicktime','video/webm','video/x-matroska')),
  status TEXT NOT NULL DEFAULT 'allocating' CHECK (status IN ('allocating','initiating','ready','verifying','completed','retryable_error','expired','cancel_requested','cancelled','failed')),
  google_offset INTEGER NOT NULL DEFAULT 0 CHECK (google_offset BETWEEN 0 AND file_size),
  reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes IN (0, file_size)),
  session_ciphertext TEXT,
  session_iv TEXT,
  session_tag TEXT,
  key_version INTEGER,
  lease_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  last_error_code TEXT,
  CHECK (share_id IS NOT NULL OR member_id IS NOT NULL),
  CHECK ((status = 'completed' AND completed_at IS NOT NULL AND google_offset = file_size AND drive_file_id IS NOT NULL) OR (status <> 'completed' AND completed_at IS NULL)),
  CHECK (status NOT IN ('completed','cancelled','expired','failed') OR reserved_bytes = 0),
  CHECK ((session_ciphertext IS NULL AND session_iv IS NULL AND session_tag IS NULL AND key_version IS NULL) OR (session_ciphertext IS NOT NULL AND session_iv IS NOT NULL AND session_tag IS NOT NULL AND key_version IS NOT NULL AND key_version > 0)),
  CHECK (status NOT IN ('completed','cancelled','expired','failed') OR session_ciphertext IS NULL)
) STRICT;
-- A member owns idempotency when supplied, otherwise the share scopes it.
CREATE UNIQUE INDEX uploads_member_key ON uploads(member_id, idempotency_key) WHERE member_id IS NOT NULL;
CREATE UNIQUE INDEX uploads_share_key ON uploads(share_id, idempotency_key) WHERE member_id IS NULL;
CREATE INDEX uploads_share_created ON uploads(share_id, created_at);
CREATE INDEX uploads_status_lease ON uploads(status, lease_expires_at);
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY NOT NULL,
  occurred_at TEXT NOT NULL,
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  upload_id TEXT REFERENCES uploads(id) ON DELETE SET NULL,
  event TEXT NOT NULL,
  outcome TEXT NOT NULL,
  request_id TEXT NOT NULL
) STRICT;
CREATE INDEX audit_events_time ON audit_events(occurred_at);

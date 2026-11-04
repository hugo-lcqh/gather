-- Migration 3. Additive durable share creation; existing shares/uploads are untouched.
-- Executed atomically by db.ts, without network calls or asynchronous work.
CREATE TABLE share_creation_requests (
  idempotency_key TEXT PRIMARY KEY NOT NULL CHECK (
    length(idempotency_key) = 36 AND length(CAST(idempotency_key AS BLOB)) = 36
    AND idempotency_key NOT GLOB '*[^0-9a-f-]*'
    AND substr(idempotency_key, 9, 1) = '-' AND substr(idempotency_key, 14, 1) = '-'
    AND substr(idempotency_key, 19, 1) = '-' AND substr(idempotency_key, 24, 1) = '-'
    AND length(replace(idempotency_key, '-', '')) = 32
    AND substr(idempotency_key, 15, 1) = '4'
    AND substr(idempotency_key, 20, 1) IN ('8', '9', 'a', 'b')
  ),
  request_id TEXT NOT NULL UNIQUE CHECK (
    length(request_id) = 36 AND length(CAST(request_id AS BLOB)) = 36
    AND request_id NOT GLOB '*[^0-9a-f-]*'
    AND substr(request_id, 9, 1) = '-' AND substr(request_id, 14, 1) = '-'
    AND substr(request_id, 19, 1) = '-' AND substr(request_id, 24, 1) = '-'
    AND length(replace(request_id, '-', '')) = 32
    AND substr(request_id, 15, 1) = '4'
    AND substr(request_id, 20, 1) IN ('8', '9', 'a', 'b')
  ),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64 AND length(CAST(request_hash AS BLOB)) = 64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  folder_mode TEXT NOT NULL CHECK (folder_mode IN ('auto', 'manual')),
  parent_folder_id TEXT CHECK (parent_folder_id IS NULL OR (length(parent_folder_id) BETWEEN 1 AND 200 AND parent_folder_id NOT GLOB '*[^a-zA-Z0-9_-]*')),
  folder_id TEXT CHECK (folder_id IS NULL OR (length(folder_id) BETWEEN 1 AND 200 AND folder_id NOT GLOB '*[^a-zA-Z0-9_-]*')),
  folder_name TEXT CHECK (folder_name IS NULL OR (length(trim(folder_name)) BETWEEN 1 AND 200 AND folder_name NOT IN ('.', '..') AND instr(folder_name, '/') = 0 AND instr(folder_name, char(92)) = 0)),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  passcode_hash TEXT,
  max_file_bytes INTEGER NOT NULL CHECK (max_file_bytes BETWEEN 1 AND 10737418240),
  expires_at TEXT,
  -- No shares FK: these identifiers are reserved before the share exists, and
  -- completed records must survive share deletion as idempotency tombstones.
  share_id TEXT NOT NULL UNIQUE CHECK (
    length(share_id) = 36 AND length(CAST(share_id AS BLOB)) = 36
    AND share_id NOT GLOB '*[^0-9a-f-]*'
    AND substr(share_id, 9, 1) = '-' AND substr(share_id, 14, 1) = '-'
    AND substr(share_id, 19, 1) = '-' AND substr(share_id, 24, 1) = '-'
    AND length(replace(share_id, '-', '')) = 32
    AND substr(share_id, 15, 1) = '4'
    AND substr(share_id, 20, 1) IN ('8', '9', 'a', 'b')
  ),
  share_slug TEXT NOT NULL UNIQUE CHECK (length(share_slug) BETWEEN 1 AND 128 AND share_slug NOT GLOB '*[^a-zA-Z0-9_-]*'),
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed')),
  lease_token TEXT CHECK (lease_token IS NULL OR (
    length(lease_token) = 36 AND length(CAST(lease_token AS BLOB)) = 36
    AND lease_token NOT GLOB '*[^0-9a-f-]*'
    AND substr(lease_token, 9, 1) = '-' AND substr(lease_token, 14, 1) = '-'
    AND substr(lease_token, 19, 1) = '-' AND substr(lease_token, 24, 1) = '-'
    AND length(replace(lease_token, '-', '')) = 32
    AND substr(lease_token, 15, 1) = '4'
    AND substr(lease_token, 20, 1) IN ('8', '9', 'a', 'b')
  )),
  lease_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((folder_mode = 'auto' AND parent_folder_id IS NOT NULL AND folder_name IS NOT NULL)
    OR (folder_mode = 'manual' AND folder_id IS NOT NULL AND parent_folder_id IS NULL AND folder_name IS NULL)),
  CHECK ((lease_token IS NULL AND lease_expires_at IS NULL) OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (state <> 'completed' OR (folder_id IS NOT NULL AND lease_token IS NULL AND lease_expires_at IS NULL))
) STRICT;
CREATE INDEX share_creation_requests_state_lease ON share_creation_requests(state, lease_expires_at);

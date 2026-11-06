-- Migration 4. Additive multi-Google destinations; executed atomically by db.ts.
-- NULL account_id always means the legacy env account, never a deleted account.
CREATE TABLE google_accounts (
  id TEXT PRIMARY KEY NOT NULL CHECK (
    length(id) = 36 AND length(CAST(id AS BLOB)) = 36
    AND id NOT GLOB '*[^0-9a-f-]*'
    AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-'
    AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'
    AND length(replace(id, '-', '')) = 32
    AND substr(id, 15, 1) = '4' AND substr(id, 20, 1) IN ('8', '9', 'a', 'b')
  ),
  email TEXT NOT NULL,
  display_name TEXT NOT NULL,
  permission_id TEXT NOT NULL CHECK (length(permission_id) > 0),
  oauth_client_id TEXT NOT NULL CHECK (length(oauth_client_id) > 0),
  -- Persist the allocated ID before the root POST, including while provisioning.
  root_folder_id TEXT NOT NULL CHECK (length(root_folder_id) BETWEEN 1 AND 256 AND root_folder_id NOT GLOB '*[^a-zA-Z0-9_-]*'),
  root_folder_request_id TEXT NOT NULL CHECK (
    length(root_folder_request_id) = 36 AND length(CAST(root_folder_request_id AS BLOB)) = 36
    AND root_folder_request_id NOT GLOB '*[^0-9a-f-]*'
    AND substr(root_folder_request_id, 9, 1) = '-' AND substr(root_folder_request_id, 14, 1) = '-'
    AND substr(root_folder_request_id, 19, 1) = '-' AND substr(root_folder_request_id, 24, 1) = '-'
    AND length(replace(root_folder_request_id, '-', '')) = 32
    AND substr(root_folder_request_id, 15, 1) = '4' AND substr(root_folder_request_id, 20, 1) IN ('8', '9', 'a', 'b')
  ),
  token_ciphertext TEXT CHECK (token_ciphertext IS NULL OR length(token_ciphertext) > 0),
  token_iv TEXT CHECK (token_iv IS NULL OR length(token_iv) > 0),
  token_tag TEXT CHECK (token_tag IS NULL OR length(token_tag) > 0),
  key_version INTEGER CHECK (key_version IS NULL OR key_version > 0),
  status TEXT NOT NULL CHECK (status IN ('provisioning','active','needs_reauth','deleted')),
  disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status = 'deleted' OR (token_ciphertext IS NOT NULL AND token_iv IS NOT NULL AND token_tag IS NOT NULL AND key_version IS NOT NULL)),
  CHECK (is_default = 0 OR (status = 'active' AND disabled = 0))
) STRICT;
CREATE UNIQUE INDEX google_accounts_permission ON google_accounts(permission_id);
CREATE UNIQUE INDEX google_accounts_one_default ON google_accounts(is_default) WHERE is_default = 1;

CREATE TABLE google_oauth_client (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT NOT NULL CHECK (length(client_id) > 0),
  secret_ciphertext TEXT NOT NULL CHECK (length(secret_ciphertext) > 0),
  secret_iv TEXT NOT NULL CHECK (length(secret_iv) > 0),
  secret_tag TEXT NOT NULL CHECK (length(secret_tag) > 0),
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE google_oauth_states (
  state_hash TEXT PRIMARY KEY NOT NULL CHECK (length(state_hash) = 64 AND length(CAST(state_hash AS BLOB)) = 64 AND state_hash NOT GLOB '*[^0-9a-f]*'),
  nonce_hash TEXT NOT NULL CHECK (length(nonce_hash) = 64 AND length(CAST(nonce_hash AS BLOB)) = 64 AND nonce_hash NOT GLOB '*[^0-9a-f]*'),
  verifier_ciphertext TEXT NOT NULL CHECK (length(verifier_ciphertext) > 0),
  verifier_iv TEXT NOT NULL CHECK (length(verifier_iv) > 0),
  verifier_tag TEXT NOT NULL CHECK (length(verifier_tag) > 0),
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  expires_at TEXT NOT NULL
) STRICT;
CREATE INDEX google_oauth_states_expiry ON google_oauth_states(expires_at);

-- NO ACTION preserves historical account references after logical deletion.
ALTER TABLE shares ADD COLUMN account_id TEXT REFERENCES google_accounts(id);
ALTER TABLE share_creation_requests ADD COLUMN account_id TEXT REFERENCES google_accounts(id);
ALTER TABLE uploads ADD COLUMN account_id TEXT REFERENCES google_accounts(id);
-- Legacy member-only uploads have no inferable destination. Leave NULL and fail
-- closed at use, rather than inventing an env folder or following a live share.
ALTER TABLE uploads ADD COLUMN folder_id TEXT CHECK (folder_id IS NULL OR length(folder_id) BETWEEN 1 AND 256);
UPDATE uploads SET folder_id = (SELECT folder_id FROM shares WHERE shares.id = uploads.share_id);
CREATE INDEX shares_account ON shares(account_id);
CREATE INDEX share_creation_requests_account ON share_creation_requests(account_id);
CREATE INDEX uploads_account_status ON uploads(account_id, status);

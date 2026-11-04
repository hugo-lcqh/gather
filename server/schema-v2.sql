-- Migration 2. Executed atomically by db.ts; legacy uploads retain a NULL sender.
-- No auth_sessions FK: sender identities belong to ephemeral share sessions.
ALTER TABLE uploads ADD COLUMN sender_id TEXT CHECK (
  sender_id IS NULL OR (
    length(sender_id) = 36 AND length(CAST(sender_id AS BLOB)) = 36
    AND sender_id NOT GLOB '*[^0-9a-f-]*'
    AND substr(sender_id, 9, 1) = '-' AND substr(sender_id, 14, 1) = '-'
    AND substr(sender_id, 19, 1) = '-' AND substr(sender_id, 24, 1) = '-'
    AND length(replace(sender_id, '-', '')) = 32
    AND substr(sender_id, 15, 1) = '4'
    AND substr(sender_id, 20, 1) IN ('8', '9', 'a', 'b')
  )
);
CREATE INDEX uploads_sender_created ON uploads(sender_id, created_at, id);
CREATE INDEX uploads_completed_time ON uploads(completed_at, id) WHERE status = 'completed';
CREATE INDEX uploads_active_updated ON uploads(updated_at, id) WHERE reserved_bytes > 0;

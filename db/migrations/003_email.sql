-- Milestone 4: email channel.

-- Per-message channel details, e.g. for email: subject, message_id, in_reply_to, references, from_name.
ALTER TABLE messages ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}';

-- Files received with inbound messages (e.g. utility bill PDFs for Milestone 5).
CREATE TABLE attachments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  message_id    uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename      text NOT NULL,
  content_type  text NOT NULL,
  size_bytes    int NOT NULL,
  content       bytea NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX attachments_message_idx ON attachments (message_id);
CREATE INDEX attachments_client_created_idx ON attachments (client_id, created_at DESC);

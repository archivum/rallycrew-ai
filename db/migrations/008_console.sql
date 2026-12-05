-- Agent console: who may sign in, magic-link sign-ins, feedback on agent messages,
-- the daily digest, and audit entries linked to their conversation (for timelines).

CREATE TABLE console_users (
  email       text PRIMARY KEY CHECK (email = lower(email)),
  role        text NOT NULL CHECK (role IN ('operator', 'client')),
  client_id   uuid REFERENCES clients(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'operator') = (client_id IS NULL))
);

CREATE TABLE console_logins (
  token_hash  text PRIMARY KEY,
  email       text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE feedback (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id    uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id     uuid REFERENCES agents(id) ON DELETE SET NULL,
  message_id   uuid REFERENCES messages(id) ON DELETE SET NULL,
  author       text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('flag', 'teach')),
  note         text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);
CREATE INDEX feedback_open_idx ON feedback (status, created_at DESC);
CREATE INDEX feedback_message_idx ON feedback (message_id);

CREATE TABLE digests_sent (
  day      date PRIMARY KEY,
  sent_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE audit_log ADD COLUMN conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL;
CREATE INDEX audit_log_conversation_idx ON audit_log (conversation_id, created_at);

-- Link existing entries: by the message they answered or sent, or by their approval.
UPDATE audit_log a SET conversation_id = m.conversation_id
  FROM messages m
 WHERE a.conversation_id IS NULL AND m.provider_message_id IN (a.detail->>'in_reply_to', a.detail->>'provider_message_id', a.detail->>'message_id');
UPDATE audit_log a SET conversation_id = ap.conversation_id
  FROM approvals ap
 WHERE a.conversation_id IS NULL AND ap.id::text = a.detail->>'approval_id';

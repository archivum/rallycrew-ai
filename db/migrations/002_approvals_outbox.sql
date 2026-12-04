-- Milestone 3: approvals and the outbox.

-- An approval goes to every approver of the client (approver_person_id NULL), or to one
-- specific approver. The person who actually decided is decided_by_person_id.
ALTER TABLE approvals
  ALTER COLUMN approver_person_id DROP NOT NULL,
  ADD COLUMN conversation_id      uuid REFERENCES conversations(id) ON DELETE CASCADE,
  ADD COLUMN requester            text,          -- address of the person waiting on the decision
  ADD COLUMN summary              text NOT NULL DEFAULT '',
  ADD COLUMN expires_at           timestamptz NOT NULL DEFAULT now() + interval '48 hours',
  ADD COLUMN decided_by_person_id uuid REFERENCES people(id),
  ADD COLUMN decision_note        text,
  ADD COLUMN replaced_by          uuid REFERENCES approvals(id);

COMMENT ON COLUMN approvals.approver_person_id IS 'A specific approver, or NULL for any approver of the client';
COMMENT ON COLUMN approvals.payload IS '{"on_approve": {"body": ...}, "on_reject": {"body": ...}}: messages to the requester';

-- 'edited': replaced by a revised approval (replaced_by) after an EDIT reply.
ALTER TABLE approvals DROP CONSTRAINT approvals_status_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'edited'));

-- Approvers reply to the agent's number, which identifies the client, so a code only has
-- to be unique among the client's pending approvals.
DROP INDEX approvals_pending_code_idx;
CREATE UNIQUE INDEX approvals_pending_code_idx ON approvals (client_id, code) WHERE status = 'pending';
CREATE INDEX approvals_pending_expiry_idx ON approvals (expires_at) WHERE status = 'pending';
CREATE INDEX approvals_conversation_idx ON approvals (conversation_id, status);

-- Messages waiting to be sent, e.g. held until quiet hours end.
CREATE TABLE outbox (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id            uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id             uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  channel_id           uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  conversation_id      uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  to_address           text NOT NULL,
  body                 text NOT NULL,
  reason               text NOT NULL,
  send_after           timestamptz NOT NULL,
  status               text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts             int NOT NULL DEFAULT 0,
  last_error           text,
  provider_message_id  text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  sent_at              timestamptz
);
CREATE INDEX outbox_due_idx ON outbox (send_after) WHERE status = 'pending';

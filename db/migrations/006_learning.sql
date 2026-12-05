-- Agents learn: facts and contacts an agent is told become proposed updates that a
-- person approves (YES by text) before they reach its knowledge or contact list.
-- Onboarding is a focused burst of the same thing.

ALTER TABLE agents DROP CONSTRAINT agents_status_check;
ALTER TABLE agents ADD CONSTRAINT agents_status_check
  CHECK (status IN ('active', 'paused', 'archived', 'onboarding'));

CREATE TABLE onboarding_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id    uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id     uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  address      text NOT NULL,            -- phone or email the person is onboarded on
  channel_type text NOT NULL CHECK (channel_type IN ('sms', 'whatsapp', 'email')),
  questions    jsonb NOT NULL,           -- [{id, topic, question, required}]
  covered      text[] NOT NULL DEFAULT '{}',
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'submitted', 'cancelled')),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE UNIQUE INDEX onboarding_one_active_idx ON onboarding_sessions (agent_id, lower(address)) WHERE status = 'active';
CREATE INDEX onboarding_client_idx ON onboarding_sessions (client_id, started_at DESC);

CREATE TABLE agent_updates (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id    uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id     uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  session_id   uuid REFERENCES onboarding_sessions(id) ON DELETE SET NULL,
  proposed_by  text NOT NULL,            -- address of the person who said it
  kind         text NOT NULL CHECK (kind IN ('fact', 'contact')),
  payload      jsonb NOT NULL,
  -- staged: collected during onboarding, not yet sent for approval
  status       text NOT NULL CHECK (status IN ('staged', 'pending', 'applied', 'rejected', 'expired')),
  approval_id  uuid REFERENCES approvals(id) ON DELETE SET NULL,
  decided_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz
);
CREATE INDEX agent_updates_session_idx ON agent_updates (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX agent_updates_client_idx ON agent_updates (client_id, created_at DESC);

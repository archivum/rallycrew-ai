-- Rally Crew platform: initial schema.
-- Every tenant-scoped row carries client_id. `people` is the one exception:
-- a person can belong to many clients, and the link lives in client_people.

CREATE TABLE clients (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE,
  legal_name  text NOT NULL,
  timezone    text NOT NULL DEFAULT 'America/Toronto',
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE people (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  phone       text UNIQUE,   -- E.164
  email       text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE client_people (
  client_id   uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  person_id   uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('owner', 'approver', 'staff', 'tenant', 'guest', 'worker', 'customer')),
  metadata    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, person_id, role)
);

CREATE TABLE agents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  slug        text NOT NULL,
  template    text NOT NULL CHECK (template IN ('property_manager', 'invoicing', 'intake')),
  config      jsonb NOT NULL DEFAULT '{}',
  knowledge   text NOT NULL DEFAULT '',
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, slug)
);

CREATE TABLE channels (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id      uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  type          text NOT NULL CHECK (type IN ('sms', 'whatsapp', 'email')),
  address       text NOT NULL,  -- E.164 number or email address
  provider      text NOT NULL,  -- 'twilio', 'cloudflare'
  provider_ref  text,           -- e.g. Twilio subaccount SID that owns the number
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (type, address)
);

CREATE TABLE connections (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id              uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  provider               text NOT NULL CHECK (provider IN ('ownerrez', 'hospitable', 'quickbooks', 'gmail_forward')),
  encrypted_credentials  bytea,
  status                 text NOT NULL DEFAULT 'active',
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id        uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id         uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  counterpart      text NOT NULL,  -- phone or email of the other side
  person_id        uuid REFERENCES people(id),
  last_message_at  timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_id, counterpart)
);

CREATE TABLE messages (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id            uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  conversation_id      uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction            text NOT NULL CHECK (direction IN ('in', 'out')),
  body                 text NOT NULL,
  provider_message_id  text UNIQUE,  -- dedupes provider webhook retries
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conversation_created_idx ON messages (conversation_id, created_at DESC);

CREATE TABLE approvals (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id           uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id            uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  approver_person_id  uuid NOT NULL REFERENCES people(id),
  code                text NOT NULL,
  action_type         text NOT NULL,
  payload             jsonb NOT NULL DEFAULT '{}',
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  created_at          timestamptz NOT NULL DEFAULT now(),
  decided_at          timestamptz
);
-- A code is only unique among an approver's pending approvals.
CREATE UNIQUE INDEX approvals_pending_code_idx ON approvals (approver_person_id, code) WHERE status = 'pending';

CREATE TABLE audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid REFERENCES clients(id) ON DELETE CASCADE,
  agent_id    uuid REFERENCES agents(id) ON DELETE SET NULL,
  action      text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_client_created_idx ON audit_log (client_id, created_at DESC);

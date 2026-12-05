-- Persona profile: the agent's photo, served publicly for email signatures and contact cards.
CREATE TABLE agent_assets (
  agent_id     uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  client_id    uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('avatar')),
  content_type text NOT NULL,
  bytes        bytea NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, kind)
);

-- One contact card (name + photo) per agent per phone number, sent with the first text.
CREATE TABLE contact_cards_sent (
  agent_id   uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  client_id  uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  address    text NOT NULL,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, address)
);

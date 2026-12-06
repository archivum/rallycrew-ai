-- What the platform costs and earns, per client and per agent.
--   usage_events:   every Claude call, with the price at the time (exact).
--   provider_costs: actual daily bills per client from providers (Twilio usage of the client's subaccount).
--   platform_costs: fixed monthly costs shared by every client (Railway, Cloudflare, domains).
--   client_fees:    what each client pays per month; a new row from a date changes it, keeping history.
-- SMS costs before the actual bill arrives are estimated from the messages table, so nothing else is stored for them.

CREATE TABLE usage_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id          uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id           uuid REFERENCES agents(id) ON DELETE SET NULL,
  conversation_id    uuid REFERENCES conversations(id) ON DELETE SET NULL,
  provider           text NOT NULL DEFAULT 'anthropic',
  purpose            text NOT NULL,
  model              text,
  input_tokens       integer NOT NULL DEFAULT 0,
  output_tokens      integer NOT NULL DEFAULT 0,
  cache_write_tokens integer NOT NULL DEFAULT 0,
  cache_read_tokens  integer NOT NULL DEFAULT 0,
  cost_usd           numeric(12,6) NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_events_client_idx ON usage_events (client_id, created_at);
CREATE INDEX usage_events_agent_idx ON usage_events (agent_id, created_at);

CREATE TABLE provider_costs (
  client_id   uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  day         date NOT NULL,
  provider    text NOT NULL,
  category    text NOT NULL,           -- twilio: totalprice, sms, phonenumbers
  amount_usd  numeric(12,4) NOT NULL,
  quantity    numeric,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, day, provider, category)
);

CREATE TABLE platform_costs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  monthly_usd  numeric(10,2) NOT NULL CHECK (monthly_usd >= 0),
  starts_on    date NOT NULL DEFAULT current_date,
  ends_on      date,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE client_fees (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id       uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  monthly_amount  numeric(10,2) NOT NULL CHECK (monthly_amount >= 0),
  currency        text NOT NULL DEFAULT 'CAD' CHECK (currency IN ('CAD', 'USD')),
  starts_on       date NOT NULL DEFAULT current_date,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX client_fees_client_idx ON client_fees (client_id, starts_on DESC);

ALTER TABLE clients ADD COLUMN target_margin numeric(4,3) NOT NULL DEFAULT 0.80 CHECK (target_margin >= 0 AND target_margin < 1);

-- Platform settings, e.g. usd_cad (the exchange rate the console converts with).
CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

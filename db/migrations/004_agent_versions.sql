-- Every change to an agent's profile (config + knowledge) becomes a numbered version,
-- whatever made the change: the seed, the profile script or a manual UPDATE.
-- Who and why come from session settings, e.g.
--   SET LOCAL rallycrew.actor = 'jan'; SET LOCAL rallycrew.note = 'new checkout time';
CREATE TABLE agent_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  agent_id    uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version     int NOT NULL,
  config      jsonb NOT NULL,
  knowledge   text NOT NULL,
  changed_by  text,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);
CREATE INDEX agent_versions_client_idx ON agent_versions (client_id, agent_id, version DESC);

CREATE FUNCTION record_agent_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Serialize concurrent edits of the same agent so version numbers don't collide.
  PERFORM pg_advisory_xact_lock(hashtext('agent_versions:' || NEW.id::text));
  INSERT INTO agent_versions (client_id, agent_id, version, config, knowledge, changed_by, note)
  VALUES (
    NEW.client_id, NEW.id,
    COALESCE((SELECT max(version) FROM agent_versions WHERE agent_id = NEW.id), 0) + 1,
    NEW.config, NEW.knowledge,
    NULLIF(current_setting('rallycrew.actor', true), ''),
    NULLIF(current_setting('rallycrew.note', true), '')
  );
  RETURN NEW;
END $$;

CREATE TRIGGER agents_version_on_insert AFTER INSERT ON agents
  FOR EACH ROW EXECUTE FUNCTION record_agent_version();
CREATE TRIGGER agents_version_on_update AFTER UPDATE OF config, knowledge ON agents
  FOR EACH ROW WHEN (OLD.config IS DISTINCT FROM NEW.config OR OLD.knowledge IS DISTINCT FROM NEW.knowledge)
  EXECUTE FUNCTION record_agent_version();

-- Agents that already exist start at version 1.
INSERT INTO agent_versions (client_id, agent_id, version, config, knowledge, changed_by, note)
SELECT client_id, id, 1, config, knowledge, 'migration', 'profile when version history was turned on' FROM agents;

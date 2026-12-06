// Pass --reset-profile to overwrite Kira's profile and knowledge with the demo ones.
const RESET = process.argv.includes('--reset-profile');
// Pass --no-sms to skip the SMS channel (staging: Kira's number is live in production).
const NO_SMS = process.argv.includes('--no-sms');

// Idempotent demo seed: client `lechi` (Quiet Luxury Real Estate, Mike Le Chi's company), agent `lechi.pm`, SMS channel on SEED_TEST_NUMBER,
// and SEED_OWNER_PHONE as the owner/approver.
import pg from 'pg';
import { KIRA_CONFIG, KIRA_KNOWLEDGE } from './seeds/lechi.js';

const { DATABASE_URL, SEED_TEST_NUMBER, SEED_OWNER_PHONE } = process.env;
const EMAIL_ADDRESS = 'kira@agents.rallycrew.ai';
const E164 = /^\+[1-9]\d{6,14}$/;

for (const [name, value] of Object.entries({ DATABASE_URL, SEED_OWNER_PHONE, ...(NO_SMS ? {} : { SEED_TEST_NUMBER }) })) {
  if (!value) {
    console.error(`${name} is not set`);
    process.exit(1);
  }
}
for (const [name, value] of Object.entries({ SEED_OWNER_PHONE, ...(NO_SMS ? {} : { SEED_TEST_NUMBER }) })) {
  if (!E164.test(value!)) {
    console.error(`${name} must be E.164, e.g. +14165551234`);
    process.exit(1);
  }
}

const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  await db.query(`SELECT set_config('rallycrew.actor', 'seed', true), set_config('rallycrew.note', $1, true)`, [RESET ? 'reset to demo profile' : 'seed']);
  const client = await db.query<{ id: string }>(
    `INSERT INTO clients (slug, legal_name, display_name, timezone) VALUES ('lechi', 'Quiet Luxury Real Estate', 'Quiet Luxury Real Estate', 'America/Toronto')
     ON CONFLICT (slug) DO UPDATE SET legal_name = EXCLUDED.legal_name, display_name = EXCLUDED.display_name RETURNING id`,
  );
  const clientId = client.rows[0].id;

  const owner = await db.query<{ id: string }>(
    `INSERT INTO people (name, phone) VALUES ('Jan (demo owner)', $1)
     ON CONFLICT (phone) DO UPDATE SET name = people.name RETURNING id`,
    [SEED_OWNER_PHONE],
  );
  const ownerId = owner.rows[0].id;
  for (const role of ['owner', 'approver']) {
    await db.query(
      `INSERT INTO client_people (client_id, person_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [clientId, ownerId, role],
    );
  }

  // Profile and knowledge are only filled in when empty, so re-seeding never overwrites edits.
  const agent = await db.query<{ id: string }>(
    `INSERT INTO agents (client_id, slug, template, config, knowledge, status) VALUES ($1, 'pm', 'property_manager', $2, $3, 'onboarding')
     ON CONFLICT (client_id, slug) DO UPDATE SET
       template = EXCLUDED.template,
       config = CASE WHEN $4 OR agents.config = '{}'::jsonb THEN EXCLUDED.config ELSE agents.config END,
       knowledge = CASE WHEN $4 OR agents.knowledge = '' THEN EXCLUDED.knowledge ELSE agents.knowledge END
     RETURNING id`,
    [clientId, KIRA_CONFIG, KIRA_KNOWLEDGE, RESET],
  );
  const agentId = agent.rows[0].id;

  if (!NO_SMS) {
    await db.query(
      `INSERT INTO channels (client_id, agent_id, type, address, provider) VALUES ($1, $2, 'sms', $3, 'twilio')
       ON CONFLICT (type, address) DO UPDATE SET client_id = EXCLUDED.client_id, agent_id = EXCLUDED.agent_id`,
      [clientId, agentId, SEED_TEST_NUMBER],
    );
  }
  // Customer-facing address uses the persona name; internal names stay {client-slug}.{agent-slug}.
  await db.query(
    `INSERT INTO channels (client_id, agent_id, type, address, provider) VALUES ($1, $2, 'email', $3, 'cloudflare')
     ON CONFLICT (type, address) DO UPDATE SET client_id = EXCLUDED.client_id, agent_id = EXCLUDED.agent_id`,
    [clientId, agentId, EMAIL_ADDRESS],
  );
  await db.query('COMMIT');
  if (RESET) console.log('Reset Kira profile and knowledge to the demo version.');
  console.log(`Seeded lechi.pm: client ${clientId}, agent ${agentId}, sms ${NO_SMS ? '(none)' : SEED_TEST_NUMBER}, email ${EMAIL_ADDRESS}`);
} catch (err) {
  await db.query('ROLLBACK');
  throw err;
} finally {
  await db.end();
}

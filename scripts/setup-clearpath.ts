// Sets up client `clearpath` (Clear Path) and agent `clearpath.ops` (Sophie): her SMS number,
// her email address, and an owner/approver. Safe to re-run: profile and knowledge are only
// filled in when empty, so later edits are never overwritten.
//   npm run setup:clearpath -- --phone +13658164164 --subaccount AC... [--approver +1...]
// --approver defaults to SEED_OWNER_PHONE (Jan, for testing). Swap in Mike and Bez with
// `npm run people` once Jan has tested.
import pg from 'pg';
import { SOPHIE_CONFIG, SOPHIE_KNOWLEDGE } from './seeds/clearpath.js';

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const E164 = /^\+[1-9]\d{6,14}$/;
const fail = (m: string): never => { console.error(m); process.exit(1); };

const DATABASE_URL = process.env.DATABASE_URL ?? fail('DATABASE_URL is not set');
const phone = flag('--phone');
const subaccount = flag('--subaccount');
const approver = flag('--approver') ?? process.env.SEED_OWNER_PHONE;
const EMAIL = 'sophie@agents.rallycrew.ai';

if (phone && !E164.test(phone)) fail('--phone must be E.164');
if (approver && !E164.test(approver)) fail('--approver must be E.164');

const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  await db.query(`SELECT set_config('rallycrew.actor', 'setup-clearpath', true), set_config('rallycrew.note', 'setup', true)`);
  const clientId = (await db.query<{ id: string }>(
    `INSERT INTO clients (slug, legal_name, display_name, timezone) VALUES ('clearpath', 'Clear Path', 'Clear Path', 'America/Toronto')
     ON CONFLICT (slug) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
  )).rows[0].id;

  const agentId = (await db.query<{ id: string }>(
    `INSERT INTO agents (client_id, slug, template, config, knowledge, status) VALUES ($1, 'ops', 'invoicing', $2, $3, 'onboarding')
     ON CONFLICT (client_id, slug) DO UPDATE SET template = EXCLUDED.template,
       config = CASE WHEN agents.config = '{}'::jsonb THEN EXCLUDED.config ELSE agents.config END,
       knowledge = CASE WHEN agents.knowledge = '' THEN EXCLUDED.knowledge ELSE agents.knowledge END
     RETURNING id`,
    [clientId, SOPHIE_CONFIG, SOPHIE_KNOWLEDGE],
  )).rows[0].id;

  if (phone) {
    await db.query(
      `INSERT INTO channels (client_id, agent_id, type, address, provider, provider_ref) VALUES ($1, $2, 'sms', $3, 'twilio', $4)
       ON CONFLICT (type, address) DO UPDATE SET client_id = EXCLUDED.client_id, agent_id = EXCLUDED.agent_id, provider_ref = COALESCE(EXCLUDED.provider_ref, channels.provider_ref)`,
      [clientId, agentId, phone, subaccount ?? null],
    );
  }
  // Addresses are globally unique: this fails if another client already holds sophie@.
  await db.query(
    `INSERT INTO channels (client_id, agent_id, type, address, provider) VALUES ($1, $2, 'email', $3, 'cloudflare')
     ON CONFLICT (type, address) DO NOTHING`,
    [clientId, agentId, EMAIL],
  );
  const holder = await db.query<{ agent_id: string }>(`SELECT agent_id FROM channels WHERE type = 'email' AND address = $1`, [EMAIL]);
  if (holder.rows[0]?.agent_id !== agentId) fail(`${EMAIL} already belongs to another agent`);

  if (approver) {
    const found = await db.query<{ id: string }>(`SELECT id FROM people WHERE phone = $1`, [approver]);
    const personId = found.rows[0]?.id
      ?? (await db.query<{ id: string }>(`INSERT INTO people (name, phone) VALUES ('Jan (demo owner)', $1) RETURNING id`, [approver])).rows[0].id;
    for (const role of ['owner', 'approver']) {
      await db.query(`INSERT INTO client_people (client_id, person_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [clientId, personId, role]);
    }
  }
  await db.query('COMMIT');
  console.log(`clearpath.ops ready: client ${clientId}, agent ${agentId}, sms ${phone ?? '(unchanged)'}, email ${EMAIL}, owner/approver ${approver ?? '(none)'}`);
} catch (err) {
  await db.query('ROLLBACK');
  throw err;
} finally {
  await db.end();
}

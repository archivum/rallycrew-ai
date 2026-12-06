// Sets up the TaxAtoZ demo: client `aats`, agent `aats.intake` (Katie), her SMS number and
// email address, an owner/approver, fictional clients, and a week of made-up history so the
// console looks lived-in. Safe to re-run: history is only added when none exists.
//   npm run demo:aats -- --phone +13655139370 --subaccount AC... --approver +1416...
//   npm run demo:aats -- --reset-history     (delete and rebuild the made-up history)
//   npm run demo:aats -- --remove-history    (delete it, e.g. before go-live)
import pg from 'pg';
import { DEMO_CONTACTS, KATIE_CONFIG, KATIE_KNOWLEDGE, TEST_CLIENT } from './seeds/aats.js';

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const E164 = /^\+[1-9]\d{6,14}$/;
const fail = (m: string): never => { console.error(m); process.exit(1); };

const DATABASE_URL = process.env.DATABASE_URL ?? fail('DATABASE_URL is not set');
const phone = flag('--phone');
const subaccount = flag('--subaccount');
const approver = flag('--approver') ?? process.env.SEED_OWNER_PHONE;
const EMAIL = 'katie@agents.rallycrew.ai';
const DEMO = 'demo-aats-'; // provider_message_id prefix marking made-up history

if (phone && !E164.test(phone)) fail('--phone must be E.164');
if (approver && !E164.test(approver)) fail('--approver must be E.164');

type Item =
  | { in: string; at: number; subject?: string }
  | { out: string; at: number; subject?: string }
  | { event: string; at: number; detail: Record<string, unknown> };
interface Thread { who: string; channel: 'sms' | 'email'; items: Item[]; approval?: { code: string; summary: string; at: number; status: 'approved' | 'rejected'; decidedAfterMin: number } }

const D = 24 * 60; // minutes per day; `at` = minutes before now
const THREADS: Thread[] = [
  {
    who: 'Maria Santos', channel: 'sms',
    items: [
      { in: 'Hi, quick question. I bought a pre-construction condo this year that I\'m renting out. Can I still get the HST rebate on it?', at: 6 * D + 300 },
      { event: 'escalate_to_owner', at: 6 * D + 299, detail: { summary: 'Maria Santos asks whether she qualifies for the GST/HST new residential rental property rebate on a pre-construction condo she bought in 2026 and now rents out.', urgent: false } },
      { out: 'Good question, Maria. That depends on the details of the purchase, so one of our accountants will look at it and get back to you. Could you email me the purchase agreement and the statement of adjustments when you have a moment?', at: 6 * D + 299 },
      { in: 'Sure, will send tonight', at: 6 * D + 280 },
      { event: 'no_reply', at: 6 * D + 280, detail: { reason: 'acknowledgement, nothing to answer' } },
    ],
  },
  {
    who: 'Marco Bellini', channel: 'email',
    items: [
      { in: 'Hi Katie,\n\nAttached is the November bank statement for Bellini Contracting.\n\nMarco', at: 2 * D + 600, subject: 'November statement' },
      { out: 'Hi Marco,\n\nThanks, the November bank statement for Bellini Contracting came through.\n\nTo finish November we still need the credit card statement and the supplier receipts over $500. Whenever you can send those is great.\n\nBest,\nKatie', at: 2 * D + 598, subject: 'Re: November statement' },
      { in: 'Will get the receipts from the office on Monday.', at: 2 * D + 420, subject: 'Re: November statement' },
      { out: 'Perfect, thank you Marco. I\'ll keep an eye out for them.\n\nKatie', at: 2 * D + 418, subject: 'Re: November statement' },
    ],
  },
  {
    who: 'Dr. Sarah Chen', channel: 'sms',
    items: [
      { in: 'Hello, I\'m a dentist with a professional corporation and I\'m looking to move my bookkeeping and year-end to a new firm. Do you work with dental practices?', at: 4 * D + 120 },
      { out: 'Hi, this is Katie at TaxAtoZ. Yes, we work with many physicians and dentists, including professional corporations, for bookkeeping, year-end and tax. May I have your name?', at: 4 * D + 119 },
      { in: 'Sarah Chen. Year end is January 31.', at: 4 * D + 110 },
      { out: 'Thanks, Dr. Chen. The best first step is a free 30-minute consultation with one of our accountants. I have Tuesday at 2:00pm or Thursday at 10:00am. Would either work?', at: 4 * D + 109 },
      { in: 'Thursday 10 is good, by phone please', at: 4 * D + 95 },
      { out: 'Let me confirm that time and get back to you shortly.', at: 4 * D + 94 },
      { out: 'You\'re booked for a free phone consultation Thursday at 10:00am. Our accountant will call you at this number. If you have last year\'s financial statements and corporate return handy, that helps.', at: 4 * D + 80 },
      { in: 'Thank you!', at: 4 * D + 75 },
      { event: 'no_reply', at: 4 * D + 75, detail: { reason: 'thank-you after a confirmation' } },
    ],
    approval: { code: 'A2', summary: 'Book Dr. Sarah Chen (dentist, professional corporation, year end Jan 31) for a free phone consultation Thursday 10:00am about moving her bookkeeping and year-end.', at: 4 * D + 94, status: 'approved', decidedAfterMin: 13 },
  },
  {
    who: 'Linda Moreau', channel: 'sms',
    items: [
      { out: 'Hi Linda, it\'s Katie from TaxAtoZ. For your 2026 return we have your pension slips and notice of assessment. We\'re still missing your medical receipts and donation receipts, whenever you\'re ready.', at: 1 * D + 240 },
      { in: 'Oh thank you dear. Can I drop them off at the office?', at: 1 * D + 200 },
      { out: 'Of course. We\'re at 246 Drewry Ave, open Monday to Friday, 8:30 to 5.', at: 1 * D + 199 },
      { in: 'I\'ll come Friday morning', at: 1 * D + 190 },
      { out: 'Sounds good, see you then.', at: 1 * D + 189 },
    ],
  },
  {
    who: 'Ahmed Rahimi', channel: 'sms',
    items: [
      { in: 'Got a letter from CRA saying I owe $2,140 for 2025. Do I have to pay it? It says 30 days', at: 300 },
      { event: 'escalate_to_owner', at: 299, detail: { summary: 'Ahmed Rahimi (Rahimi Tech Inc.) received a CRA letter saying he owes $2,140 for 2025, payable in 30 days, and asks whether he has to pay it. Urgent-ish: 30-day deadline.', urgent: true } },
      { out: 'Thanks for letting me know, Ahmed. One of our accountants will review it and get back to you today. Could you send me a photo or scan of the letter, all pages?', at: 299 },
    ],
  },
  {
    who: 'Kevin Liu (prospect)', channel: 'sms',
    items: [
      { in: 'Hi do you guys do taxes for Amazon sellers? Just started my store this year', at: 3 * D + 500 },
      { out: 'Hi, this is Katie at TaxAtoZ. Yes, we help self-employed people and small businesses, including online sellers. Is the store set up as a sole proprietorship or a corporation?', at: 3 * D + 499 },
      { in: 'Not sure honestly. Should I incorporate?', at: 3 * D + 490 },
      { event: 'escalate_to_owner', at: 3 * D + 489, detail: { summary: 'Prospect Kevin Liu started an Amazon store in 2026, unsure of his business structure, asks whether he should incorporate.', urgent: false } },
      { out: 'That\'s a great question for one of our accountants, since it depends on your numbers and plans. The easiest way is a free 30-minute consultation. I have Tuesday at 11:30am or Thursday at 3:30pm. Would either work?', at: 3 * D + 489 },
      { in: 'Tuesday 11:30', at: 3 * D + 470 },
      { out: 'Let me confirm that time and get back to you shortly.', at: 3 * D + 469 },
      { out: 'Sorry, Tuesday at 11:30 has just been taken. I can do Tuesday at 2:00pm or Thursday at 10:00am instead. Would one of those work?', at: 3 * D + 450 },
      { in: 'Thursday 10 then', at: 3 * D + 400 },
      { out: 'Let me confirm that time and get back to you shortly.', at: 3 * D + 399 },
      { out: 'You\'re booked for Thursday at 10:00am, a free 30-minute call with one of our accountants. Have a rough idea of your sales and costs so far ready if you can.', at: 3 * D + 380 },
    ],
    approval: { code: 'A4', summary: 'Book Kevin Liu (new Amazon seller, unsure whether to incorporate) for a free consultation Tuesday 11:30am.', at: 3 * D + 469, status: 'rejected', decidedAfterMin: 19 },
  },
];

const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();
try {
  await db.query('BEGIN');
  await db.query(`SELECT set_config('rallycrew.actor', 'demo-aats', true), set_config('rallycrew.note', 'demo setup', true)`);
  const clientId = (await db.query<{ id: string }>(
    `INSERT INTO clients (slug, legal_name, display_name, timezone) VALUES ('aats', 'Advanced Accounting & Tax Solutions Inc.', 'Advanced Accounting & Tax Solutions Inc.', 'America/Toronto')
     ON CONFLICT (slug) DO UPDATE SET legal_name = EXCLUDED.legal_name, display_name = EXCLUDED.display_name RETURNING id`,
  )).rows[0].id;

  // Profile and knowledge are only filled in when empty, so re-running never overwrites edits.
  const agentId = (await db.query<{ id: string }>(
    `INSERT INTO agents (client_id, slug, template, config, knowledge, status) VALUES ($1, 'intake', 'intake', $2, $3, 'onboarding')
     ON CONFLICT (client_id, slug) DO UPDATE SET template = EXCLUDED.template,
       config = CASE WHEN agents.config = '{}'::jsonb THEN EXCLUDED.config ELSE agents.config END,
       knowledge = CASE WHEN agents.knowledge = '' THEN EXCLUDED.knowledge ELSE agents.knowledge END
     RETURNING id`,
    [clientId, KATIE_CONFIG, KATIE_KNOWLEDGE],
  )).rows[0].id;

  let smsChannelId: string | null = null;
  if (phone) {
    smsChannelId = (await db.query<{ id: string }>(
      `INSERT INTO channels (client_id, agent_id, type, address, provider, provider_ref) VALUES ($1, $2, 'sms', $3, 'twilio', $4)
       ON CONFLICT (type, address) DO UPDATE SET client_id = EXCLUDED.client_id, agent_id = EXCLUDED.agent_id, provider_ref = COALESCE(EXCLUDED.provider_ref, channels.provider_ref)
       RETURNING id`,
      [clientId, agentId, phone, subaccount ?? null],
    )).rows[0].id;
  } else {
    smsChannelId = (await db.query<{ id: string }>(`SELECT id FROM channels WHERE agent_id = $1 AND type = 'sms'`, [agentId])).rows[0]?.id ?? null;
  }
  const emailChannelId = (await db.query<{ id: string }>(
    `INSERT INTO channels (client_id, agent_id, type, address, provider) VALUES ($1, $2, 'email', $3, 'cloudflare')
     ON CONFLICT (type, address) DO UPDATE SET client_id = EXCLUDED.client_id, agent_id = EXCLUDED.agent_id RETURNING id`,
    [clientId, agentId, EMAIL],
  )).rows[0].id;

  /** Adds a person to the client in a role (people are global: found by phone or email). */
  const person = async (name: string, ph: string | null, em: string | null, role: string, notes: string | null) => {
    const found = await db.query<{ id: string }>(
      `SELECT id FROM people WHERE ($1::text IS NOT NULL AND phone = $1) OR ($2::text IS NOT NULL AND lower(email) = lower($2)) LIMIT 1`, [ph, em],
    );
    const id = found.rows[0]?.id ?? (await db.query<{ id: string }>(`INSERT INTO people (name, phone, email) VALUES ($1, $2, lower($3)) RETURNING id`, [name, ph, em])).rows[0].id;
    await db.query(
      `INSERT INTO client_people (client_id, person_id, role, metadata) VALUES ($1, $2, $3, $4)
       ON CONFLICT (client_id, person_id, role) DO UPDATE SET metadata = client_people.metadata || EXCLUDED.metadata`,
      [clientId, id, role, notes ? { notes, demo: true } : {}],
    );
    return id;
  };

  let approverId: string | null = null;
  if (approver) {
    approverId = await person('Jan (demo owner)', approver, null, 'owner', null);
    await person('Jan (demo owner)', approver, null, 'approver', null);
  } else {
    approverId = (await db.query<{ person_id: string }>(`SELECT person_id FROM client_people WHERE client_id = $1 AND role = 'approver' LIMIT 1`, [clientId])).rows[0]?.person_id ?? null;
  }
  const contactIds = new Map<string, { id: string; phone: string | null; email: string | null }>();
  for (const c of DEMO_CONTACTS) contactIds.set(c.name, { id: await person(c.name, c.phone, c.email, c.role, c.notes), phone: c.phone, email: c.email });
  // Jan's test address plays an existing client; its name is shared with other clients' records, so it says it's a test.
  await db.query(`UPDATE people SET name = $2 WHERE lower(email) = lower($1)`, [TEST_CLIENT.email, TEST_CLIENT.name]);
  await person(TEST_CLIENT.name, null, TEST_CLIENT.email, 'customer', TEST_CLIENT.notes);

  // ---- made-up history ----
  const removeHistory = async () => {
    const { rows } = await db.query<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM messages WHERE client_id = $1 AND provider_message_id LIKE $2`, [clientId, `${DEMO}%`],
    );
    const ids = rows.map((r) => r.conversation_id);
    if (!ids.length) return 0;
    await db.query(`DELETE FROM audit_log WHERE client_id = $1 AND conversation_id = ANY($2)`, [clientId, ids]);
    await db.query(`DELETE FROM approvals WHERE client_id = $1 AND conversation_id = ANY($2)`, [clientId, ids]);
    await db.query(`DELETE FROM conversations WHERE client_id = $1 AND id = ANY($2)`, [clientId, ids]);
    return ids.length;
  };
  if (args.includes('--remove-history') || args.includes('--reset-history')) console.log(`Removed ${await removeHistory()} made-up conversation(s).`);

  const has = (await db.query(`SELECT 1 FROM messages WHERE client_id = $1 AND provider_message_id LIKE $2 LIMIT 1`, [clientId, `${DEMO}%`])).rowCount;
  // The made-up history needs her SMS channel; without one (e.g. on staging) it's skipped.
  if (!has && !smsChannelId) console.log('No SMS channel for Katie, so no made-up history (pass --phone to add it).');
  if (!has && smsChannelId && !args.includes('--remove-history')) {
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    let n = 0;
    for (const t of THREADS) {
      // Kevin is a prospect: not on file, so he's an unknown number.
      const known = contactIds.get(t.who);
      const counterpart = t.channel === 'email' ? known!.email! : known?.phone ?? '+14165550146';
      const channelId = t.channel === 'email' ? emailChannelId : smsChannelId;
      const last = Math.min(...t.items.map((i) => i.at));
      const convId = (await db.query<{ id: string }>(
        `INSERT INTO conversations (client_id, agent_id, channel_id, counterpart, person_id, last_message_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (channel_id, counterpart) DO UPDATE SET last_message_at = EXCLUDED.last_message_at RETURNING id`,
        [clientId, agentId, channelId, counterpart, known?.id ?? null, ago(last), ago(Math.max(...t.items.map((i) => i.at)))],
      )).rows[0].id;
      let approvalId: string | null = null;
      if (t.approval && approverId) {
        const a = t.approval;
        approvalId = (await db.query<{ id: string }>(
          `INSERT INTO approvals (client_id, agent_id, conversation_id, requester, code, action_type, summary, payload, status, created_at, decided_at, expires_at, decided_by_person_id)
           VALUES ($1, $2, $3, $4, $5, 'booking', $6, '{}', $7, $8::timestamptz, $9, $8::timestamptz + interval '48 hours', $10) RETURNING id`,
          [clientId, agentId, convId, counterpart, a.code, a.summary, a.status, ago(a.at), ago(a.at - a.decidedAfterMin), approverId],
        )).rows[0].id;
        await db.query(`INSERT INTO audit_log (client_id, agent_id, conversation_id, action, detail, created_at) VALUES ($1, $2, $3, 'request_approval', $4, $5)`,
          [clientId, agentId, convId, { approval_id: approvalId, code: a.code, action_type: 'booking', summary: a.summary, requester: counterpart, demo: true }, ago(a.at)]);
        await db.query(`INSERT INTO audit_log (client_id, agent_id, conversation_id, action, detail, created_at) VALUES ($1, $2, $3, 'approval_decided', $4, $5)`,
          [clientId, agentId, convId, { approval_id: approvalId, code: a.code, status: a.status, by: approverId, demo: true }, ago(a.at - a.decidedAfterMin)]);
      }
      for (const it of t.items) {
        if ('event' in it) {
          await db.query(`INSERT INTO audit_log (client_id, agent_id, conversation_id, action, detail, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
            [clientId, agentId, convId, it.event, { ...it.detail, demo: true }, ago(it.at)]);
          continue;
        }
        const out = 'out' in it;
        await db.query(
          `INSERT INTO messages (client_id, conversation_id, direction, body, provider_message_id, created_at, metadata) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [clientId, convId, out ? 'out' : 'in', out ? it.out : it.in, `${DEMO}${++n}`, ago(it.at), it.subject ? { subject: it.subject } : {}],
        );
      }
    }
    console.log(`Added ${THREADS.length} made-up conversations.`);
  }

  await db.query('COMMIT');
  console.log(`aats.intake ready: client ${clientId}, agent ${agentId}, sms ${phone ?? '(unchanged)'}, email ${EMAIL}, approver ${approver ?? '(none)'}`);
} catch (err) {
  await db.query('ROLLBACK');
  throw err;
} finally {
  await db.end();
}

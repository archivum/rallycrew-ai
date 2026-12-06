// Runs the Postgres store against a throwaway local Postgres: `npm run test:db`.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { migrate } from '../../scripts/migrate.js';
import { createPgStore } from '../../src/store/pg.js';
import { createPgConsoleRepo } from '../../src/console/repo.js';
import { createCostsRepo } from '../../src/costs/repo.js';
import { createPlaybookRepo } from '../../src/console/playbook.js';
import { computeCosts } from '../../src/costs/model.js';
import { loadFinance } from '../../src/costs/summary.js';
import { SMS_PRICES, smsSegments } from '../../src/costs/prices.js';
import { readFileSync } from 'node:fs';
import type { ChannelRecord, Store } from '../../src/store/types.js';

const dir = mkdtempSync(path.join(tmpdir(), 'rc-pg-'));
const port = 54000 + Math.floor(Math.random() * 900);
const server = new EmbeddedPostgres({ databaseDir: dir, user: 'pg', password: 'pg', port, persistent: false });
const url = `postgres://pg:pg@localhost:${port}/rc`;
let pool: pg.Pool;
let store: Store;
let channel: ChannelRecord;
const TENANT = '+14165559999', OWNER = '+14165550001';

before(async () => {
  await server.initialise();
  await server.start();
  await server.createDatabase('rc');
  assert.deepEqual(await migrate(url), ['001_init.sql', '002_approvals_outbox.sql', '003_email.sql', '004_agent_versions.sql', '005_person_other_emails.sql', '006_learning.sql', '007_persona.sql', '008_console.sql', '009_client_display_name.sql', '010_costs.sql', '011_playbooks.sql', '012_playbook_own_email.sql']);
  assert.deepEqual(await migrate(url), [], 'migrations are idempotent');
  pool = new pg.Pool({ connectionString: url });
  store = createPgStore(pool);
  const c = (await pool.query(`INSERT INTO clients (slug, legal_name) VALUES ('lechi', 'Le Chi') RETURNING id`)).rows[0].id;
  const a = (await pool.query(`INSERT INTO agents (client_id, slug, template, config) VALUES ($1, 'pm', 'property_manager', '{"persona_name":"Kira"}') RETURNING id`, [c])).rows[0].id;
  await pool.query(`INSERT INTO channels (client_id, agent_id, type, address, provider) VALUES ($1, $2, 'sms', '+14165550100', 'twilio')`, [c, a]);
  for (const [name, phone, roles] of [['Jan', OWNER, ['owner', 'approver']], ['Sam', TENANT, ['tenant']]] as const) {
    const p = (await pool.query(`INSERT INTO people (name, phone) VALUES ($1, $2) RETURNING id`, [name, phone])).rows[0].id;
    for (const r of roles) await pool.query(`INSERT INTO client_people (client_id, person_id, role) VALUES ($1, $2, $3)`, [c, p, r]);
  }
  channel = (await store.findChannel('sms', '+14165550100'))!;
});

after(async () => {
  await pool?.end();
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('channel, agent, people lookups', async () => {
  assert.equal(`${channel.clientSlug}.${channel.agentSlug}`, 'lechi.pm');
  assert.equal((await store.loadChannel(channel.clientId, channel.id))?.address, '+14165550100');
  assert.equal((await store.loadAgent(channel.clientId, channel.agentId))?.clientName, 'Le Chi');
  assert.deepEqual(await store.findSender(channel.clientId, OWNER), { name: 'Jan', roles: ['approver', 'owner'], notes: null });
  assert.deepEqual((await store.listPeople(channel.clientId, ['approver'])).map((p) => p.name), ['Jan']);
  assert.deepEqual(await store.listPeople(channel.clientId, ['worker']), []);
});

test('messages: dedupe, ordering with `at`, last inbound', async () => {
  const a = await store.recordInbound({ channel, from: TENANT, body: 'hey', providerMessageId: 'm1' });
  assert.equal(await store.recordInbound({ channel, from: TENANT, body: 'hey', providerMessageId: 'm1' }), null);
  const snap = await store.recentMessages(channel.clientId, a!.conversationId, 20);
  await store.recordInbound({ channel, from: TENANT, body: "what's your name?", providerMessageId: 'm2' });
  await store.recordOutbound({ clientId: channel.clientId, conversationId: a!.conversationId, body: 'Hi Sam!', providerMessageId: 'o1', at: snap.asOf });
  const { messages } = await store.recentMessages(channel.clientId, a!.conversationId, 20);
  assert.deepEqual(messages.map((m) => m.body), ['hey', 'Hi Sam!', "what's your name?"]);
  assert.ok(await store.lastInboundAt(channel.clientId, a!.conversationId));
  const conv = await store.loadConversation(channel.clientId, a!.conversationId);
  assert.equal(conv?.counterpart, TENANT);
  assert.equal(await store.ensureConversation(channel, TENANT), a!.conversationId);
});

test('approvals: codes, atomic decisions, edit chain, expiry', async () => {
  const conversationId = await store.ensureConversation(channel, TENANT);
  const base = { clientId: channel.clientId, agentId: channel.agentId, conversationId, requester: TENANT, actionType: 'late_checkout',
    summary: 'late checkout', payload: { on_approve: { body: 'yes' }, on_reject: { body: 'no' } }, ttlHours: 48 };
  const a = (await store.createApproval({ ...base, code: 'A7' }))!;
  assert.equal(a.status, 'pending');
  assert.equal(await store.createApproval({ ...base, code: 'A7' }), null, 'pending code is unique per client');
  assert.deepEqual(await store.pendingCodes(channel.clientId), ['A7']);
  assert.equal((await store.pendingApprovalsForConversation(channel.clientId, conversationId)).length, 1);

  const jan = (await store.listPeople(channel.clientId, ['approver']))[0];
  const decided = await store.decideApproval(a.id, 'approved', jan.personId, 'ok');
  assert.equal(decided?.status, 'approved');
  assert.equal(decided?.decidedByName, 'Jan');
  assert.equal(await store.decideApproval(a.id, 'rejected', jan.personId, null), null, 'second decision loses');
  assert.equal((await store.findApprovalByCode(channel.clientId, 'a7'))?.status, 'approved');

  // Code is free again once decided; edit chain.
  const b = (await store.createApproval({ ...base, code: 'A7' }))!;
  await store.decideApproval(b.id, 'edited', jan.personId, '12pm');
  const c = (await store.createApproval({ ...base, code: 'B3' }))!;
  await store.setReplacedBy(b.id, c.id);
  assert.equal((await pool.query('SELECT replaced_by FROM approvals WHERE id = $1', [b.id])).rows[0].replaced_by, c.id);

  // Expiry: a pending approval past its deadline can't be decided and is swept.
  await pool.query(`UPDATE approvals SET expires_at = now() - interval '1 minute' WHERE id = $1`, [c.id]);
  assert.equal(await store.decideApproval(c.id, 'approved', jan.personId, null), null);
  assert.deepEqual(await store.pendingApprovals(channel.clientId), []);
  assert.deepEqual((await store.expireDueApprovals(10)).map((x) => x.code), ['B3']);
  assert.deepEqual(await store.expireDueApprovals(10), []);
});

test('outbox: due items are claimed once, retries and failures', async () => {
  const conversationId = await store.ensureConversation(channel, TENANT);
  const item = { clientId: channel.clientId, agentId: channel.agentId, channelId: channel.id, conversationId, to: TENANT, body: 'later', reason: 'test' };
  await store.enqueueOutbox({ ...item, sendAfter: new Date(Date.now() + 3_600_000) });
  await store.enqueueOutbox({ ...item, body: 'now', sendAfter: new Date(Date.now() - 1000) });
  const due = await store.claimDueOutbox(10);
  assert.deepEqual(due.map((d) => d.body), ['now']);
  assert.equal(due[0].attempts, 1);
  assert.deepEqual(await store.claimDueOutbox(10), [], 'claimed items are not handed out twice');
  await store.markOutboxFailed(due[0].id, 'boom', true);
  assert.equal((await pool.query('SELECT status FROM outbox WHERE id = $1', [due[0].id])).rows[0].status, 'pending');
  await store.markOutboxSent(due[0].id, 'SM1');
  assert.equal((await pool.query('SELECT status FROM outbox WHERE id = $1', [due[0].id])).rows[0].status, 'sent');
});

test('email: channel lookups, metadata for threading, attachments, people by email', async () => {
  await pool.query(`INSERT INTO channels (client_id, agent_id, type, address, provider) VALUES ($1, $2, 'email', 'kira@agents.rallycrew.ai', 'cloudflare')`, [channel.clientId, channel.agentId]);
  const email = (await store.findChannel('email', 'kira@agents.rallycrew.ai'))!;
  assert.equal(email.type, 'email');
  assert.equal((await store.findAgentChannel(channel.clientId, channel.agentId, 'sms'))?.id, channel.id);
  assert.equal((await store.findAgentChannel(channel.clientId, channel.agentId, 'email'))?.id, email.id);

  const p = (await pool.query(`INSERT INTO people (name, email) VALUES ('Pat', 'Pat@Example.com') RETURNING id`)).rows[0].id;
  await pool.query(`INSERT INTO client_people (client_id, person_id, role) VALUES ($1, $2, 'guest')`, [channel.clientId, p]);
  assert.deepEqual(await store.findSender(channel.clientId, 'pat@example.com'), { name: 'Pat', roles: ['guest'], notes: null });

  const r = (await store.recordInbound({ channel: email, from: 'pat@example.com', body: 'hi', providerMessageId: '<e1@x>', metadata: { subject: 'Parking', message_id: '<e1@x>', references: [] } }))!;
  await store.recordInbound({ channel: email, from: 'pat@example.com', body: 'again', providerMessageId: '<e2@x>', metadata: { subject: 'Re: Parking', message_id: '<e2@x>', references: ['<e1@x>'] } });
  const meta = await store.lastInboundEmailMeta(channel.clientId, r.conversationId);
  assert.equal(meta?.message_id, '<e2@x>');
  assert.deepEqual(meta?.references, ['<e1@x>']);

  await store.saveAttachments(channel.clientId, r.messageId, [{ filename: 'bill.pdf', contentType: 'application/pdf', content: Buffer.from([1, 2, 3]) }]);
  const { rows } = await pool.query(`SELECT filename, size_bytes, content FROM attachments WHERE message_id = $1`, [r.messageId]);
  assert.equal(rows[0].filename, 'bill.pdf');
  assert.equal(rows[0].size_bytes, 3);
  assert.deepEqual(rows[0].content, Buffer.from([1, 2, 3]));
});

test('agent versions: every profile change is numbered, no-op updates are not', async () => {
  const id = channel.agentId;
  const list = async () => (await pool.query(`SELECT version, knowledge, changed_by, note FROM agent_versions WHERE agent_id = $1 ORDER BY version`, [id])).rows;
  assert.deepEqual((await list()).map((v) => v.version), [1], 'insert makes v1');
  await pool.query(`UPDATE agents SET status = 'active', config = config WHERE id = $1`, [id]);
  assert.equal((await list()).length, 1, 'unchanged profile adds no version');

  const c = await pool.connect();
  await c.query('BEGIN');
  await c.query(`SELECT set_config('rallycrew.actor', 'jan', true), set_config('rallycrew.note', 'checkout now noon', true)`);
  await c.query(`UPDATE agents SET knowledge = 'Checkout is noon.' WHERE id = $1`, [id]);
  await c.query('COMMIT');
  c.release();
  await pool.query(`UPDATE agents SET config = '{"persona_name":"Kira","tone":"warm"}' WHERE id = $1`, [id]);
  const v = await list();
  assert.deepEqual(v.map((x) => x.version), [1, 2, 3]);
  assert.deepEqual([v[1].knowledge, v[1].changed_by, v[1].note], ['Checkout is noon.', 'jan', 'checkout now noon']);
  assert.equal(v[2].changed_by, null, 'settings are per transaction');
});

test('history spans a known person\'s channels; strangers stay separate', async () => {
  const email = (await store.findChannel('email', 'kira@agents.rallycrew.ai'))!;
  await pool.query(`UPDATE people SET email = 'sam@example.com' WHERE phone = $1`, [TENANT]);
  const e = (await store.recordInbound({ channel: email, from: 'sam@example.com', body: 'emailed question', providerMessageId: '<h1@x>' }))!;
  const t = (await store.recordInbound({ channel, from: TENANT, body: 'texted follow-up', providerMessageId: 'h2' }))!;
  const { messages } = await store.recentMessages(channel.clientId, t.conversationId, 50);
  const tail = messages.slice(-2);
  assert.deepEqual(tail, [{ direction: 'in', body: 'emailed question', channel: 'email' }, { direction: 'in', body: 'texted follow-up', channel: 'sms' }]);
  assert.ok(messages.some((m) => m.body === 'hey' && m.channel === 'sms'), 'earlier SMS history is included too');

  const s = (await store.recordInbound({ channel: email, from: 'stranger@example.com', body: 'who dis', providerMessageId: '<h3@x>' }))!;
  assert.deepEqual((await store.recentMessages(channel.clientId, s.conversationId, 50)).messages.map((m) => m.body), ['who dis']);
  assert.ok(e.conversationId !== t.conversationId);
});

test('a person is recognised by any of their emails, and history joins across them', async () => {
  const email = (await store.findChannel('email', 'kira@agents.rallycrew.ai'))!;
  await pool.query(`UPDATE people SET email = 'jan@personal.example', other_emails = '{jan@work.example}' WHERE phone = $1`, [OWNER]);
  assert.deepEqual(await store.findSender(channel.clientId, 'JAN@work.example'), { name: 'Jan', roles: ['approver', 'owner'], notes: null });
  assert.deepEqual(await store.findSender(channel.clientId, 'jan@personal.example'), { name: 'Jan', roles: ['approver', 'owner'], notes: null });
  await store.recordInbound({ channel, from: OWNER, body: 'texted from phone', providerMessageId: 'j1' });
  const w = (await store.recordInbound({ channel: email, from: 'jan@work.example', body: 'emailed from work', providerMessageId: '<j2@x>' }))!;
  const bodies = (await store.recentMessages(channel.clientId, w.conversationId, 50)).messages.map((m) => m.body);
  assert.ok(bodies.includes('texted from phone') && bodies.includes('emailed from work'));
});

test('learning: sessions, staged updates, knowledge versions, contacts, onboarding status', async () => {
  const { clientId, agentId } = channel;
  await pool.query(`UPDATE agents SET status = 'onboarding' WHERE id = $1`, [agentId]);
  assert.equal((await store.loadAgent(clientId, agentId))?.status, 'onboarding');

  const q = [{ id: 'core.hours', topic: 'hours', question: 'Hours?', required: true }];
  const s = await store.createSession({ clientId, agentId, address: '+14165550002', channelType: 'sms', questions: q });
  await assert.rejects(store.createSession({ clientId, agentId, address: '+14165550002', channelType: 'sms', questions: q }), 'one active session per address');
  assert.equal((await store.activeSession(clientId, agentId, '+14165550002'))?.id, s.id);
  await store.markCovered(s.id, ['core.hours']);
  await store.markCovered(s.id, ['core.hours']);
  assert.deepEqual((await store.activeSession(clientId, agentId, '+14165550002'))?.covered, ['core.hours']);

  const f = await store.createUpdate({ clientId, agentId, sessionId: s.id, proposedBy: '+14165550002', kind: 'fact', payload: { topic: 'hours', fact: 'Open 9 to 6.' }, status: 'staged' });
  const c = await store.createUpdate({ clientId, agentId, sessionId: s.id, proposedBy: '+14165550002', kind: 'contact', payload: { name: 'Sam Tenant', role: 'worker', phone: TENANT, email: 'sam2@example.com', notes: null }, status: 'staged' });
  assert.equal((await store.listUpdates(clientId, { sessionId: s.id, status: 'staged' })).length, 2);
  await store.setUpdates(clientId, [f.id, c.id], { status: 'applied', decidedBy: OWNER });
  assert.deepEqual((await store.listUpdates(clientId, { ids: [f.id] }))[0].status, 'applied');

  await store.appendKnowledge(clientId, agentId, '## Learned\n- hours: Open 9 to 6.', OWNER, 'learned 1 fact(s)');
  const v = (await pool.query(`SELECT knowledge, changed_by, note FROM agent_versions WHERE agent_id = $1 ORDER BY version DESC LIMIT 1`, [agentId])).rows[0];
  assert.match(v.knowledge, /Checkout is noon\.\n\n## Learned\n- hours: Open 9 to 6\./);
  assert.deepEqual([v.changed_by, v.note], [OWNER, 'learned 1 fact(s)']);

  // An existing person (Sam, by phone) gets the new role; their name and email are not overwritten.
  await store.addClientPerson(clientId, { name: 'Sam Tenant', phone: TENANT, email: 'sam2@example.com', role: 'worker', notes: null });
  assert.deepEqual(await store.findSender(clientId, TENANT), { name: 'Sam', roles: ['tenant', 'worker'], notes: null });
  await store.addClientPerson(clientId, { name: 'Dave Plumber', phone: '+14165550123', email: null, role: 'worker', notes: 'plumber' });
  assert.deepEqual(await store.findSender(clientId, '+14165550123'), { name: 'Dave Plumber', roles: ['worker'], notes: 'plumber' });

  await store.setSessionStatus(s.id, 'submitted');
  assert.equal(await store.activeSession(clientId, agentId, '+14165550002'), null);
  await pool.query(`UPDATE agents SET status = 'active' WHERE id = $1`, [agentId]);
});

test('persona: photo, profile, one contact card per number', async () => {
  const { clientId, agentId } = channel;
  assert.equal((await store.persona(agentId))?.avatarVersion, null);
  assert.equal(await store.persona('not-a-uuid'), null);
  await store.setAsset(clientId, agentId, 'avatar', 'image/jpeg', Buffer.from([0xff, 0xd8, 1]));
  const p = (await store.persona(agentId))!;
  assert.deepEqual([p.name, p.business, p.phone, p.email], ['Kira', 'Le Chi', '+14165550100', 'kira@agents.rallycrew.ai']);
  assert.match(p.avatarVersion!, /^\d+$/);
  assert.deepEqual((await store.getAsset(agentId, 'avatar'))?.bytes, Buffer.from([0xff, 0xd8, 1]));
  assert.equal(await store.claimContactCard(clientId, agentId, TENANT), true);
  assert.equal(await store.claimContactCard(clientId, agentId, TENANT), false);
  await store.releaseContactCard(agentId, TENANT);
  assert.equal(await store.claimContactCard(clientId, agentId, TENANT), true);
  // An agent in onboarding still receives messages.
  await pool.query(`UPDATE agents SET status = 'onboarding' WHERE id = $1`, [agentId]);
  assert.ok(await store.findChannel('sms', '+14165550100'));
  await pool.query(`UPDATE agents SET status = 'active' WHERE id = $1`, [agentId]);
});

test('attachments: only those on messages not yet answered', async () => {
  const a = (await store.recordInbound({ channel, from: '+14165552222', body: 'bill 1', providerMessageId: 'att1' }))!;
  await store.saveAttachments(channel.clientId, a.messageId, [{ filename: 'one.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1') }]);
  assert.deepEqual((await store.unansweredAttachments(channel.clientId, a.conversationId)).map((f) => f.filename), ['one.pdf']);
  await store.recordOutbound({ clientId: channel.clientId, conversationId: a.conversationId, body: 'got it', providerMessageId: 'att-o1' });
  assert.deepEqual(await store.unansweredAttachments(channel.clientId, a.conversationId), []);
  const b = (await store.recordInbound({ channel, from: '+14165552222', body: 'bill 2', providerMessageId: 'att2' }))!;
  await store.saveAttachments(channel.clientId, b.messageId, [{ filename: 'two.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-2') }]);
  const got = await store.unansweredAttachments(channel.clientId, b.conversationId);
  assert.deepEqual([got.map((f) => f.filename), got[0].content.toString()], [['two.pdf'], '%PDF-2']);
});

test('console: sign-ins once, scoped inbox and timeline, feedback, backfill, digest once a day', async () => {
  const repo = createPgConsoleRepo(pool);
  await repo.ensureOperator('jan@example.com');
  assert.deepEqual(await repo.consoleUser('jan@example.com'), { role: 'operator', clientId: null, clientName: null, clientSlug: null });
  // Client users: see one client, under its short name when it has one.
  assert.equal(await repo.upsertConsoleUser('Nader@Example.com', 'nope'), 'no-client');
  assert.equal(await repo.upsertConsoleUser('Nader@Example.com', 'lechi'), 'ok');
  assert.equal((await repo.consoleUser('nader@example.com'))?.clientName, 'Le Chi');
  await pool.query(`UPDATE clients SET display_name = 'LC' WHERE slug = 'lechi'`);
  assert.deepEqual((await repo.listConsoleUsers()).map((u) => [u.email, u.role, u.clientSlug]), [['jan@example.com', 'operator', null], ['nader@example.com', 'client', 'lechi']]);
  assert.equal((await repo.consoleUser('nader@example.com'))?.clientName, 'LC');
  assert.equal(await repo.removeConsoleUser('nader@example.com'), true);
  assert.equal(await repo.consoleUser('nader@example.com'), null);
  await pool.query(`UPDATE clients SET display_name = NULL WHERE slug = 'lechi'`);
  await repo.createLogin('h1', 'jan@example.com', new Date(Date.now() + 60_000));
  assert.equal(await repo.consumeLogin('h1', new Date()), 'jan@example.com');
  assert.equal(await repo.consumeLogin('h1', new Date()), null, 'single use');
  await repo.createLogin('h2', 'jan@example.com', new Date(Date.now() - 1000));
  assert.equal(await repo.consumeLogin('h2', new Date()), null, 'expired');

  const a = (await store.recordInbound({ channel, from: '+14165553333', body: 'Is the <b>sink</b> fixed?', providerMessageId: 'con1' }))!;
  await store.recordOutbound({ clientId: channel.clientId, conversationId: a.conversationId, body: 'A person will follow up.', providerMessageId: 'con-o1' });
  await store.audit({ clientId: channel.clientId, agentId: channel.agentId, conversationId: a.conversationId, action: 'escalate_to_owner', detail: { summary: 'sink' } });
  // An older entry with no conversation_id is linked by the backfill in 008.
  await store.audit({ clientId: channel.clientId, agentId: channel.agentId, action: 'send_message', detail: { provider_message_id: 'con-o1' } });
  const sql = readFileSync(new URL('../../db/migrations/008_console.sql', import.meta.url), 'utf8');
  for (const stmt of sql.split(/(?=UPDATE audit_log)/).slice(1)) await pool.query(stmt);
  const linked = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'send_message' AND conversation_id = $1`, [a.conversationId]);
  assert.equal(linked.rows[0].n, 1);

  const all = { clientIds: null };
  const row = (await repo.inbox(all)).find((r) => r.counterpart === '+14165553333')!;
  assert.deepEqual([row.clientSlug, row.agentSlug, row.persona, row.lastDirection, row.escalations], ['lechi', 'pm', 'Kira', 'out', 1]);
  assert.deepEqual(await repo.inbox({ clientIds: ['00000000-0000-0000-0000-000000000000'] }), [], 'other clients see nothing');

  const t = (await repo.timeline(all, a.conversationId))!;
  assert.deepEqual(t.items.filter((i) => i.kind === 'message').map((i) => i.kind === 'message' && i.body), ['Is the <b>sink</b> fixed?', 'A person will follow up.']);
  assert.ok(t.items.some((i) => i.kind === 'event' && i.action === 'escalate_to_owner'));
  assert.equal(await repo.timeline({ clientIds: ['00000000-0000-0000-0000-000000000000'] }, a.conversationId), null);

  const out = t.items.find((i) => i.kind === 'message' && i.direction === 'out')!;
  const m = (await repo.messageForFeedback(all, (out as { id: string }).id))!;
  assert.equal(m.direction, 'out');
  await repo.addFeedback({ clientId: m.clientId, agentId: m.agentId, messageId: m.id, author: 'jan@example.com', kind: 'flag', note: 'too vague' });
  assert.equal((await repo.inbox(all)).find((r) => r.counterpart === '+14165553333')!.flags, 1);
  const fb = (await repo.openFeedback())[0];
  assert.equal(fb.note, 'too vague');
  assert.equal((await repo.today(all)).flags.length, 1);
  assert.equal(await repo.resolveFeedback(fb.id), true);
  assert.equal((await repo.today(all)).flags.length, 0);

  const stats = await repo.digestStats(new Date(Date.now() - 3600_000), new Date(Date.now() + 1000));
  assert.ok(stats.agents[0].conversations >= 1 && stats.agents[0].escalations >= 1);
  assert.equal(await repo.claimDigest('2026-12-05'), true);
  assert.equal(await repo.claimDigest('2026-12-05'), false);
});

test('costs: usage, SMS estimates (demo history excluded), Twilio actuals, fees, fixed costs, finance', async () => {
  const costs = createCostsRepo(pool);
  const repo = createPgConsoleRepo(pool);
  const other = (await pool.query(`INSERT INTO clients (slug, legal_name, display_name) VALUES ('aats', 'Advanced Accounting', 'TaxAtoZ') RETURNING id`)).rows[0].id;
  const katie = (await pool.query(`INSERT INTO agents (client_id, slug, template, config, knowledge) VALUES ($1, 'intake', 'intake', '{"persona_name":"Katie"}', 'About\n- Founded 2005') RETURNING id`, [other])).rows[0].id;
  await pool.query(`INSERT INTO channels (client_id, agent_id, type, address, provider, provider_ref) VALUES ($1, $2, 'sms', '+13655139370', 'twilio', 'AC_aats')`, [other, katie]);
  const ch = (await store.findChannel('sms', '+13655139370'))!;
  const from = new Date(Date.now() - 3600_000);

  await store.recordUsage({ clientId: other, agentId: katie, purpose: 'reply', model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd: 0.25 });
  const long = 'x'.repeat(200);
  const inbound = await store.recordInbound({ channel: ch, from: '+14165550199', body: long, providerMessageId: 'SMcost1' });
  await store.recordOutbound({ clientId: other, conversationId: inbound!.conversationId, body: 'Thanks!', providerMessageId: 'SMcost2' });
  await store.recordOutbound({ clientId: other, conversationId: inbound!.conversationId, body: 'fake demo reply', providerMessageId: 'demo-aats-1' });

  const rows = await costs.rows(from, new Date(Date.now() + 60_000), [other]);
  assert.equal(rows.claude.reduce((s, x) => s + x.usd, 0), 0.25);
  const est = rows.smsEstimate.reduce((s, x) => s + x.usd, 0);
  assert.ok(Math.abs(est - (smsSegments(long) * SMS_PRICES.inPerSegment + SMS_PRICES.outPerSegment)) < 1e-6, 'segments priced the same in SQL; demo rows skipped');
  assert.deepEqual(rows.numbers, [{ clientId: other, agentId: katie, count: 1 }]);
  assert.ok(rows.activeClientIds.includes(other));

  await costs.upsertProviderCost({ clientId: other, day: rows.smsEstimate[0]!.day, provider: 'twilio', category: 'totalprice', usd: 1, quantity: null });
  await costs.upsertProviderCost({ clientId: other, day: rows.smsEstimate[0]!.day, provider: 'twilio', category: 'totalprice', usd: 2, quantity: null });
  const withActual = computeCosts(await costs.rows(from, new Date(Date.now() + 60_000), [other])).get(other)!;
  assert.equal(withActual.messaging, 2, 'the synced day uses the (updated) actual bill');
  assert.deepEqual(await costs.twilioAccounts().then((a) => a.filter((x) => x.clientId === other)), [{ clientId: other, account: 'AC_aats' }]);

  assert.equal(await costs.setFee('aats', 450, 'CAD', null), true);
  assert.equal(await costs.setFee('nope', 450, 'CAD', null), false);
  assert.equal((await costs.fees(new Date())).get(other)?.amount, 450);
  await costs.addFixed('Railway', 20, null);
  assert.equal((await costs.listFixed())[0]?.monthlyUsd, 20);
  await costs.setUsdCad(1.4);
  assert.equal(await costs.usdCad(), 1.4);
  assert.equal(await costs.setTargetMargin('aats', 0.75), true);

  const clients = await repo.clientList({ clientIds: null });
  const aats = clients.find((c) => c.slug === 'aats')!;
  assert.equal(aats.name, 'TaxAtoZ');
  assert.equal(aats.targetMargin, 0.75);
  assert.deepEqual(aats.agents.map((a) => a.persona), ['Katie']);
  assert.equal((await repo.clientList({ clientIds: [other] })).length, 1, 'scoped');
  const f = await loadFinance(costs, clients, new Date());
  assert.equal(f.clients.get(other)?.fee, 450);
  assert.ok(f.fixedMonthly > 27 && f.fixedMonthly < 29, 'Railway $20 at 1.4');
  assert.equal(f.revenueMonthly, 450);

  const detail = (await repo.agentDetail(other, 'intake'))!;
  assert.equal(detail.persona, 'Katie');
  assert.equal(detail.version, 1);
  assert.equal(detail.stats.inbound, 1);
  assert.equal(await repo.agentDetail(other, 'nope'), null);
  assert.deepEqual((await costs.claudeCalls(katie, from)).calls, 1);
  const k = await repo.kpis({ clientIds: [other] });
  assert.equal(k.messages, 3);
});

test('playbook: the onboarding steps are seeded; add, edit, move and delete keep the order and log every change', async () => {
  const pb = createPlaybookRepo(pool);
  const seeded = await pb.steps('onboarding');
  assert.equal(seeded.length, 22);
  assert.deepEqual(seeded.slice(-2).map((s) => s.title), ['Two-week check-in', 'Offer their own email address']);
  assert.deepEqual(seeded.map((s) => s.position), seeded.map((_, i) => i + 1));
  assert.equal(seeded[0]?.title, 'Book the discovery call');

  const f = { phase: 'Discovery call', title: 'Send a thank-you', actor: 'rally_crew' as const, timing: 'Day 0', body: 'Short note' };
  const id = await pb.add('onboarding', seeded[2]!.id, f, 'jan@example.com');
  let steps = await pb.steps('onboarding');
  assert.equal(steps[3]?.id, id);
  assert.equal(steps.length, 23);
  assert.equal(new Set(steps.map((s) => s.position)).size, 23, 'positions stay unique');
  const top = await pb.add('onboarding', null, { ...f, title: 'At the top' }, 'jan@example.com');
  assert.equal((await pb.steps('onboarding'))[0]?.id, top);

  assert.equal((await pb.update(id, { ...f, title: 'Send a thank-you email' }, 'jan@example.com'))?.title, 'Send a thank-you email');
  await pb.move(id, 'up', 'jan@example.com');
  steps = await pb.steps('onboarding');
  assert.equal(steps[3]?.id, id);
  await pb.move(top, 'up', 'jan@example.com');
  assert.equal((await pb.steps('onboarding'))[0]?.id, top, 'the first step cannot move up');
  await pb.remove(top, 'jan@example.com');
  assert.equal(await pb.update('not-a-uuid', f, 'x'), null);
  assert.equal(await pb.remove('00000000-0000-0000-0000-000000000000', 'x'), null);

  const log = await pb.changes('onboarding', 20);
  assert.deepEqual(log.map((c) => c.action), ['deleted', 'moved', 'edited', 'added', 'added', 'added'], 'a move that changes nothing is not logged');
  const deleted = (await pool.query(`SELECT before FROM playbook_changes WHERE action = 'deleted'`)).rows[0].before;
  assert.equal(deleted.title, 'At the top', 'a deleted step is kept in the log');
});

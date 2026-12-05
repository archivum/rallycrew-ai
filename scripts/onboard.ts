// Onboarding: an agent interviews a client's point of contact, by text or email.
//   npm run onboard -- questions [template]            print the built-in questions (core + template)
//   npm run onboard -- start <client> --person <phone|email> --via sms|email [--questions file.md] [--agent pm] [--no-text]
//     By email, a short heads-up text also goes to their phone (unless --no-text).
//   npm run onboard -- status <client>
//   npm run onboard -- cancel <client> --person <phone|email>
//   npm run onboard -- golive <client> --person <phone|email> [--roles owner,approver]
// `start` is the only thing that contacts a client. What they say is collected and
// sent to the client's approver as one YES/NO batch before anything is saved.
import { headsUpText, smsWelcomeText } from '../src/onboarding/texts.js';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { createPgStore } from '../src/store/pg.js';
import { buildSendMessage } from '../src/wiring.js';
import { deliver } from '../src/delivery.js';
import { parseAgentConfig } from '../src/agent/config.js';
import { displayName } from '../src/approvals/service.js';
import { describeUpdate } from '../src/learning/updates.js';
import { buildQuestionList, CORE_QUESTIONS, parseClientQuestions, questionnaireText, TEMPLATE_QUESTIONS } from '../src/onboarding/questions.js';
import type { ChannelType } from '../src/channels/types.js';

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const prettyPhone = (e164: string) => (/^\+1\d{10}$/.test(e164) ? `(${e164.slice(2, 5)}) ${e164.slice(5, 8)}-${e164.slice(8)}` : e164);
const fail = (msg: string): never => { console.error(msg); process.exit(1); };

const person = flag('person');
const via = flag('via') as ChannelType | undefined;
const questionsFile = flag('questions');
const agentSlug = flag('agent');
const rolesFlag = flag('roles');
const noText = argv.includes('--no-text') ? (argv.splice(argv.indexOf('--no-text'), 1), true) : false;
const [cmd, clientSlug] = argv;

if (cmd === 'questions') {
  const template = clientSlug ?? 'property_manager';
  for (const q of [...CORE_QUESTIONS, ...(TEMPLATE_QUESTIONS[template] ?? [])]) {
    console.log(`[${q.id}]${q.required ? '' : ' (optional)'} ${q.question}`);
  }
  console.log('\nClient-specific questions go in a markdown file, one "- question" per line; prefix "(optional)" if needed.');
  process.exit(0);
}
if (!cmd || !clientSlug) fail('Usage: npm run onboard -- questions|start|status|cancel|golive <client> ...');

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
const store = createPgStore(pool);
try {
  const agentRow = (await pool.query<{ id: string; client_id: string; slug: string; template: string; config: unknown; status: string; legal_name: string; timezone: string }>(
    `SELECT a.id, a.client_id, a.slug, a.template, a.config, a.status, c.legal_name, c.timezone
       FROM agents a JOIN clients c ON c.id = a.client_id
      WHERE c.slug = $1 AND ($2::text IS NULL OR a.slug = $2) ORDER BY a.created_at LIMIT 1`,
    [clientSlug, agentSlug ?? null],
  )).rows[0] ?? fail(`No agent for client ${clientSlug}${agentSlug ? ` with slug ${agentSlug}` : ''}`);
  const clientId = agentRow.client_id;
  const persona = parseAgentConfig(agentRow.config).persona_name ?? 'your assistant';

  if (cmd === 'start') {
    if (!person || !via) fail('Usage: start <client> --person <phone|email> --via sms|email [--questions file.md]');
    if (via !== 'sms' && via !== 'email') fail('--via must be sms or email');
    if (via === 'sms' && !person!.startsWith('+')) fail('For --via sms, --person must be a phone number like +16475551234');
    if (via === 'email' && !person!.includes('@')) fail('For --via email, --person must be an email address');
    const who = await store.findSender(clientId, person!) ?? fail(`${person} isn't one of ${clientSlug}'s people yet. Add them first: npm run people -- add ${clientSlug} "Name" <phone> staff`);
    const channel = await store.findAgentChannel(clientId, agentRow.id, via!) ?? fail(`${clientSlug}.${agentRow.slug} has no ${via} channel`);
    if (await store.activeSession(clientId, agentRow.id, person!)) fail(`An onboarding with ${person} is already in progress (see: onboard -- status ${clientSlug})`);

    const clientQuestions = questionsFile ? parseClientQuestions(readFileSync(questionsFile, 'utf8')) : [];
    const emailCh = await store.findAgentChannel(clientId, agentRow.id, 'email');
    const smsCh = await store.findAgentChannel(clientId, agentRow.id, 'sms');
    const questions = buildQuestionList(agentRow.template, clientQuestions, { email: emailCh?.address, phone: smsCh?.address });
    const name = displayName(who.name, person!);
    const first = name.startsWith('+') || name.includes('@') ? '' : ` ${name.split(' ')[0]}`;
    const quiet = `I'll only message you between 8am and 9pm unless it's an emergency.`;
    /** Whether the agent already texted this number (then texts don't re-introduce it). */
    const hasTexted = async (phone: string) => !!smsCh && (await pool.query(
      `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.channel_id = $1 AND c.counterpart = $2 AND m.direction = 'out' LIMIT 1`, [smsCh.id, phone],
    )).rowCount! > 0;
    const body = via === 'email'
      ? [
          `Hi${first},`,
          `I'm ${persona}, and I'll be working with you as your assistant: answering tenant and guest messages around the clock, and checking with you before anything important. ${quiet}`,
          `To get set up, a few questions below. Just hit reply and answer under each one, or by number. Short answers are fine, and skip anything that doesn't apply.`,
          ...(smsCh ? [`Some of this is quicker from your phone: text me at ${prettyPhone(smsCh.address)} and share contacts straight from your contacts app. Bills and documents are easiest forwarded here by email. Either way works, and I'll put it all together.`] : []),
          questionnaireText(questions),
          ...(emailCh ? [`One habit that helps: CC me (${emailCh.address}) on your emails with tenants, guests and contractors. I'll read along so I'm always up to date, and I won't jump into those threads.`] : []),
          `Thanks! Once you've replied, I'll send a quick summary for you to confirm.`,
          persona,
        ].join('\n\n')
      : smsWelcomeText({ persona, first: first.trim(), alreadyTexted: await hasTexted(person!) });

    const session = await store.createSession({ clientId, agentId: agentRow.id, address: person!, channelType: via!, questions });
    const conversationId = await store.ensureConversation(channel, person!);
    const sendMessage = buildSendMessage(config, store);
    const result = await deliver({ store, sendMessage }, {
      channel, conversationId, to: person!, body, reason: 'onboarding_welcome', timezone: agentRow.timezone,
      quietHoursGraceMinutes: 0, subject: `Getting set up with ${persona}`,
      debugLabel: `${persona} → onboarding`,
    });
    // By email, a heads-up text so they look for it (and know texting works too).
    let texted: string | null = null;
    if (via === 'email' && !noText && smsCh) {
      const phone = (await pool.query<{ phone: string | null }>(
        `SELECT p.phone FROM people p JOIN client_people cp ON cp.person_id = p.id AND cp.client_id = $1
          WHERE lower(p.email) = lower($2) OR lower($2) = ANY(p.other_emails) LIMIT 1`, [clientId, person],
      )).rows[0]?.phone;
      if (phone) {
        const conv = await store.ensureConversation(smsCh, phone);
        const r = await deliver({ store, sendMessage }, {
          channel: smsCh, conversationId: conv, to: phone, reason: 'onboarding_heads_up', timezone: agentRow.timezone, quietHoursGraceMinutes: 0,
          body: headsUpText({ persona, first: first.trim(), alreadyTexted: await hasTexted(phone), email: person! }),
          debugLabel: `${persona} → onboarding`,
        });
        texted = r.sent ? `Heads-up text sent to ${phone}.` : `Heads-up text to ${phone} goes out ${r.local} (quiet hours).`;
      }
    }
    await store.audit({ clientId, agentId: agentRow.id, action: 'onboarding_started', detail: { session_id: session.id, address: person, via, questions: questions.length, heads_up_text: !!texted } });
    console.log(`Onboarding started with ${name} by ${via}: ${questions.length} questions (${clientQuestions.length} client-specific).`);
    console.log(result.sent ? 'Welcome message sent.' : `It's quiet hours: the welcome goes out ${result.local}.`);
    if (texted) console.log(texted);
  } else if (cmd === 'status') {
    const { rows } = await pool.query(
      `SELECT * FROM onboarding_sessions WHERE client_id = $1 ORDER BY started_at DESC LIMIT 10`, [clientId],
    );
    if (!rows.length) console.log(`No onboarding sessions for ${clientSlug}.`);
    for (const s of rows) {
      const qs = s.questions as { id: string; required: boolean }[];
      const req = qs.filter((q) => q.required);
      const covered = new Set<string>(s.covered);
      console.log(`\n${s.address} via ${s.channel_type}: ${s.status}, started ${s.started_at.toISOString().slice(0, 16).replace('T', ' ')}`);
      console.log(`  covered ${qs.filter((q) => covered.has(q.id)).length}/${qs.length} (required ${req.filter((q) => covered.has(q.id)).length}/${req.length})`);
      const missing = req.filter((q) => !covered.has(q.id)).map((q) => q.id);
      if (missing.length) console.log(`  still to cover: ${missing.join(', ')}`);
      for (const u of await store.listUpdates(clientId, { sessionId: s.id })) console.log(`  [${u.status}] ${describeUpdate(u)}`);
    }
  } else if (cmd === 'cancel') {
    if (!person) fail('Usage: cancel <client> --person <phone|email>');
    const s = await store.activeSession(clientId, agentRow.id, person!) ?? fail(`No onboarding in progress with ${person}`);
    const staged = await store.listUpdates(clientId, { sessionId: s.id, status: 'staged' });
    await store.setUpdates(clientId, staged.map((u) => u.id), { status: 'rejected', decidedBy: 'cancelled' });
    await store.setSessionStatus(s.id, 'cancelled');
    await store.audit({ clientId, agentId: agentRow.id, action: 'onboarding_cancelled', detail: { session_id: s.id, address: person, discarded: staged.length } });
    console.log(`Cancelled. ${staged.length} unsaved item(s) discarded. Nothing was sent.`);
  } else if (cmd === 'golive') {
    if (!person) fail('Usage: golive <client> --person <phone|email> [--roles owner,approver]');
    const who = await store.findSender(clientId, person!) ?? fail(`${person} isn't one of ${clientSlug}'s people`);
    const roles = (rolesFlag ?? 'owner,approver').split(',').map((r) => r.trim()).filter(Boolean);
    for (const r of roles) if (!['owner', 'approver', 'staff'].includes(r)) fail(`golive gives owner, approver or staff, not ${r}`);
    const phone = person!.startsWith('+') ? person! : null;
    const email = person!.includes('@') ? person! : null;
    for (const role of roles) await store.addClientPerson(clientId, { name: who.name ?? person!, phone, email, role, notes: null });
    await pool.query(`UPDATE agents SET status = 'active' WHERE id = $1 AND client_id = $2`, [agentRow.id, clientId]);
    await store.audit({ clientId, agentId: agentRow.id, action: 'agent_golive', detail: { person, roles, previous_status: agentRow.status } });
    console.log(`${clientSlug}.${agentRow.slug} is live. ${displayName(who.name, person!)} is now ${roles.join(' + ')}. Nothing was sent.`);
  } else {
    fail(`Unknown command ${cmd}`);
  }
} finally {
  await pool.end();
}

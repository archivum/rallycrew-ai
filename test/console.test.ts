import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { buildServer } from '../src/server.js';
import type { ConsoleDeps } from '../src/console/routes.js';
import type { AgentCard, AgentDetail, ClientSummary, Scope, Timeline } from '../src/console/repo.js';
import { COOKIE, SESSION_TTL_MS, signSession } from '../src/console/auth.js';
import { stepFields, type PlaybookChange, type PlaybookRepo, type PlaybookStep, type StepFields } from '../src/console/playbook.js';
import { renderBody } from '../src/console/views-playbook.js';
import { runDigest, startOfDay } from '../src/console/digest.js';
import type { OutboundMessage } from '../src/channels/types.js';
import { makeStore, BASE, channel } from './helpers.js';

const SECRET = 'console-test-secret';
const ADMIN = 'jan@example.com';
const NOW = new Date('2026-12-05T15:00:00Z');
const CONV = '11111111-1111-1111-1111-111111111111';
const OUT_MSG = '22222222-2222-2222-2222-222222222222';
const IN_MSG = '33333333-3333-3333-3333-333333333333';

const EMAIL_CONV = '44444444-4444-4444-4444-444444444444';
const mail = (id: string, direction: 'in' | 'out', body: string, subject: string | null, min: number) => ({
  kind: 'message' as const, id, at: new Date(NOW.getTime() + min * 60_000), direction, channel: 'email', conversationId: EMAIL_CONV,
  subject, fromName: direction === 'in' ? 'Mike LeChi' : null, body, attachments: [], feedback: [],
});

function timeline(): Timeline {
  return {
    clientId: channel.clientId, agentId: channel.agentId, clientSlug: 'lechi', agentSlug: 'pm', persona: 'Kira', timezone: 'America/Toronto',
    personName: 'Sam <b>', roles: 'tenant', counterparts: ['+14165559999'], phone: '+14165559999', emails: [],
    threads: [{ conversationId: CONV, channel: 'sms', counterpart: '+14165559999' }],
    items: [
      { kind: 'message', id: IN_MSG, at: NOW, direction: 'in', channel: 'sms', conversationId: CONV, subject: null, fromName: null, body: '<script>alert(1)</script> is the sink fixed?', attachments: [], feedback: [] },
      { kind: 'event', at: NOW, action: 'escalate_to_owner', detail: { summary: 'Leak <img src=x>' }, channel: 'sms' },
      { kind: 'message', id: OUT_MSG, at: NOW, direction: 'out', channel: 'sms', conversationId: CONV, subject: null, fromName: null, body: 'A person will follow up.', attachments: [], feedback: [] },
      mail('55555555-5555-5555-5555-555555555555', 'in', "[CC'd for your information: this email was written to bob@x.com, not to you. Don't reply to it; use it as context.]\n\nSubject: Enbridge bill\n\nBob, bill attached.", 'Enbridge bill', 1),
      mail('66666666-6666-6666-6666-666666666666', 'in', 'Subject: Garbage day\n\nWhen is garbage?\n\nOn Fri, Dec 5, Kira wrote:\n> earlier text', 'Garbage day', 2),
      mail('77777777-7777-7777-7777-777777777777', 'out', 'Hi Mike, Tuesday.\n\nKira', 'Re: Garbage day', 3),
      { kind: 'event', at: new Date(NOW.getTime() + 4 * 60_000), action: 'no_reply', detail: { reason: 'acknowledged the intro' }, channel: 'sms' },
    ],
  };
}

const CLIENTS: ClientSummary[] = [
  { id: channel.clientId, slug: 'lechi', name: 'Le Chi <Props>', status: 'active', timezone: 'America/Toronto', targetMargin: 0.8, agents: [{ id: channel.agentId, slug: 'pm', persona: 'Kira' }],
    lastActivity: NOW, pending: 1, flags: 0, escalations: 1, problems: 0, onboarding: 0 },
  { id: 'other-client', slug: 'other', name: 'Other Co', status: 'active', timezone: 'America/Toronto', targetMargin: 0.8, agents: [], lastActivity: null, pending: 0, flags: 0, escalations: 0, problems: 0, onboarding: 0 },
];
const AGENT_CARD: AgentCard = { id: channel.agentId, slug: 'pm', template: 'property_manager', status: 'active', persona: 'Kira', hasPhoto: false, channels: [{ type: 'sms', address: '+14165550000' }], conversations30d: 3 };
const AGENT_DETAIL: AgentDetail = {
  ...AGENT_CARD, clientId: channel.clientId, config: { persona_name: 'Kira', personality: 'Calm <and> kind', rules: ['No pets'] },
  knowledge: 'House rules\n- Garbage goes out Tuesday\n- Quiet after 10pm\nContacts\n- Plumber Dave 416-555-0101',
  version: 3,
  versions: [
    { version: 3, changedBy: 'jan@example.com', note: null, at: NOW, knowledge: 'House rules\n- Garbage goes out Tuesday\n- Quiet after 10pm\nContacts\n- Plumber Dave 416-555-0101' },
    { version: 2, changedBy: 'seed', note: 'first rules', at: new Date(NOW.getTime() - 86_400_000), knowledge: 'House rules\n- Garbage goes out Tuesday' },
  ],
  updates: [{ kind: 'fact', payload: { topic: '', fact: 'Plumber <Dave>' }, status: 'applied', proposedBy: '+14165550100', at: NOW }],
  learnedByWeek: [{ week: '2026-11-30', n: 1 }],
  stats: { conversations: 3, inbound: 7, outbound: 5, escalations: 1, approvals: 0, flags: 0 },
};

/** The console over a fake repo that records which scope each read used. */
async function consoleApp(opts: { users?: Record<string, { role: 'operator' | 'client'; clientId: string | null; clientName?: string; clientSlug?: string }> } = {}) {
  const s = makeStore();
  const users = new Map(Object.entries(opts.users ?? {}));
  const logins = new Map<string, { email: string; expiresAt: Date; used: boolean }>();
  const scopes: Scope[] = [];
  const feedback: { kind: string; note: string; messageId: string }[] = [];
  const emails: OutboundMessage[] = [];
  let now = NOW;
  const repo: ConsoleDeps['repo'] = {
    consoleUser: async (e) => users.get(e) ?? null,
    ensureOperator: async (e) => { if (!users.has(e)) users.set(e, { role: 'operator', clientId: null }); },
    createLogin: async (hash, email, expiresAt) => { logins.set(hash, { email, expiresAt, used: false }); },
    consumeLogin: async (hash, at) => {
      const l = logins.get(hash);
      if (!l || l.used || l.expiresAt <= at) return null;
      l.used = true;
      return l.email;
    },
    inbox: async (scope) => { scopes.push(scope); return []; },
    timeline: async (scope, id) => { scopes.push(scope); return id === CONV && (scope.clientIds === null || scope.clientIds.includes(channel.clientId)) ? timeline() : null; },
    messageForFeedback: async (scope, id) => {
      scopes.push(scope);
      if (scope.clientIds && !scope.clientIds.includes(channel.clientId)) return null;
      if (id === '77777777-7777-7777-7777-777777777777') return { id, clientId: channel.clientId, agentId: channel.agentId, conversationId: CONV, direction: 'out' };
      if (id === OUT_MSG) return { id, clientId: channel.clientId, agentId: channel.agentId, conversationId: CONV, direction: 'out' };
      if (id === IN_MSG) return { id, clientId: channel.clientId, agentId: channel.agentId, conversationId: CONV, direction: 'in' };
      return null;
    },
    addFeedback: async (f) => { feedback.push(f); },
    attachment: async () => null,
    today: async (scope) => { scopes.push(scope); return { approvals: [], sessions: [], flags: [], problems: [] }; },
    clientList: async (scope) => { scopes.push(scope); return CLIENTS.filter((c) => scope.clientIds === null || scope.clientIds.includes(c.id)); },
    clientBySlug: async (scope, slug) => { scopes.push(scope); return CLIENTS.find((c) => c.slug === slug && (scope.clientIds === null || scope.clientIds.includes(c.id))) ?? null; },
    agentCards: async () => [AGENT_CARD],
    people: async () => [{ name: 'Mike LeChi', phone: '+14165550100', email: null, roles: ['owner', 'approver'] }],
    agentDetail: async (_clientId, slug) => (slug === 'pm' ? AGENT_DETAIL : null),
    kpis: async (scope) => { scopes.push(scope); return { clients: 1, agents: 1, liveAgents: 1, conversations: 3, messages: 12, escalations: 1 }; },
  };
  const costs: ConsoleDeps['costs'] = {
    rows: async (from, to) => ({ from, to, claude: [{ clientId: channel.clientId, agentId: channel.agentId, day: '2026-12-05', usd: 1.5 }], smsEstimate: [], twilioActual: [], numbers: [], fixedMonthlyUsd: 0, activeClientIds: [channel.clientId] }),
    fees: async () => new Map([[channel.clientId, { clientId: channel.clientId, amount: 300, currency: 'CAD' as const, startsOn: '2026-12-01' }]]),
    usdCad: async () => 1.4,
    feeHistory: async () => [{ amount: 300, currency: 'CAD', startsOn: '2026-12-01' }],
    claudeCalls: async () => ({ calls: 4, inputTokens: 40_000, outputTokens: 2_000 }),
  };
  const steps: PlaybookStep[] = [
    { id: 's1', playbook: 'onboarding', position: 1, phase: 'Discovery call', title: 'Run the call', actor: 'rally_crew', timing: 'Day 0', body: 'Open with consent.\n- **The pain:** real examples\n- `npm run onboard`', updatedAt: NOW, updatedBy: 'seed' },
    { id: 's2', playbook: 'onboarding', position: 2, phase: 'Onboarding', title: 'Send the welcome', actor: 'platform', timing: 'Day 3', body: '<script>x</script>', updatedAt: NOW, updatedBy: 'seed' },
  ];
  const changes: PlaybookChange[] = [];
  const by = (id: string) => steps.find((x) => x.id === id) ?? null;
  const playbook = {
    steps: async () => [...steps],
    changes: async () => [...changes],
    add: async (_p: string, after: string | null, f: StepFields, who: string) => {
      const i = after ? steps.findIndex((x) => x.id === after) + 1 : 0;
      const id = `s${steps.length + 1}`;
      steps.splice(i, 0, { ...f, id, playbook: 'onboarding', position: i + 1, updatedAt: NOW, updatedBy: who });
      changes.unshift({ id: `c${changes.length}`, stepId: id, action: 'added', title: f.title, by: who, at: NOW });
      return id;
    },
    update: async (id: string, f: StepFields, who: string) => { const x = by(id); if (x) Object.assign(x, f, { updatedBy: who }); return x; },
    move: async (id: string, dir: 'up' | 'down') => {
      const i = steps.findIndex((x) => x.id === id); const j = dir === 'up' ? i - 1 : i + 1;
      if (i < 0) return null; if (j >= 0 && j < steps.length) [steps[i], steps[j]] = [steps[j]!, steps[i]!]; return steps[dir === 'up' ? Math.max(j, 0) : Math.min(j, steps.length - 1)]!;
    },
    remove: async (id: string) => { const x = by(id); if (x) steps.splice(steps.indexOf(x), 1); return x; },
  } as unknown as PlaybookRepo;
  const app = await buildServer(
    {
      store: s.store, resolveAuthToken: async () => null, publicBaseUrl: BASE, healthCheck: async () => {},
      onInbound: async () => {}, runInBackground: () => {},
      console: { repo, costs, playbook, store: s.store, sendEmail: async (m) => { emails.push(m); return { providerMessageId: 'e1' }; }, secret: SECRET, admins: [ADMIN], baseUrl: BASE, now: () => now },
    },
    { logger: false },
  );
  const cookie = (email: string, at = NOW) => `${COOKIE}=${encodeURIComponent(signSession(email, SECRET, at.getTime()))}`;
  return { app, s, emails, scopes, feedback, cookie, steps, changes, setNow: (d: Date) => { now = d; } };
}

const form = (o: Record<string, string>) => ({ payload: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

test('console pages need a session; the login page does not', async () => {
  const { app } = await consoleApp();
  const res = await app.inject({ method: 'GET', url: '/console' });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/console/login');
  const login = await app.inject({ method: 'GET', url: '/console/login' });
  assert.equal(login.statusCode, 200);
  // 'no-referrer' makes Safari post forms with Origin: null, which the origin check refuses.
  assert.equal(login.headers['referrer-policy'], 'same-origin');
  assert.equal((await app.inject({ method: 'GET', url: '/console/icon.png' })).headers['content-type'], 'image/png');
});

test('a sign-in link goes only to allowed emails, and the page never says which', async () => {
  const { app, emails } = await consoleApp();
  const stranger = await app.inject({ method: 'POST', url: '/console/login', ...form({ email: 'someone@else.com' }) });
  assert.match(stranger.body, /Check your email/);
  assert.equal(emails.length, 0);
  const admin = await app.inject({ method: 'POST', url: '/console/login', ...form({ email: 'Jan@Example.com' }) });
  assert.equal(admin.body.replace('jan@example.com', 'X'), stranger.body.replace('someone@else.com', 'X'), 'same page either way');
  assert.equal(emails.length, 1);
  assert.equal(emails[0]!.to, ADMIN);
  assert.equal(emails[0]!.email?.bcc, undefined, 'a sign-in link is never copied to anyone');
  assert.match(emails[0]!.body, /\/console\/auth\?t=/);
});

test('the magic link works once: GET only shows a button, POST signs in', async () => {
  const { app, emails } = await consoleApp();
  await app.inject({ method: 'POST', url: '/console/login', ...form({ email: ADMIN }) });
  const token = decodeURIComponent(/t=([^\s]+)/.exec(emails[0]!.body)![1]!);
  const page = await app.inject({ method: 'GET', url: `/console/auth?t=${encodeURIComponent(token)}` });
  assert.match(page.body, /Continue/);
  assert.equal(page.headers['set-cookie'], undefined, 'opening the link (e.g. a mail scanner) does not sign in');
  const ok = await app.inject({ method: 'POST', url: '/console/auth', ...form({ t: token }) });
  assert.equal(ok.statusCode, 303);
  assert.match(String(ok.headers['set-cookie']), /rc_console=.+HttpOnly; SameSite=Lax/);
  const again = await app.inject({ method: 'POST', url: '/console/auth', ...form({ t: token }) });
  assert.equal(again.statusCode, 400);
  assert.match(again.body, /expired or was already used/);
});

test('tampered, expired and no-longer-allowed sessions are rejected', async () => {
  const { app, cookie } = await consoleApp();
  assert.equal((await app.inject({ method: 'GET', url: '/console', headers: { cookie: cookie(ADMIN) } })).statusCode, 200);
  const forged = cookie(ADMIN).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  assert.equal((await app.inject({ method: 'GET', url: '/console', headers: { cookie: forged } })).statusCode, 302);
  const old = cookie(ADMIN, new Date(NOW.getTime() - SESSION_TTL_MS - 1000));
  assert.equal((await app.inject({ method: 'GET', url: '/console', headers: { cookie: old } })).statusCode, 302);
  assert.equal((await app.inject({ method: 'GET', url: '/console', headers: { cookie: cookie('ex-admin@example.com') } })).statusCode, 302);
});

test('a client user only ever queries their own client', async () => {
  const { app, cookie, scopes } = await consoleApp({ users: { 'mike@example.com': { role: 'client', clientId: 'other-client', clientSlug: 'other' } } });
  const c = { cookie: cookie('mike@example.com') };
  const home = await app.inject({ method: 'GET', url: '/console', headers: c });
  assert.equal(home.headers.location, '/console/clients/other', 'the overview sends them to their own client');
  assert.equal((await app.inject({ method: 'GET', url: '/console/clients', headers: c })).headers.location, '/console/clients/other');
  assert.equal((await app.inject({ method: 'GET', url: '/console/clients/lechi', headers: c })).statusCode, 404, "another client's page is not found");
  assert.equal((await app.inject({ method: 'GET', url: '/console/clients/lechi/agents/pm', headers: c })).statusCode, 404);
  const conv = await app.inject({ method: 'GET', url: `/console/c/${CONV}`, headers: c });
  assert.equal(conv.statusCode, 404, "another client's conversation is not found");
  assert.ok(scopes.length >= 3 && scopes.every((s) => JSON.stringify(s.clientIds) === '["other-client"]'));
});

test("a client user sees their own company's name and none of Rally Crew's internals", async () => {
  const { app, cookie } = await consoleApp({ users: { 'nader@example.com': { role: 'client', clientId: channel.clientId, clientName: 'TaxAtoZ', clientSlug: 'lechi' } } });
  const c = { cookie: cookie('nader@example.com') };
  const page = await app.inject({ method: 'GET', url: '/console/clients/lechi', headers: c });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /TaxAtoZ<small>with Rally Crew/);
  assert.doesNotMatch(page.body, /\/costs"|Overview/, 'no costs tab and no platform overview');
  assert.equal((await app.inject({ method: 'GET', url: '/console/clients/lechi/costs', headers: c })).statusCode, 404);
  const agent = await app.inject({ method: 'GET', url: '/console/clients/lechi/agents/pm', headers: c });
  assert.equal(agent.statusCode, 200);
  assert.doesNotMatch(agent.body, /lechi\.pm|Claude call/, 'no internal names or costs');
  const conv = await app.inject({ method: 'GET', url: `/console/c/${CONV}`, headers: c });
  assert.equal(conv.statusCode, 200);
  assert.match(conv.body, />Kira</);
  assert.doesNotMatch(conv.body, /lechi\.pm/, 'internal agent names stay hidden');
});

test('operators get the platform overview, the clients list and each client page', async () => {
  const { app, cookie } = await consoleApp();
  const h = { cookie: cookie(ADMIN) };
  const overview = await app.inject({ method: 'GET', url: '/console', headers: h });
  assert.equal(overview.statusCode, 200);
  assert.match(overview.body, /Agent console/);
  assert.match(overview.body, /Needs attention/);
  assert.match(overview.body, /Le Chi &lt;Props&gt;/, 'client names are escaped');
  assert.match(overview.body, /1 escalation/);
  assert.match(overview.body, /Fees per month/);
  assert.doesNotMatch(overview.body, /class="chips"/, 'no client filter chips');
  assert.equal((await app.inject({ method: 'GET', url: '/console/today', headers: h })).headers.location, '/console');
  assert.equal((await app.inject({ method: 'GET', url: '/console?client=lechi', headers: h })).headers.location, '/console/clients/lechi');

  const list = await app.inject({ method: 'GET', url: '/console/clients?q=other', headers: h });
  assert.match(list.body, /Other Co/);
  assert.doesNotMatch(list.body, /Le Chi/);

  const conversations = await app.inject({ method: 'GET', url: '/console/clients/lechi', headers: h });
  assert.equal(conversations.statusCode, 200);
  assert.match(conversations.body, /href="\/console\/clients\/lechi\/costs"/);
  const costs = await app.inject({ method: 'GET', url: '/console/clients/lechi/costs', headers: h });
  assert.equal(costs.statusCode, 200);
  assert.match(costs.body, /Suggested fee/);
  assert.match(costs.body, /\$300/);
  for (const tab of ['agents', 'people']) assert.equal((await app.inject({ method: 'GET', url: `/console/clients/lechi/${tab}`, headers: h })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/console/clients/nope', headers: h })).statusCode, 404);
});

test("the agent page shows skills, knowledge by section and how she's grown", async () => {
  const { app, cookie } = await consoleApp();
  const res = await app.inject({ method: 'GET', url: '/console/clients/lechi/agents/pm', headers: { cookie: cookie(ADMIN) } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Calm &lt;and&gt; kind/);
  assert.match(res.body, /Hands anything about money.*to Mike LeChi/);
  assert.match(res.body, /House rules<span class="n">2 facts/);
  assert.match(res.body, /Version 3: \+2 facts/);
  assert.match(res.body, /Learned: Plumber &lt;Dave&gt;/);
  assert.match(res.body, /4 Claude calls/);
  assert.equal((await app.inject({ method: 'GET', url: '/console/clients/lechi/agents/nope', headers: { cookie: cookie(ADMIN) } })).statusCode, 404);
});

test('the conversation page escapes everything people wrote', async () => {
  const { app, cookie } = await consoleApp();
  const res = await app.inject({ method: 'GET', url: `/console/c/${CONV}?tab=texts`, headers: { cookie: cookie(ADMIN) } });
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /<script>alert|<img src=x>|Sam <b>/);
  assert.match(res.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(res.body, /Escalated to the owner: Leak &lt;img src=x&gt;/);
  assert.match(res.body, /Sam &lt;b&gt;/);
  assert.match(res.body, new RegExp(`/console/m/${OUT_MSG}/flag`), 'feedback forms on the agent\'s messages');
  assert.doesNotMatch(res.body, new RegExp(`/console/m/${IN_MSG}/flag`), 'none on inbound messages');
});

test('flagging records feedback; cross-site posts and inbound messages are refused', async () => {
  const { app, cookie, feedback, s } = await consoleApp();
  const c = cookie(ADMIN);
  const ok = await app.inject({ method: 'POST', url: `/console/m/${OUT_MSG}/flag`, ...form({ note: 'too vague' }), headers: { ...form({}).headers, cookie: c, origin: BASE } });
  assert.equal(ok.statusCode, 303);
  assert.deepEqual(feedback.map((f) => [f.kind, f.note]), [['flag', 'too vague']]);
  assert.ok(s.audits.some((a) => a.action === 'feedback_flagged' && a.conversationId === CONV));
  const evil = await app.inject({ method: 'POST', url: `/console/m/${OUT_MSG}/flag`, ...form({ note: 'x' }), headers: { ...form({}).headers, cookie: c, origin: 'https://evil.example' } });
  assert.equal(evil.statusCode, 403);
  const inbound = await app.inject({ method: 'POST', url: `/console/m/${IN_MSG}/flag`, ...form({ note: 'x' }), headers: { ...form({}).headers, cookie: c } });
  assert.equal(inbound.statusCode, 400);
  assert.equal(feedback.length, 1);
});

test('teaching saves the fact to knowledge as a new version at once', async () => {
  const { app, cookie, feedback, s } = await consoleApp();
  const res = await app.inject({ method: 'POST', url: `/console/m/${OUT_MSG}/teach`, ...form({ fact: 'The plumber is Dave, 905-555-0100.' }), headers: { ...form({}).headers, cookie: cookie(ADMIN) } });
  assert.equal(res.statusCode, 303);
  assert.match(s.store.agents[0]!.knowledge, /The plumber is Dave, 905-555-0100\./);
  assert.equal(s.store.knowledgeVersions.length, 1);
  assert.deepEqual(feedback.map((f) => f.kind), ['teach']);
});

test('the digest sends once a day after 8am Toronto, and not on quiet days', async () => {
  const claimed = new Set<string>();
  const sent: OutboundMessage[] = [];
  let activity = 0;
  const repo = {
    claimDigest: async (d: string) => (claimed.has(d) ? false : (claimed.add(d), true)),
    releaseDigest: async (d: string) => { claimed.delete(d); },
    digestStats: async () => ({ agents: [{ clientSlug: 'lechi', agentSlug: 'pm', persona: 'Kira', conversations: activity, inbound: activity, outbound: activity, escalations: 0, approvals: 0, learned: 0, flags: 0 }] }),
    today: async () => ({ approvals: [], sessions: [], flags: [], problems: [] }),
  };
  const run = (iso: string) => runDigest({ repo, sendEmail: async (m) => { sent.push(m); return { providerMessageId: 'd' }; }, to: ['hello@example.com'], baseUrl: BASE, now: () => new Date(iso), log: pino({ level: 'silent' }) });
  assert.equal(await run('2026-12-05T12:30:00Z'), 'skipped', '7:30am Toronto is too early');
  assert.equal(await run('2026-12-05T13:05:00Z'), 'quiet', 'nothing happened yesterday');
  activity = 2;
  assert.equal(await run('2026-12-06T13:05:00Z'), 'sent');
  assert.equal(await run('2026-12-06T18:00:00Z'), 'skipped', 'once a day');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.body, /Yesterday \(2026-12-05\)/);
  assert.match(sent[0]!.body, /Kira \(lechi\.pm\): 2 conversation/);
  assert.match(sent[0]!.body, /\/console/);
});

test('startOfDay finds local midnight, across DST too', () => {
  assert.equal(startOfDay('2026-12-05', 'America/Toronto').toISOString(), '2026-12-05T05:00:00.000Z');
  assert.equal(startOfDay('2026-07-01', 'America/Toronto').toISOString(), '2026-07-01T04:00:00.000Z');
});

test('texts and emails are shown apart: one text thread, emails grouped by subject', async () => {
  const { app, cookie } = await consoleApp();
  const c = { cookie: cookie(ADMIN) };
  const texts = (await app.inject({ method: 'GET', url: `/console/c/${CONV}?tab=texts`, headers: c })).body;
  assert.match(texts, /is the sink fixed/);
  assert.doesNotMatch(texts, /When is garbage/, 'emails stay out of the text thread');
  assert.match(texts, /No reply needed: acknowledged the intro/);
  assert.match(texts, /Texts<span class="n">2<\/span>/);
  assert.match(texts, /Email<span class="n">3<\/span>/);
  const email = (await app.inject({ method: 'GET', url: `/console/c/${CONV}?tab=email`, headers: c })).body;
  assert.doesNotMatch(email, /is the sink fixed/, 'texts stay out of email');
  assert.equal((email.match(/<section class="thread">/g) ?? []).length, 2, 'two threads: Garbage day and Enbridge bill');
  assert.ok(email.indexOf('<h3>Garbage day</h3>') < email.indexOf('<h3>Enbridge bill</h3>'), 'newest thread first');
  assert.match(email, /CC&#39;d · read only|CC'd · read only/);
  assert.doesNotMatch(email, /CC&#39;d for your information|Subject: Garbage day/, 'agent-only notes are not shown as email text');
  assert.match(email, /Show quoted text/);
  assert.match(email, /\/console\/m\/77777777-7777-7777-7777-777777777777\/flag/);
  const activity = (await app.inject({ method: 'GET', url: `/console/c/${CONV}?tab=activity`, headers: c })).body;
  assert.match(activity, /Escalated to the owner/);
});

test('the 6-digit code signs in once (for home-screen apps), and guessing is cut off', async () => {
  const { app, emails } = await consoleApp();
  await app.inject({ method: 'POST', url: '/console/login', ...form({ email: ADMIN }) });
  const code = /code: (\d{6})$/.exec(emails[0]!.email!.subject)![1]!;
  assert.match(emails[0]!.body, new RegExp(`${code.slice(0, 3)} ${code.slice(3)}`));
  const wrong = await app.inject({ method: 'POST', url: '/console/code', ...form({ email: ADMIN, code: code === '000000' ? '111111' : '000000' }) });
  assert.equal(wrong.statusCode, 400);
  const ok = await app.inject({ method: 'POST', url: '/console/code', ...form({ email: ADMIN, code: `${code.slice(0, 3)} ${code.slice(3)}` }) });
  assert.equal(ok.statusCode, 303);
  assert.match(String(ok.headers['set-cookie']), /rc_console=/);
  const again = await app.inject({ method: 'POST', url: '/console/code', ...form({ email: ADMIN, code }) });
  assert.equal(again.statusCode, 400, 'single use');
  for (let i = 0; i < 3; i++) await app.inject({ method: 'POST', url: '/console/code', ...form({ email: ADMIN, code: '999999' }) });
  const blocked = await app.inject({ method: 'POST', url: '/console/code', ...form({ email: ADMIN, code: '999999' }) });
  assert.match(blocked.body, /Too many tries/);
});

test('playbook: operators read the timeline and edit, move, add and delete steps; client users never see it', async () => {
  const { app, cookie, steps, changes } = await consoleApp({ users: { 'mike@example.com': { role: 'client', clientId: channel.clientId, clientSlug: 'lechi' } } });
  const h = { cookie: cookie(ADMIN) };
  assert.equal((await app.inject({ method: 'GET', url: '/console/playbook', headers: h })).headers.location, '/console/playbook/onboarding');
  const page = (await app.inject({ method: 'GET', url: '/console/playbook/onboarding', headers: h })).body;
  assert.match(page, /Run the call/);
  assert.match(page, /<b>The pain:<\/b>/);
  assert.match(page, /<code>npm run onboard<\/code>/);
  assert.match(page, /&lt;script&gt;/, 'step text is escaped');
  assert.doesNotMatch(page, /Add a step here/, 'read mode has no editing controls');
  assert.match((await app.inject({ method: 'GET', url: '/console/playbook/onboarding?edit=1', headers: h })).body, /Add a step here/);
  assert.equal((await app.inject({ method: 'GET', url: '/console/playbook/nope', headers: h })).statusCode, 404);

  const form = (o: Record<string, string>) => ({ ...h, 'content-type': 'application/x-www-form-urlencoded', payload: new URLSearchParams(o).toString() });
  const post = (url: string, o: Record<string, string>) => { const { payload, ...headers } = form(o); return app.inject({ method: 'POST', url, headers, payload }); };
  const fields = { phase: 'Discovery call', title: 'Save the transcript', actor: 'rally_crew', timing: 'Day 0', body: 'Full transcript' };
  const added = await post('/console/playbook/onboarding/steps', { ...fields, after: 's1' });
  assert.equal(added.statusCode, 303);
  assert.deepEqual(steps.map((x) => x.title), ['Run the call', 'Save the transcript', 'Send the welcome']);
  assert.equal(changes[0]?.by, ADMIN);
  assert.equal((await post('/console/playbook/onboarding/steps', { ...fields, actor: 'boss' })).statusCode, 400, 'unknown actor');
  assert.equal((await post('/console/playbook/steps/s1', { ...fields, title: 'Run the discovery call' })).statusCode, 303);
  assert.equal(steps[0]?.title, 'Run the discovery call');
  await post('/console/playbook/steps/s2/move', { dir: 'up' });
  assert.deepEqual(steps.map((x) => x.id), ['s1', 's2', 's3']);
  await post('/console/playbook/steps/s2/delete', {});
  assert.equal(steps.length, 2);
  assert.equal((await post('/console/playbook/steps/missing', fields)).statusCode, 404);

  const m = { cookie: cookie('mike@example.com') };
  assert.equal((await app.inject({ method: 'GET', url: '/console/playbook/onboarding', headers: m })).statusCode, 404, 'client users never see the playbook');
  const { payload, ...headers } = form(fields);
  assert.equal((await app.inject({ method: 'POST', url: '/console/playbook/steps/s1', headers: { ...headers, cookie: m.cookie }, payload })).statusCode, 404);
  assert.doesNotMatch((await app.inject({ method: 'GET', url: '/console/clients/lechi', headers: m })).body, /Playbook/);
});

test('playbook step text: bullets, bold and code, escaped; forms are cleaned', () => {
  assert.equal(renderBody('Hi <b>\n- one\n- **two**\n\nUse `x`'), '<p>Hi &lt;b&gt;</p><ul><li>one</li><li><b>two</b></li></ul><p>Use <code>x</code></p>');
  assert.equal(stepFields({ phase: ' A ', title: 'B', actor: 'client', body: 'x\r\ny' })?.body, 'x\ny');
  assert.equal(stepFields({ phase: 'A', title: '', actor: 'client' }), null);
  assert.equal(stepFields({ phase: 'A', title: 'B', actor: 'nobody' }), null);
});

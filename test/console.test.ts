import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { buildServer } from '../src/server.js';
import type { ConsoleDeps } from '../src/console/routes.js';
import type { Scope, Timeline } from '../src/console/repo.js';
import { COOKIE, SESSION_TTL_MS, signSession } from '../src/console/auth.js';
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

/** The console over a fake repo that records which scope each read used. */
async function consoleApp(opts: { users?: Record<string, { role: 'operator' | 'client'; clientId: string | null; clientName?: string }> } = {}) {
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
  };
  const app = await buildServer(
    {
      store: s.store, resolveAuthToken: async () => null, publicBaseUrl: BASE, healthCheck: async () => {},
      onInbound: async () => {}, runInBackground: () => {},
      console: { repo, store: s.store, sendEmail: async (m) => { emails.push(m); return { providerMessageId: 'e1' }; }, secret: SECRET, admins: [ADMIN], baseUrl: BASE, now: () => now },
    },
    { logger: false },
  );
  const cookie = (email: string, at = NOW) => `${COOKIE}=${encodeURIComponent(signSession(email, SECRET, at.getTime()))}`;
  return { app, s, emails, scopes, feedback, cookie, setNow: (d: Date) => { now = d; } };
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
  const { app, cookie, scopes } = await consoleApp({ users: { 'mike@example.com': { role: 'client', clientId: 'other-client' } } });
  const c = { cookie: cookie('mike@example.com') };
  await app.inject({ method: 'GET', url: '/console', headers: c });
  await app.inject({ method: 'GET', url: '/console/today', headers: c });
  const conv = await app.inject({ method: 'GET', url: `/console/c/${CONV}`, headers: c });
  assert.equal(conv.statusCode, 404, "another client's conversation is not found");
  assert.ok(scopes.length >= 3 && scopes.every((s) => JSON.stringify(s.clientIds) === '["other-client"]'));
});

test("a client user sees their own company's name and none of Rally Crew's internals", async () => {
  const { app, cookie } = await consoleApp({ users: { 'nader@example.com': { role: 'client', clientId: channel.clientId, clientName: 'TaxAtoZ' } } });
  const c = { cookie: cookie('nader@example.com') };
  const today = await app.inject({ method: 'GET', url: '/console/today', headers: c });
  assert.equal(today.statusCode, 200);
  assert.match(today.body, /TaxAtoZ<small>with Rally Crew/);
  assert.doesNotMatch(today.body, /Onboarding|Problems/);
  const conv = await app.inject({ method: 'GET', url: `/console/c/${CONV}`, headers: c });
  assert.equal(conv.statusCode, 200);
  assert.match(conv.body, /with Kira</);
  assert.doesNotMatch(conv.body, /lechi\.pm/, 'internal agent names stay hidden');

  const { app: opApp, cookie: opCookie } = await consoleApp();
  const opToday = await opApp.inject({ method: 'GET', url: '/console/today', headers: { cookie: opCookie(ADMIN) } });
  assert.match(opToday.body, /Agent console/);
  assert.match(opToday.body, /Onboarding/);
  assert.match(opToday.body, /Problems/);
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

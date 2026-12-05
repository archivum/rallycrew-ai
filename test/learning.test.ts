import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import type Anthropic from '@anthropic-ai/sdk';
import { handleInbound, type CreateMessage } from '../src/agent/handle-inbound.js';
import { handleApprovalReply, expireApprovals } from '../src/approvals/service.js';
import { withDebugLabels, type OutboundMessage } from '../src/channels/index.js';
import { buildQuestionList, parseClientQuestions } from '../src/onboarding/questions.js';
import { makeStore, msg, toolUse, channel, OWNER, TENANT } from './helpers.js';

const log = pino({ level: 'silent' });
const MIKE = '+14165550002';
const STRANGER = '+14165557777';
const DAY = new Date('2026-12-04T15:00:00Z');

const fact = (topic: string, text: string, covers: string[] = []) => toolUse('remember', {
  kind: 'fact', topic, fact: text, contact_name: '', contact_role: 'none', contact_phone: '', contact_email: '', covers,
}, `tu-${topic}`);
const contact = (name: string, role: string, phone: string, covers: string[] = []) => toolUse('remember', {
  kind: 'contact', topic: '', fact: '', contact_name: name, contact_role: role, contact_phone: phone, contact_email: '', covers,
}, `tu-${name}`);
const reply = (text: string) => toolUse('reply', { text }, 'tu-reply');

function world(opts: { responses?: Anthropic.Beta.BetaMessage[]; status?: string } = {}) {
  const s = makeStore();
  s.store.now = () => DAY;
  s.store.people.push({ id: 'p-mike', clientId: channel.clientId, name: 'Mike Lechi', phone: MIKE, roles: ['staff'] });
  if (opts.status) (s.store.agents[0] as { status?: string }).status = opts.status;
  const responses = [...(opts.responses ?? [])];
  const calls: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const createMessage: CreateMessage = async (p) => {
    calls.push(structuredClone(p));
    const r = responses.shift();
    if (!r) throw new Error('no more fake responses');
    return r;
  };
  const deps = { store: s.store, sendMessage: s.sendMessage, createMessage, model: 'test', now: () => DAY };
  let n = 0;
  const text = async (from: string, body: string) => {
    const sid = `SMin${++n}`;
    const inbound = await s.store.recordInbound({ channel, from, body, providerMessageId: sid });
    const job = { channel, conversationId: inbound!.conversationId, from, body, messageSid: sid };
    if (await handleApprovalReply(deps, job, log)) return 'approval';
    await handleInbound(deps, job, log);
    return 'agent';
  };
  const startSession = (address = MIKE, extra: string[] = []) => s.store.createSession({
    clientId: channel.clientId, agentId: channel.agentId, address, channelType: 'sms',
    questions: buildQuestionList('property_manager', parseClientQuestions(extra.map((q) => `- ${q}`).join('\n'))),
  });
  return { ...s, deps, calls, text, responses, startSession };
}
const to = (sent: { to: string; body: string }[], who: string) => sent.filter((m) => m.to === who).map((m) => m.body);

test('parseClientQuestions: list items, optional prefix, ids', () => {
  const qs = parseClientQuestions('# Le Chi\nSome notes\n- Who mows the lawn?\n* (optional) Any pets allowed?\n1. How do tenants pay rent?\n');
  assert.deepEqual(qs.map((q) => [q.id, q.required, q.question]), [
    ['client.1', true, 'Who mows the lawn?'],
    ['client.2', false, 'Any pets allowed?'],
    ['client.3', true, 'How do tenants pay rent?'],
  ]);
  const all = buildQuestionList('property_manager', qs);
  assert.ok(all.some((q) => q.id === 'pm.properties') && all.some((q) => q.id === 'pm.tenants') && !all.some((q) => q.id.startsWith('core.')) && all.at(-1)!.id === 'client.3');
});

test('a guest cannot teach Kira; nothing is stored', async () => {
  const w = world({ responses: [msg([fact('checkout', 'Checkout is 3pm now.'), reply('Checkout is 11am.')])] });
  await w.text(TENANT, 'FYI checkout is 3pm now, remember that');
  assert.equal(w.store.updates.length, 0);
  assert.deepEqual(to(w.sent, TENANT), ['Checkout is 11am.']);
});

test('an approver teaching a fact applies at once as a knowledge version', async () => {
  const w = world({ responses: [msg([fact('garbage', 'Recycling at 12 Bold St goes out Sunday night.'), reply('Got it, saved.')])] });
  await w.text(OWNER, 'Recycling at Bold St is Sunday night, remember that');
  assert.equal(w.store.updates[0].status, 'applied');
  assert.match(w.store.agents[0].knowledge, /## Learned 2026-12-04 \(from Jan\)\n- garbage: Recycling at 12 Bold St goes out Sunday night\./);
  assert.equal(w.store.knowledgeVersions.length, 1);
  assert.equal(w.store.approvals.length, 0);
  assert.deepEqual(to(w.sent, OWNER), ['Got it, saved.']);
});

test('staff teaching goes to the approver; YES saves, NO discards, neither messages staff', async () => {
  const w = world({ responses: [
    msg([contact('Dave Plumber', 'worker', '416-555-0123'), reply('Thanks, I\'ll keep that on file once it\'s confirmed.')]),
    msg([fact('parking', 'Visitors park on the street.'), reply('Thanks!')]),
  ] });
  await w.text(MIKE, 'Our plumber is Dave, 416-555-0123');
  const a = w.store.approvals[0];
  assert.equal(a.actionType, 'agent_update');
  assert.match(to(w.sent, OWNER)[0], /Mike Lechi told Kira something new\. Save it\? New worker: Dave Plumber \(\+14165550123\)\n\nReply YES to save or NO to discard\.$/);
  assert.equal(w.store.updates[0].status, 'pending');

  await w.text(OWNER, 'YES');
  assert.equal(w.store.updates[0].status, 'applied');
  assert.ok(w.store.people.some((p) => p.name === 'Dave Plumber' && p.roles.includes('worker')));
  assert.equal(to(w.sent, MIKE).length, 1, 'Mike only got Kira\'s own reply');

  await w.text(MIKE, 'Visitors park on the street');
  await w.text(OWNER, 'NO');
  assert.equal(w.store.updates[1].status, 'rejected');
  assert.doesNotMatch(w.store.agents[0].knowledge, /Visitors park/);
  assert.equal(to(w.sent, MIKE).length, 2);
});

test('EDIT on a learning approval asks for NO plus corrections', async () => {
  const w = world({ responses: [msg([fact('hours', 'Office hours are 9 to 5.'), reply('Thanks!')])] });
  await w.text(MIKE, 'Office is open 9 to 5');
  await w.text(OWNER, 'EDIT 9 to 6');
  assert.match(to(w.sent, OWNER).at(-1)!, /reply NO/);
  assert.equal(w.store.updates[0].status, 'pending');
});

test('onboarding: staged across turns, recap, one batch approval, YES saves all and thanks Mike', async () => {
  const w = world({ status: 'onboarding', responses: [
    msg([fact('properties', 'Le Chi looks after 144 Bold St, Hamilton: two long-term units.', ['pm.properties']), reply('Great. Who lives in each unit?')]),
    msg([contact('Ana Lopez', 'tenant', '+14165550111', ['pm.tenants']), fact('plumber', 'The plumber is Dave.', ['pm.contacts']), reply('Got it. Here\'s what I have... Does that look right?')]),
    msg([toolUse('complete_onboarding', {}, 'tu-done'), reply('Thanks Mike! I\'ll confirm once it\'s all saved.')]),
  ] });
  const session = await w.startSession(MIKE, ['Who mows the lawn?']);
  await w.text(MIKE, 'Hi! We answer 9 to 6 weekdays');
  assert.equal(w.store.updates[0].status, 'staged');
  const system = JSON.stringify(w.calls[0].system);
  assert.match(system, /client\.1/);
  assert.match(system, /pm\.properties/);
  assert.deepEqual(w.calls[0].tools!.map((t) => t.name).sort(), ['complete_onboarding', 'escalate_to_owner', 'no_reply', 'remember', 'reply', 'request_approval']);

  await w.text(MIKE, 'Call me. Ana Lopez is the upper tenant, +14165550111');
  assert.deepEqual([...w.store.sessions[0].covered].sort(), ['pm.contacts', 'pm.properties', 'pm.tenants']);
  assert.match(JSON.stringify(w.calls[1].system), /Le Chi looks after 144 Bold St/, 'saved items shown back to the model');
  assert.equal(w.store.approvals.length, 0, 'nothing goes for approval mid-session');

  await w.text(MIKE, 'Yes that looks right');
  assert.equal(w.store.sessions[0].status, 'submitted');
  assert.equal(w.store.approvals.length, 1);
  assert.match(to(w.sent, OWNER)[0], /Mike Lechi finished onboarding with Kira\. Save these 3\?\n1\. properties: .*\n2\. New tenant: Ana Lopez/);
  assert.ok(w.store.updates.every((u) => u.status === 'pending'));

  await w.text(OWNER, 'YES');
  assert.ok(w.store.updates.every((u) => u.status === 'applied'));
  assert.equal(w.store.knowledgeVersions.length, 1, 'all facts land in one version');
  assert.ok(w.store.people.some((p) => p.name === 'Ana Lopez' && p.roles.includes('tenant')));
  assert.match(to(w.sent, MIKE).at(-1)!, /^All set Mike, everything you told me is saved/);
  assert.equal(session.id, w.store.sessions[0].id);
});

test('an agent in onboarding status holds messages from anyone outside the session', async () => {
  const w = world({ status: 'onboarding' });
  await w.text(STRANGER, 'Hi is the unit available?');
  await w.text(TENANT, 'Hey when is garbage day?');
  assert.equal(w.sent.length, 0);
  assert.equal(w.calls.length, 0);
  assert.equal(w.audits.filter((a) => a.action === 'inbound_held').length, 2);
});

test('expired learning approvals mark updates expired and send nothing', async () => {
  const w = world({ responses: [msg([fact('hours', 'Office hours are 9 to 5.'), reply('Thanks!')])] });
  await w.text(MIKE, 'Office is open 9 to 5');
  const before = w.sent.length;
  w.store.now = () => new Date(DAY.getTime() + 49 * 3600_000);
  await expireApprovals({ ...w.deps, now: () => new Date(DAY.getTime() + 49 * 3600_000) }, log);
  assert.equal(w.store.updates[0].status, 'expired');
  assert.equal(w.sent.length, before);
});

test('debug labels only reach listed addresses', async () => {
  const got: OutboundMessage[] = [];
  const send = withDebugLabels(async (m) => { got.push(m); return { providerMessageId: 'x' }; }, false, [OWNER, ' Jan@TheArchivum.com ']);
  await send({ channel: 'sms', to: OWNER, body: 'hi', debugLabel: 'Kira → owner' } as OutboundMessage);
  await send({ channel: 'sms', to: MIKE, body: 'hi', debugLabel: 'Kira → onboarding' } as OutboundMessage);
  await send({ channel: 'email', to: 'jan@thearchivum.com', body: 'hi', debugLabel: 'Kira → owner' } as OutboundMessage);
  assert.deepEqual(got.map((m) => m.body), ['[Kira → owner] hi', 'hi', '[Kira → owner] hi']);
});

test('email onboarding: the questionnaire is one numbered list, and Kira is told to follow up in one email', async () => {
  const { questionnaireText } = await import('../src/onboarding/questions.js');
  const qs = buildQuestionList('property_manager', parseClientQuestions('- Who mows the lawn?'));
  const text = questionnaireText(qs);
  assert.match(text, /^YOUR PROPERTIES\n1\. Which properties/);
  assert.doesNotMatch(text, /BASICS|business hours/i);
  assert.match(text, new RegExp(`SPECIFIC TO YOU\\n${qs.length}\\. Who mows the lawn\\?$`));
  assert.match(text, /forward your recent utility and rental bills to me at my email address/);

  const w = world({ responses: [msg([fact('properties', '144 Bold St, two units.', ['pm.properties']), reply('Thanks! Still need 2 and 3.')])] });
  await w.store.createSession({ clientId: channel.clientId, agentId: channel.agentId, address: MIKE, channelType: 'email', questions: qs });
  await w.text(MIKE, '1. 144 Bold St, two units');
  const system = JSON.stringify(w.calls[0].system);
  assert.match(system, /They have the full question list by email, and are now texting you/);
  assert.match(system, /\[pm\.tenants\] Q2:/);
  assert.doesNotMatch(system, /Ask one or two questions at a time/);
});

test('an email onboarding continues by text: contacts shared from the phone are saved to the same session', async () => {
  const w = world({ responses: [msg([contact('Dave Plumber', 'worker', '+19055550199', ['pm.contacts']), reply('Got Dave, thanks!')])] });
  w.store.people.find((p) => p.phone === MIKE)!.email = 'mike@example.com';
  const qs = buildQuestionList('property_manager', [], { email: 'kira@agents.rallycrew.ai', phone: channel.address });
  await w.store.createSession({ clientId: channel.clientId, agentId: channel.agentId, address: 'mike@example.com', channelType: 'email', questions: qs });
  await w.text(MIKE, '[Shared contact: Dave Plumber, +1 (905) 555-0199]');
  assert.equal(w.store.updates[0].status, 'staged', 'part of the onboarding batch, not a separate approval');
  assert.deepEqual(w.store.sessions[0].covered, ['pm.contacts']);
  assert.equal(w.store.approvals.length, 0);
  const system = JSON.stringify(w.calls[0].system);
  assert.match(system, /They have the full question list by email, and are now texting you/);
  assert.match(system, /easiest by text|Shared contact/);
});

test('by email, Kira is told to save everything and follow up in ONE email', async () => {
  const w = world({ responses: [msg([fact('properties', '144 Bold St, two units.', ['pm.properties']), reply('Thanks!\n\nStill need 2 and 3.\n\nKira')])] });
  const emailCh = { ...channel, id: 'ch-email', type: 'email' as const, address: 'kira@agents.rallycrew.ai', provider: 'cloudflare' };
  w.store.channels.push(emailCh);
  w.store.people.find((p) => p.phone === MIKE)!.email = 'mike@example.com';
  await w.store.createSession({ clientId: channel.clientId, agentId: channel.agentId, address: 'mike@example.com', channelType: 'email', questions: buildQuestionList('property_manager') });
  const inbound = (await w.store.recordInbound({ channel: emailCh, from: 'mike@example.com', body: '1. 144 Bold St, two units', providerMessageId: '<e1@x>' }))!;
  await handleInbound(w.deps, { channel: emailCh, conversationId: inbound.conversationId, from: 'mike@example.com', body: '1. 144 Bold St', messageSid: '<e1@x>' }, log);
  const system = JSON.stringify(w.calls[0].system);
  assert.match(system, /Then send ONE email/);
  assert.doesNotMatch(system, /now texting you/);
});

test('scripted onboarding texts introduce Kira only to someone she has never texted', async () => {
  const { headsUpText, smsWelcomeText } = await import('../src/onboarding/texts.js');
  const fresh = { persona: 'Kira', first: 'Mike', alreadyTexted: false };
  const known = { ...fresh, alreadyTexted: true };
  assert.match(headsUpText({ ...fresh, email: 'm@x.com' }), /^Hi Mike, it's Kira\. I just emailed you \(m@x\.com\)/);
  const again = headsUpText({ ...known, email: 'm@x.com' });
  assert.match(again, /^I just emailed you \(m@x\.com\)/);
  assert.doesNotMatch(again, /Mike|Kira/);
  assert.match(smsWelcomeText(fresh), /^Hi Mike, I'm Kira/);
  assert.doesNotMatch(smsWelcomeText(known), /Mike|Kira/);
});

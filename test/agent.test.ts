import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import type Anthropic from '@anthropic-ai/sdk';
import { handleInbound, toMessageParams, type CreateMessage } from '../src/agent/handle-inbound.js';
import { buildSystem } from '../src/agent/prompt.js';
import { allowedTools } from '../src/agent/templates.js';
import { parseAgentConfig } from '../src/agent/config.js';
import { makeStore, msg, toolUse, channel, OWNER, TENANT } from './helpers.js';

const log = pino({ level: 'silent' });

async function run(responses: (Anthropic.Beta.BetaMessage | Error)[], opts: { from?: string; body?: string; config?: unknown; owners?: boolean } = {}) {
  const s = makeStore({ config: opts.config, owners: opts.owners });
  const from = opts.from ?? TENANT;
  const body = opts.body ?? 'When is garbage day?';
  const inbound = await s.store.recordInbound({ channel, from, body, providerMessageId: 'SMin' });
  const calls: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const createMessage: CreateMessage = async (params) => {
    calls.push(structuredClone(params));
    const next = responses.shift();
    if (!next) throw new Error('no more fake responses');
    if (next instanceof Error) throw next;
    return next;
  };
  await handleInbound(
    { store: s.store, sendMessage: s.sendMessage, createMessage, model: 'claude-sonnet-5-5', now: () => new Date('2026-12-04T15:00:00Z') },
    { channel, conversationId: inbound!.conversationId, from, body, messageSid: 'SMin' },
    log,
  );
  return { ...s, calls };
}

test('reply: answers the sender, stores and audits it', async () => {
  const { sent, audits, calls, conversations, convOf } = await run([
    msg([toolUse('reply', { text: 'Garbage day is Tuesday.' })]),
  ]);
  assert.deepEqual(sent.map((m) => [m.to, m.body]), [[TENANT, 'Garbage day is Tuesday.']]);
  assert.equal(audits[0].action, 'send_message');
  assert.equal(audits[0].clientId, 'cl1');
  assert.deepEqual(conversations.get(convOf(TENANT))?.at(-1), { direction: 'out', body: 'Garbage day is Tuesday.' });
  // Request shape: model from config, fallbacks on, auto tool choice, history ends with the sender's text.
  assert.equal(calls[0].model, 'claude-sonnet-5-5');
  assert.equal(calls[0].fallbacks, 'default');
  assert.deepEqual(calls[0].tool_choice, { type: 'auto' });
  assert.deepEqual(calls[0].messages, [{ role: 'user', content: 'When is garbage day?' }]);
  assert.equal(calls[0].metadata?.user_id, 'lechi.pm');
  // Once a response went out the loop stops: no second, billed model call.
  assert.equal(calls.length, 1);
});

test('escalate: texts the owner with a summary and sends the sender a holding message', async () => {
  const { sent, audits, conversations, convOf } = await run(
    [msg([toolUse('escalate_to_owner', { summary: 'URGENT: Sam (upper unit) reports a leaking ceiling.', message_to_sender: 'Thanks Sam, I have passed this on. Someone will follow up shortly.', urgent: true })]),
     msg([], 'end_turn')],
    { body: 'Water is dripping from my ceiling' },
  );
  assert.equal(sent.length, 2);
  assert.equal(sent[0].to, OWNER);
  assert.match(sent[0].body, /^URGENT \[lechi\.pm\] Kira escalated a message from Sam \(\+14165559999\): Sam \(upper unit\) reports a leaking ceiling\./);
  assert.match(sent[0].body, /They wrote: "Water is dripping from my ceiling"/);
  assert.equal(sent[1].to, TENANT);
  assert.deepEqual(audits.map((a) => a.action), ['send_message', 'escalate_to_owner', 'send_message']);
  // The owner's text lands in the owner's own conversation with Kira.
  assert.equal(conversations.get(convOf(OWNER))?.length, 1);
});

test('only one response per inbound message', async () => {
  const { sent, calls } = await run([
    msg([toolUse('reply', { text: 'one' }, 'a'), toolUse('reply', { text: 'two' }, 'b')]),
    msg([], 'end_turn'),
  ]);
  assert.deepEqual(sent.map((m) => m.body), ['one']);
  // The loop stops once a response went out.
  assert.equal(calls.length, 1);
});

test('refusal falls back to escalation without running tools', async () => {
  const { sent, audits } = await run([msg([toolUse('reply', { text: 'partial' })], 'refusal')]);
  assert.equal(sent[0].to, OWNER);
  assert.match(sent[0].body, /automatic: model stopped with refusal/);
  assert.equal(sent[1].to, TENANT);
  assert.ok(!sent.some((m) => m.body === 'partial'));
  assert.equal(audits.find((a) => a.action === 'send_message' && a.detail.to === TENANT)?.detail.tool, 'fallback');
});

test('an API error falls back to escalation', async () => {
  const { sent } = await run([new Error('boom')]);
  assert.deepEqual(sent.map((m) => m.to), [OWNER, TENANT]);
});

test('a text-only turn gets one reminder, then the tool call goes through', async () => {
  const { sent, calls } = await run([
    msg([{ type: 'text', text: 'Which unit are you in?' }], 'end_turn'),
    msg([toolUse('reply', { text: 'Which unit are you in?' })]),
  ]);
  assert.deepEqual(sent.map((m) => [m.to, m.body]), [[TENANT, 'Which unit are you in?']]);
  assert.match(calls[1].messages.at(-1)!.content as string, /Platform notice/);
});

test('two text-only turns fall back to escalation', async () => {
  const { sent } = await run([
    msg([{ type: 'text', text: 'a' }], 'end_turn'),
    msg([{ type: 'text', text: 'b' }], 'end_turn'),
  ]);
  assert.deepEqual(sent.map((m) => m.to), [OWNER, TENANT]);
});

test('invalid tool input is returned as an error, not executed', async () => {
  const { sent, calls } = await run([
    msg([toolUse('reply', { text: '   ' })]),
    msg([toolUse('reply', { text: 'Tuesday.' }, 'tu2')]),
  ]);
  assert.deepEqual(sent.map((m) => m.body), ['Tuesday.']);
  const result = (calls[1].messages.at(-1)!.content as Anthropic.Beta.BetaToolResultBlockParam[])[0];
  assert.equal(result.is_error, true);
});

test('the owner texting is never escalated to themselves', async () => {
  const { sent } = await run(
    [msg([toolUse('escalate_to_owner', { summary: 's', message_to_sender: 'Passed on.', urgent: false })]), msg([], 'end_turn')],
    { from: OWNER },
  );
  assert.deepEqual(sent.map((m) => m.to), [OWNER]);
  assert.equal(sent[0].body, 'Passed on.');
});

test('missing owner phone is audited instead of silently dropped', async () => {
  const { audits } = await run(
    [msg([toolUse('escalate_to_owner', { summary: 's', message_to_sender: 'Passed on.', urgent: false })]), msg([], 'end_turn')],
    { owners: false },
  );
  assert.ok(audits.some((a) => a.action === 'escalation_undelivered'));
});

test('history becomes alternating turns that start and end with the sender', () => {
  assert.deepEqual(
    toMessageParams([
      { direction: 'out', body: 'welcome' },
      { direction: 'in', body: 'hi' },
      { direction: 'in', body: 'are you there?' },
      { direction: 'out', body: 'yes' },
      { direction: 'in', body: 'garbage day?' },
    ]),
    [
      { role: 'user', content: 'hi\n\nare you there?' },
      { role: 'assistant', content: 'yes' },
      { role: 'user', content: 'garbage day?' },
    ],
  );
});

test('persona: default name, role-specific name, personality and AI disclosure rule', () => {
  const config = parseAgentConfig({ persona_name: 'Kira', persona_by_role: { owner: 'Le Chi Assistant' }, personality: 'Calm and practical.' });
  const agent = { clientName: 'Le Chi', timezone: 'America/Toronto', template: 'property_manager', config, knowledge: 'K' };
  const now = new Date('2026-12-04T15:00:00Z');
  const [stable, tenantCtx] = buildSystem(agent, { address: TENANT, name: 'Sam', roles: ['tenant'] }, now);
  const [, ownerCtx] = buildSystem(agent, { address: OWNER, name: 'Jan', roles: ['owner'] }, now);
  assert.match(stable.text, /You are Kira, the property management assistant for Le Chi/);
  assert.match(stable.text, /Never lie about it either: if someone sincerely asks whether you're a person, a bot or an AI, say honestly that you're an AI assistant for Le Chi/);
  assert.match(stable.text, /## Personality\nCalm and practical\./);
  assert.match(stable.text, /Say who you are only the first time you ever message someone/);
  assert.ok(stable.cache_control, 'stable block is cached');
  assert.match(tenantCtx.text, /your name is Kira/);
  assert.match(ownerCtx.text, /your name is Le Chi Assistant/);
  assert.match(tenantCtx.text, /10:00 a\.m\./); // 15:00Z is 10am in Toronto
});

test("intake: never gives advice, books only through approval, and sees only this person's file", () => {
  const agent = { clientName: 'TaxAtoZ', timezone: 'America/Toronto', template: 'intake', config: parseAgentConfig({ persona_name: 'Katie' }), knowledge: 'K' };
  const now = new Date('2026-12-04T15:00:00Z');
  const [stable, withFile] = buildSystem(agent, { address: TENANT, name: 'Dana', roles: ['customer'], notes: 'Outstanding: T5 from TD.' }, now);
  const [, noFile] = buildSystem(agent, { address: TENANT, name: 'Dana', roles: ['customer'] }, now);
  assert.match(stable.text, /You are Katie, the client assistant for TaxAtoZ/);
  assert.match(stable.text, /Advice of any kind: tax, accounting, legal or financial/);
  assert.match(stable.text, /Never confirm a time yourself/);
  assert.match(withFile.text, /<on_file>\nOutstanding: T5 from TD\.\n<\/on_file>/);
  assert.match(withFile.text, /never share it with anyone else/);
  assert.doesNotMatch(noFile.text, /on_file/);
  assert.deepEqual(allowedTools('intake'), ['reply', 'escalate_to_owner', 'request_approval', 'remember']);
});

test('agent tools can only narrow the template, and escalation is always kept', () => {
  assert.deepEqual(allowedTools('property_manager'), ['reply', 'escalate_to_owner', 'request_approval', 'remember']);
  assert.deepEqual(allowedTools('property_manager', ['reply', 'send_money']), ['reply', 'escalate_to_owner']);
  assert.deepEqual(allowedTools('invoicing'), ['reply', 'escalate_to_owner', 'remember'], 'invoicing cannot request approvals yet');
  assert.deepEqual(allowedTools('property_manager', []), ['escalate_to_owner']);
});

test('a bare "hi" after the intro gets no reply, and the team sees why', async () => {
  const s = makeStore();
  const intro = await s.store.recordInbound({ channel, from: TENANT, body: 'placeholder', providerMessageId: 'x' });
  await s.store.recordOutbound({ clientId: channel.clientId, conversationId: intro!.conversationId, body: "Hi Sam, it's Kira. No need to reply.", providerMessageId: 'o1' });
  const hi = await s.store.recordInbound({ channel, from: TENANT, body: 'Hi', providerMessageId: 'hi' });
  let offered: string[] = [];
  await handleInbound(
    { store: s.store, sendMessage: s.sendMessage, model: 'claude-sonnet-5-5',
      createMessage: async (p) => { offered = p.tools!.map((t) => t.name); return msg([toolUse('no_reply', { reason: 'acknowledged the intro' })]); } },
    { channel, conversationId: hi!.conversationId, from: TENANT, body: 'Hi', messageSid: 'hi' },
    log,
  );
  assert.ok(offered.includes('no_reply'));
  assert.equal(s.sent.length, 0);
  const a = s.audits.find((x) => x.action === 'no_reply')!;
  assert.deepEqual([a.detail.reason, a.conversationId], ['acknowledged the intro', hi!.conversationId]);
});

test('escalation quotes every unanswered text from a burst', async () => {
  const s = makeStore();
  await s.store.recordInbound({ channel, from: TENANT, body: 'hey', providerMessageId: 'a' });
  const inbound = await s.store.recordInbound({ channel, from: TENANT, body: 'the heat is off', providerMessageId: 'b' });
  await handleInbound(
    { store: s.store, sendMessage: s.sendMessage, model: 'claude-sonnet-5-5',
      createMessage: async () => msg([toolUse('escalate_to_owner', { summary: 'No heat.', message_to_sender: 'Passed on.', urgent: true })]) },
    { channel, conversationId: inbound!.conversationId, from: TENANT, body: 'the heat is off', messageSid: 'b' },
    log,
  );
  assert.match(s.sent[0].body, /They wrote: "hey \/ the heat is off"/);
});

test('when a draft is sent anyway, a text that arrived mid-reply sorts after it', async () => {
  const s = makeStore();
  const first = await s.store.recordInbound({ channel, from: TENANT, body: 'hey', providerMessageId: 'a' });
  const seen: Anthropic.Beta.BetaMessageParam[][] = [];
  const deps = (respond: () => Promise<void>, text: string) => ({
    store: s.store, sendMessage: s.sendMessage, model: 'claude-sonnet-5-5',
    createMessage: async (p: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming) => {
      seen.push(structuredClone(p.messages));
      await respond();
      return msg([toolUse('reply', { text })]);
    },
  });
  // Run 1: while the model is thinking, a second text arrives.
  await handleInbound(
    deps(async () => { await s.store.recordInbound({ channel, from: TENANT, body: "what's your name?", providerMessageId: 'b' }); }, 'Hi Sam!'),
    { channel, conversationId: first!.conversationId, from: TENANT, body: 'hey', messageSid: 'a', canSupersede: false }, log,
  );
  // Run 2 (the scheduler's follow-up) sees the reply first, then the new question.
  await handleInbound(
    deps(async () => {}, "I'm Kira."),
    { channel, conversationId: first!.conversationId, from: TENANT, body: "what's your name?", messageSid: 'b' }, log,
  );
  assert.deepEqual(seen[1], [
    { role: 'user', content: 'hey' },
    { role: 'assistant', content: 'Hi Sam!' },
    { role: 'user', content: "what's your name?" },
  ]);
});

test('a text that arrives before the reply is sent drops the draft', async () => {
  const s = makeStore();
  const first = await s.store.recordInbound({ channel, from: TENANT, body: 'Any chance we can bc ueckout later', providerMessageId: 'a' });
  const result = await handleInbound(
    { store: s.store, sendMessage: s.sendMessage, model: 'claude-sonnet-5-5',
      createMessage: async () => {
        await s.store.recordInbound({ channel, from: TENANT, body: 'Checkout later', providerMessageId: 'b' });
        return msg([toolUse('reply', { text: 'Which day?' })]);
      } },
    { channel, conversationId: first!.conversationId, from: TENANT, body: 'Any chance we can bc ueckout later', messageSid: 'a' },
    log,
  );
  assert.equal(result, 'superseded');
  assert.equal(s.sent.length, 0, 'nothing sent, no fallback');
  assert.ok(s.audits.some((a) => a.action === 'draft_superseded'));
});

test('with canSupersede off, or for urgent escalations, the reply goes out anyway', async () => {
  for (const [reply, canSupersede] of [
    [toolUse('reply', { text: 'Which day?' }), false],
    [toolUse('escalate_to_owner', { summary: 'Gas smell.', message_to_sender: 'Leave now and call 911.', urgent: true }), true],
  ] as const) {
    const s = makeStore();
    const first = await s.store.recordInbound({ channel, from: TENANT, body: 'hi', providerMessageId: 'a' });
    const result = await handleInbound(
      { store: s.store, sendMessage: s.sendMessage, model: 'claude-sonnet-5-5',
        createMessage: async () => {
          await s.store.recordInbound({ channel, from: TENANT, body: 'more', providerMessageId: 'b' });
          return msg([reply]);
        } },
      { channel, conversationId: first!.conversationId, from: TENANT, body: 'hi', messageSid: 'a', canSupersede },
      log,
    );
    assert.equal(result, 'done');
    assert.ok(s.sent.some((m) => m.to === TENANT));
  }
});

test('attachments on unanswered messages are sent to the model as documents and images; others are skipped', async () => {
  const { readableAttachments } = await import('../src/agent/handle-inbound.js');
  const blocks = readableAttachments([
    { filename: 'EBill.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1') },
    { filename: 'leak.JPG', contentType: 'image/jpeg', content: Buffer.from([0xff, 0xd8]) },
    { filename: 'bill.pdf', contentType: 'application/octet-stream', content: Buffer.from('%PDF-2') },
    { filename: 'notes.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content: Buffer.from('x') },
  ]);
  assert.deepEqual(blocks.map((b) => b.type), ['document', 'image', 'document']);
  assert.equal((blocks[0] as { title?: string }).title, 'EBill.pdf');

  const s = makeStore();
  const calls: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const createMessage: CreateMessage = async (p) => { calls.push(structuredClone(p)); return msg([toolUse('reply', { text: 'Got the bill, thanks.' })]); };
  const deps = { store: s.store, sendMessage: s.sendMessage, createMessage, model: 'test' };
  const a = (await s.store.recordInbound({ channel, from: OWNER, body: 'Here is the bill\n\n[Attached: EBill.pdf (1 KB)]', providerMessageId: 'a1' }))!;
  await s.store.saveAttachments(channel.clientId, a.messageId, [{ filename: 'EBill.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF-1') }]);
  await handleInbound(deps, { channel, conversationId: a.conversationId, from: OWNER, body: 'Here is the bill', messageSid: 'a1' }, log);
  const last = calls[0].messages.at(-1)!;
  assert.ok(Array.isArray(last.content));
  assert.equal((last.content as { type: string }[])[0].type, 'document');

  // Once answered, the next turn doesn't resend it.
  const b = (await s.store.recordInbound({ channel, from: OWNER, body: 'thanks', providerMessageId: 'a2' }))!;
  await handleInbound(deps, { channel, conversationId: b.conversationId, from: OWNER, body: 'thanks', messageSid: 'a2' }, log);
  assert.equal(typeof calls[1].messages.at(-1)!.content, 'string');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import type Anthropic from '@anthropic-ai/sdk';
import { handleInbound, type CreateMessage } from '../src/agent/handle-inbound.js';
import { expireApprovals, handleApprovalReply } from '../src/approvals/service.js';
import { flushOutbox } from '../src/delivery.js';
import { makeStore, msg, toolUse, channel, OWNER, TENANT } from './helpers.js';

const log = pino({ level: 'silent' });
const MIKE = '+14165550002';
// 10:00 in Toronto: outside quiet hours.
const DAY = new Date('2026-12-04T15:00:00Z');

const lateCheckout = toolUse('request_approval', {
  action_type: 'late_checkout',
  summary: 'Sam asks for late checkout Sun at 1pm instead of 11am.',
  message_if_approved: 'Good news, late checkout at 1pm on Sunday is approved.',
  message_if_rejected: "Sorry Sam, we can't do late checkout this time. Checkout is 11am.",
  message_to_sender_now: 'Let me check with the owner and get back to you shortly.',
});

/** A world with Kira, and a helper to send texts from anyone. */
function world(opts: { now?: Date; responses?: Anthropic.Beta.BetaMessage[]; approvers?: 'jan' | 'jan+mike' | 'mike' } = {}) {
  const s = makeStore();
  let now = opts.now ?? DAY;
  s.store.now = () => now;
  if (opts.approvers === 'jan+mike' || opts.approvers === 'mike') {
    s.store.people.push({ id: 'p-mike', clientId: channel.clientId, name: 'Mike', phone: MIKE, roles: ['approver'] });
  }
  if (opts.approvers === 'mike') s.store.people.find((p) => p.id === 'p-owner')!.roles = ['owner'];
  const responses = [...(opts.responses ?? [])];
  const calls: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  const createMessage: CreateMessage = async (p) => {
    calls.push(structuredClone(p));
    const r = responses.shift();
    if (!r) throw new Error('no more fake responses');
    return r;
  };
  const deps = { store: s.store, sendMessage: s.sendMessage, createMessage, model: 'claude-sonnet-5-5', now: () => now };
  let n = 0;
  /** Delivers a text like the webhook would: approval replies first, otherwise the agent. */
  const text = async (from: string, body: string) => {
    const sid = `SMin${++n}`;
    const inbound = await s.store.recordInbound({ channel, from, body, providerMessageId: sid });
    const job = { channel, conversationId: inbound!.conversationId, from, body, messageSid: sid };
    if (await handleApprovalReply(deps, job, log)) return 'approval';
    await handleInbound(deps, job, log);
    return 'agent';
  };
  const setNow = (d: Date) => { now = d; };
  return { ...s, deps, calls, text, setNow, responses };
}

const to = (sent: { to: string; body: string }[], who: string) => sent.filter((m) => m.to === who).map((m) => m.body);

test('late checkout: request, YES, guest told, approver confirmed', async () => {
  const w = world({ responses: [msg([lateCheckout])] });
  await w.text(TENANT, 'Hi, any chance we could check out at 1pm instead of 11 on Sunday?');

  const approval = w.store.approvals[0];
  assert.equal(approval.status, 'pending');
  assert.match(approval.code, /^[A-Z][2-9]$/);
  assert.deepEqual(to(w.sent, TENANT), ['Let me check with the owner and get back to you shortly.']);
  // Only one request waiting: no code in the text.
  assert.deepEqual(to(w.sent, OWNER), [
    'Approval needed: Sam asks for late checkout Sun at 1pm instead of 11am.\n\n' +
    'If you approve, I\'ll send Sam: "Good news, late checkout at 1pm on Sunday is approved."\n\n' +
    'Reply YES or NO, or EDIT with your changes.',
  ]);

  assert.equal(await w.text(OWNER, `yes ${approval.code.toLowerCase()}`), 'approval');
  assert.equal(w.store.approvals[0].status, 'approved');
  assert.equal(to(w.sent, TENANT).at(-1), 'Good news, late checkout at 1pm on Sunday is approved.');
  assert.equal(to(w.sent, OWNER).at(-1), "Approved. I've let Sam know.");
  // The outcome is in Sam's conversation, so Kira knows about it later.
  assert.equal(w.store.history(w.convOf(TENANT)).at(-1)!.body, 'Good news, late checkout at 1pm on Sunday is approved.');
  assert.ok(w.audits.some((a) => a.action === 'approval_decided' && a.detail.status === 'approved'));
  assert.equal(w.calls.length, 1, 'YES needs no model call');
});

test('NO sends the decline message', async () => {
  const w = world({ responses: [msg([lateCheckout])] });
  await w.text(TENANT, 'late checkout sunday 1pm?');
  await w.text(OWNER, `NO ${w.store.approvals[0].code}`);
  assert.equal(w.store.approvals[0].status, 'rejected');
  assert.equal(to(w.sent, TENANT).at(-1), "Sorry Sam, we can't do late checkout this time. Checkout is 11am.");
});

test('bare YES works when exactly one approval is pending', async () => {
  const w = world({ responses: [msg([lateCheckout])] });
  await w.text(TENANT, 'late checkout?');
  assert.equal(await w.text(OWNER, 'Yes'), 'approval');
  assert.equal(w.store.approvals[0].status, 'approved');
});

test('EDIT revises the messages, issues a new code and sends nothing to the guest', async () => {
  const revised = msg([toolUse('revised_approval', {
    summary: 'Sam: late checkout Sun, offering 12pm instead of the 1pm asked.',
    message_if_approved: 'Good news, we can do late checkout at 12pm on Sunday.',
    message_if_rejected: "Sorry Sam, we can't do late checkout this time. Checkout is 11am.",
  })]);
  const w = world({ responses: [msg([lateCheckout]), revised] });
  await w.text(TENANT, 'late checkout at 1 on sunday?');
  const first = w.store.approvals[0];
  const guestTextsBefore = to(w.sent, TENANT).length;

  assert.equal(await w.text(OWNER, `EDIT ${first.code} 12pm is fine, not 1`), 'approval');
  const second = w.store.approvals[1];
  assert.equal(first.status, 'edited');
  assert.equal(second.status, 'pending');
  assert.notEqual(second.code, first.code);
  assert.equal(to(w.sent, TENANT).length, guestTextsBefore, 'nothing reaches the guest on EDIT');
  assert.match(to(w.sent, OWNER).at(-1)!, /^Revised: Sam: late checkout Sun, offering 12pm[\s\S]*Reply YES or NO, or EDIT with your changes\.$/);
  assert.match(w.calls[1].messages[0].content as string, /Approver's change: 12pm is fine, not 1/);

  // Old code is closed, new one works.
  await w.text(OWNER, `YES ${first.code}`);
  assert.match(to(w.sent, OWNER).at(-1)!, /was replaced by a revised version/);
  await w.text(OWNER, `YES ${second.code}`);
  assert.equal(to(w.sent, TENANT).at(-1), 'Good news, we can do late checkout at 12pm on Sunday.');
});

test('a failed revision leaves the approval pending', async () => {
  const w = world({ responses: [msg([lateCheckout]), msg([{ type: 'text', text: 'hmm' }], 'end_turn')] });
  await w.text(TENANT, 'late checkout?');
  await w.text(OWNER, `EDIT ${w.store.approvals[0].code} make it 12`);
  assert.equal(w.store.approvals[0].status, 'pending');
  assert.match(to(w.sent, OWNER).at(-1)!, /couldn't make that change/);
});

test('approvals go to approvers, not owners: Mike approves, Jan is not asked', async () => {
  const w = world({ responses: [msg([lateCheckout])], approvers: 'mike' });
  await w.text(TENANT, 'late checkout?');
  const code = w.store.approvals[0].code;
  assert.equal(to(w.sent, MIKE).length, 1);
  assert.equal(to(w.sent, OWNER).length, 0);
  // Jan (owner, not approver) saying YES is just a message to Kira, not a decision.
  w.responses.push(msg([toolUse('reply', { text: 'Mike handles approvals.' })]));
  assert.equal(await w.text(OWNER, `YES ${code}`), 'agent');
  assert.equal(w.store.approvals[0].status, 'pending');
  await w.text(MIKE, `YES ${code}`);
  assert.equal(w.store.approvals[0].status, 'approved');
});

test('with two approvers the first answer wins and the other is told', async () => {
  const w = world({ responses: [msg([lateCheckout])], approvers: 'jan+mike' });
  await w.text(TENANT, 'late checkout?');
  const code = w.store.approvals[0].code;
  assert.equal(to(w.sent, MIKE).length, 1);
  assert.equal(to(w.sent, OWNER).length, 1);
  await w.text(MIKE, `YES ${code}`);
  assert.equal(to(w.sent, OWNER).at(-1), 'Mike approved this: Sam asks for late checkout Sun at 1pm instead of 11am.');
  await w.text(OWNER, `NO ${code}`);
  assert.equal(w.store.approvals[0].status, 'approved');
  assert.equal(to(w.sent, OWNER).at(-1), `That request (${code}) was already approved by Mike, so nothing more was sent.`);
  assert.equal(to(w.sent, TENANT).filter((b) => b.includes('late checkout')).length, 1, 'guest got one outcome');
});

test('non-approvers saying YES are ignored by the approval handler', async () => {
  const w = world({ responses: [msg([lateCheckout]), msg([toolUse('reply', { text: 'Still with the owner.' })])] });
  await w.text(TENANT, 'late checkout?');
  assert.equal(await w.text(TENANT, `YES ${w.store.approvals[0].code}`), 'agent');
  assert.equal(w.store.approvals[0].status, 'pending');
});

test('several pending and a bare YES: asks which one', async () => {
  const w = world({ responses: [msg([lateCheckout]), msg([toolUse('request_approval', {
    action_type: 'pet', summary: 'Sam asks to bring a small dog.', message_if_approved: 'Your dog is welcome.',
    message_if_rejected: 'Sorry, no pets.', message_to_sender_now: 'Checking with the owner.' })])] });
  await w.text(TENANT, 'late checkout?');
  await w.text(TENANT, 'also can I bring my dog?');
  assert.equal(w.store.approvals.length, 2);
  await w.text(OWNER, 'yes');
  const ask = to(w.sent, OWNER).at(-1)!;
  assert.match(ask, /^You have 2 requests waiting\. Reply YES or NO with the ref/);
  // The second request arrived while the first was waiting, so it carried a ref.
  assert.match(to(w.sent, OWNER).find((b) => b.includes('small dog'))!, /^Approval needed \(ref [A-Z]\d\)/);
  assert.ok(w.store.approvals.every((a) => a.status === 'pending'));
});

test('Kira knows about a pending approval and does not request it twice', async () => {
  const w = world({ responses: [msg([lateCheckout]), msg([lateCheckout]), msg([toolUse('reply', { text: 'Still with the owner.' })])] });
  await w.text(TENANT, 'late checkout?');
  await w.text(TENANT, 'any update?');
  assert.equal(w.store.approvals.length, 1, 'no duplicate approval');
  const ctx = (w.calls[1].system as { text: string }[])[1].text;
  assert.match(ctx, /Decision pending behind the scenes \(asked \d+ min ago\): Sam asks for late checkout/);
  assert.equal(to(w.sent, TENANT).at(-1), 'Still with the owner.');
});

test('expiry after 48h: guest and approver are told, a late YES does nothing', async () => {
  const w = world({ responses: [msg([lateCheckout])] });
  await w.text(TENANT, 'late checkout?');
  const code = w.store.approvals[0].code;
  w.setNow(new Date(DAY.getTime() + 49 * 3_600_000)); // 11:00 two days later
  assert.equal(await expireApprovals(w.deps, log), 1);
  assert.equal(w.store.approvals[0].status, 'expired');
  assert.match(to(w.sent, TENANT).at(-1)!, /^Sorry Sam, I couldn't confirm your request in time/);
  assert.match(to(w.sent, OWNER).at(-1)!, /^No answer after 48 hours, so this request expired: Sam asks for late checkout/);
  await w.text(OWNER, `YES ${code}`);
  assert.match(to(w.sent, OWNER).at(-1)!, /expired, so nothing was sent/);
});

test('a decision during quiet hours waits for 8am unless the guest is still texting', async () => {
  const w = world({ responses: [msg([lateCheckout])] });
  await w.text(TENANT, 'late checkout?');
  w.setNow(new Date('2026-12-05T03:30:00Z')); // 22:30 Toronto, guest last texted hours ago
  await w.text(OWNER, `YES ${w.store.approvals[0].code}`);
  assert.equal(to(w.sent, TENANT).at(-1), 'Let me check with the owner and get back to you shortly.', 'not sent yet');
  assert.match(to(w.sent, OWNER).at(-1)!, /quiet hours, so Sam will get the message Sat 8:00/);
  assert.equal(w.store.outbox.length, 1);

  w.setNow(new Date('2026-12-05T12:59:00Z')); // 7:59
  assert.equal(await flushOutbox(w.deps, log), 0);
  w.setNow(new Date('2026-12-05T13:00:00Z')); // 8:00
  assert.equal(await flushOutbox(w.deps, log), 1);
  assert.equal(to(w.sent, TENANT).at(-1), 'Good news, late checkout at 1pm on Sunday is approved.');
});

test('a guest who is still texting at night gets the decision right away', async () => {
  const w = world({ now: new Date('2026-12-05T03:00:00Z'), responses: [msg([lateCheckout])] }); // 22:00
  await w.text(TENANT, 'late checkout tomorrow?');
  w.setNow(new Date('2026-12-05T03:10:00Z'));
  await w.text(OWNER, `YES ${w.store.approvals[0].code}`);
  assert.equal(to(w.sent, TENANT).at(-1), 'Good news, late checkout at 1pm on Sunday is approved.');
});

test('no approver on file: the request becomes an escalation', async () => {
  const w = world({ responses: [msg([lateCheckout])] });
  w.store.people.find((p) => p.id === 'p-owner')!.roles = ['owner'];
  await w.text(TENANT, 'late checkout?');
  assert.equal(w.store.approvals.length, 0);
  assert.match(to(w.sent, OWNER)[0], /needs a decision, no approver set up/);
  assert.deepEqual(to(w.sent, TENANT), ['Let me check with the owner and get back to you shortly.']);
});

test('display names drop internal labels', async () => {
  const { displayName } = await import('../src/approvals/service.js');
  assert.equal(displayName('Jan (demo owner)', '+1'), 'Jan');
  assert.equal(displayName(null, '+14165550000'), '+14165550000');
});

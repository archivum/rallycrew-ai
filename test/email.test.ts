import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import type { ChannelRecord } from '../src/store/types.js';
import { makeApp, makeStore, msg, toolUse, channel, EMAIL_SECRET, OWNER } from './helpers.js';
import { handleInbound, type CreateMessage } from '../src/agent/handle-inbound.js';
import { createCloudflareEmailSender } from '../src/channels/cloudflare-email.js';
import { htmlToText, replySubject, stripQuotedReply } from '../src/email-text.js';
import { deliver } from '../src/delivery.js';

const log = pino({ level: 'silent' });
const KIRA_EMAIL = 'kira@agents.rallycrew.ai';
const GUEST_EMAIL = 'guest@example.com';
const emailChannel: ChannelRecord = { ...channel, id: 'ch-email', type: 'email', address: KIRA_EMAIL, provider: 'cloudflare' };

async function emailApp() {
  const a = await makeApp();
  a.store.channels.push(emailChannel);
  const post = (payload: unknown, secret = EMAIL_SECRET) => a.app.inject({
    method: 'POST', url: '/webhooks/email', headers: { authorization: `Bearer ${secret}` }, payload: payload as object,
  });
  return { ...a, post };
}

const base = {
  to: KIRA_EMAIL, from: 'Guest@Example.com', from_name: 'Pat Guest', subject: 'Parking question',
  message_id: '<abc@example.com>', text: 'Is there parking at the Garden Suite?\n\nOn Mon, Dec 1, Kira wrote:\n> earlier stuff',
};

test('email webhook: wrong or missing secret is rejected and nothing is stored', async () => {
  const { post, app, jobs, store } = await emailApp();
  assert.equal((await post(base, 'nope')).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/webhooks/email', payload: base })).statusCode, 401);
  assert.equal(jobs.length, 0);
  assert.equal(store.messages.length, 0);
});

test('email webhook: stores the reply without quoted history and hands it to the agent', async () => {
  const { post, jobs, settle, store } = await emailApp();
  const res = await post(base);
  assert.equal(res.statusCode, 200);
  await settle();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].from, GUEST_EMAIL);
  assert.equal(jobs[0].channel.type, 'email');
  assert.equal(jobs[0].body, 'Subject: Parking question\n\nIs there parking at the Garden Suite?');
  const stored = store.messages[0];
  assert.equal(stored.metadata.message_id, '<abc@example.com>');
  assert.equal(stored.metadata.subject, 'Parking question');
});

test('email webhook: unknown address is 404 so the Worker bounces it', async () => {
  const { post, jobs } = await emailApp();
  assert.equal((await post({ ...base, to: 'nobody@agents.rallycrew.ai' })).statusCode, 404);
  assert.equal(jobs.length, 0);
});

test('email webhook: retries with the same Message-ID run once', async () => {
  const { post, jobs, settle } = await emailApp();
  await post(base);
  const again = await post(base);
  await settle();
  assert.equal(again.json().duplicate, true);
  assert.equal(jobs.length, 1);
});

test('email webhook: auto-replies and our own addresses are ignored (no mail loops)', async () => {
  const { post, jobs, audits } = await emailApp();
  await post({ ...base, auto_submitted: true });
  await post({ ...base, message_id: '<2@x>', from: 'other.agent@agents.rallycrew.ai' });
  await post({ ...base, message_id: '<3@x>', from: 'MAILER-DAEMON@example.com' });
  assert.equal(jobs.length, 0);
  assert.equal(audits.filter((a) => a.action === 'email_ignored').length, 3);
  // The text is kept (verification codes from sign-ups), but nothing reaches the agent.
  await post({ ...base, message_id: '<4@x>', from: 'noreply@google.com', subject: 'Verify your email', text: 'Your code is 482913' });
  assert.equal(jobs.length, 0);
  assert.match(String(audits.at(-1)!.detail.text), /482913/);
});

test('email webhook: attachments are saved and named for the agent', async () => {
  const { post, jobs, settle, store } = await emailApp();
  const pdf = Buffer.from('%PDF-1.4 fake bill');
  await post({ ...base, subject: 'Re: bill', text: 'See attached.', attachments: [{ filename: 'enbridge.pdf', content_type: 'application/pdf', content: pdf.toString('base64') }] });
  await settle();
  assert.equal(store.attachments.length, 1);
  assert.equal(store.attachments[0].filename, 'enbridge.pdf');
  assert.deepEqual(store.attachments[0].content, pdf);
  assert.equal(jobs[0].body, 'See attached.\n\n[Attached: enbridge.pdf (1 KB)]');
});

test('email webhook: html-only mail becomes text', async () => {
  const { post, jobs, settle } = await emailApp();
  await post({ ...base, text: null, html: '<p>Hello&nbsp;there</p><p>Two<br>lines</p><style>p{}</style>' });
  await settle();
  assert.match(jobs[0].body, /Hello there\nTwo\nlines$/);
});

test('email text helpers: quoted replies, Outlook blocks, subjects', () => {
  assert.equal(stripQuotedReply('Thanks!\n\nOn Tue, Dec 2, 2026 at 9:00 AM Kira <k@x>\nwrote:\n> hi'), 'Thanks!');
  assert.equal(stripQuotedReply('Ok\n-----Original Message-----\nFrom: x'), 'Ok');
  assert.equal(stripQuotedReply('Sure\nFrom: Kira\nSent: Monday\nhi'), 'Sure');
  assert.equal(replySubject('Parking'), 'Re: Parking');
  assert.equal(replySubject('RE: Parking'), 'RE: Parking');
  assert.equal(replySubject(''), 'Re: your message');
  assert.equal(htmlToText('<ul><li>a</li><li>b</li></ul>'), '- a\n- b');
});

test('Cloudflare adapter: sends the documented REST body with threading headers', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ success: true, result: { message_id: 'cf-123' } }), { status: 200 });
  }) as unknown as typeof fetch;
  const send = createCloudflareEmailSender('acct1', 'tok', fakeFetch);
  const r = await send({ channel: 'email', from: KIRA_EMAIL, to: GUEST_EMAIL, body: 'Hi', email: { subject: 'Re: x', inReplyTo: '<a@b>', references: ['<z@b>', '<a@b>'] } });
  assert.equal(r.providerMessageId, 'cf-123');
  assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acct1/email/sending/send');
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(calls[0].init.body as string), {
    from: KIRA_EMAIL, to: GUEST_EMAIL, subject: 'Re: x', text: 'Hi', headers: { 'In-Reply-To': '<a@b>', References: '<z@b> <a@b>' },
  });
});

test('Cloudflare adapter: API errors surface with their code', async () => {
  const fakeFetch = (async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10204, message: 'sender not configured' }] }), { status: 400 })) as unknown as typeof fetch;
  const send = createCloudflareEmailSender('a', 't', fakeFetch);
  await assert.rejects(send({ channel: 'email', from: KIRA_EMAIL, to: GUEST_EMAIL, body: 'x' }), /10204 sender not configured/);
});

function emailWorld(responses: ReturnType<typeof msg>[]) {
  const s = makeStore();
  s.store.channels.push(emailChannel);
  const calls: unknown[] = [];
  const createMessage: CreateMessage = async (p) => { calls.push(structuredClone(p)); const r = responses.shift(); if (!r) throw new Error('no more'); return r; };
  const deps = { store: s.store, sendMessage: s.sendMessage, createMessage, model: 'claude-sonnet-5-5' };
  return { ...s, deps, calls };
}

async function inboundEmail(w: ReturnType<typeof emailWorld>, body: string, messageId = '<m1@example.com>') {
  const r = await w.store.recordInbound({ channel: emailChannel, from: GUEST_EMAIL, body, providerMessageId: messageId, metadata: { subject: 'Parking', message_id: messageId, references: [] } });
  return handleInbound(w.deps, { channel: emailChannel, conversationId: r!.conversationId, from: GUEST_EMAIL, body, messageSid: messageId }, log);
}

test('agent email reply threads under the guest email, and the prompt says it is email', async () => {
  const w = emailWorld([msg([toolUse('reply', { text: 'Hi,\n\nYes, one spot.\n\nKira\nLe Chi' })])]);
  await inboundEmail(w, 'Is there parking?');
  assert.equal(w.sent.length, 1);
  const out = w.sent[0];
  assert.equal(out.channel, 'email');
  assert.equal(out.from, KIRA_EMAIL);
  assert.equal(out.to, GUEST_EMAIL);
  assert.deepEqual(out.email, { subject: 'Re: Parking', inReplyTo: '<m1@example.com>', references: ['<m1@example.com>'] });
  const system = (w.calls[0] as { system: { text: string }[] }).system.map((b) => b.text).join('\n');
  assert.match(system, /This conversation is by email/);
  assert.doesNotMatch(system, /by SMS text message/);
});

test('an emailed escalation alerts the owner by text from the agent SMS number', async () => {
  const w = emailWorld([msg([toolUse('escalate_to_owner', { summary: 'Guest reports a water leak', message_to_sender: 'Thanks, someone will follow up shortly.', urgent: false })])]);
  await inboundEmail(w, 'There is water coming through the ceiling');
  const toOwner = w.sent.find((m) => m.to === OWNER)!;
  assert.equal(toOwner.channel, 'sms');
  assert.equal(toOwner.from, channel.address);
  assert.match(toOwner.body, /escalated a message by email from guest@example\.com/);
  const toGuest = w.sent.find((m) => m.to === GUEST_EMAIL)!;
  assert.equal(toGuest.channel, 'email');
});

test('quiet hours hold texts but not email', async () => {
  const s = makeStore();
  s.store.channels.push(emailChannel);
  const night = new Date('2026-12-04T04:00:00Z'); // 11pm Toronto
  const deps = { store: s.store, sendMessage: s.sendMessage, now: () => night };
  const emailConv = await s.store.ensureConversation(emailChannel, GUEST_EMAIL);
  const smsConv = await s.store.ensureConversation(channel, '+14165557777');
  const e = await deliver(deps, { channel: emailChannel, conversationId: emailConv, to: GUEST_EMAIL, body: 'hi', reason: 't', timezone: 'America/Toronto', quietHoursGraceMinutes: 0 });
  const t = await deliver(deps, { channel, conversationId: smsConv, to: '+14165557777', body: 'hi', reason: 't', timezone: 'America/Toronto', quietHoursGraceMinutes: 0 });
  assert.equal(e.sent, true);
  assert.equal(t.sent, false);
});

test('Worker payload: envelope addresses, references, automatic mail, attachment budget', async () => {
  const { buildPayload, MAX_ATTACHMENT_TOTAL } = await import('../workers/email/src/payload.js');
  const big = new Uint8Array(MAX_ATTACHMENT_TOTAL); // fills the whole budget
  const p = buildPayload({ from: 'Pat@Example.com', to: 'KIRA@agents.rallycrew.ai' }, {
    from: { address: 'pat@example.com', name: 'Pat' }, subject: 'Re: bill', messageId: '<n@x>', inReplyTo: '<m@x>',
    references: '<a@x>  <m@x>', text: 'hi', headers: [{ key: 'Auto-Submitted', value: 'auto-replied' }],
    attachments: [{ filename: 'a.pdf', mimeType: 'application/pdf', content: new Uint8Array([1, 2, 3]) }, { filename: 'huge.bin', content: big }],
  });
  assert.equal(p.to, 'kira@agents.rallycrew.ai');
  assert.equal(p.from, 'pat@example.com');
  assert.deepEqual(p.references, ['<a@x>', '<m@x>']);
  assert.equal(p.auto_submitted, true);
  assert.deepEqual(p.attachments, [{ filename: 'a.pdf', content_type: 'application/pdf', content: 'AQID' }]);
  assert.deepEqual(p.skipped_attachments, ['huge.bin']);
  assert.equal(buildPayload({ from: 'a@b', to: 'c@d' }, { headers: [{ key: 'Auto-Submitted', value: 'no' }] }).auto_submitted, false);
});

test('one history per person: a text after an email sees the email thread, tagged', async () => {
  const w = emailWorld([
    msg([toolUse('reply', { text: 'Hi Sam,\n\nGarbage day is Tuesday.\n\nKira\nLe Chi' })]),
    msg([toolUse('reply', { text: 'Yes, Tuesday, bins out the night before.' })]),
  ]);
  w.store.people.find((p) => p.id === 'p-tenant')!.email = 'sam@example.com';
  const e = (await w.store.recordInbound({ channel: emailChannel, from: 'sam@example.com', body: 'When is garbage day?', providerMessageId: '<g1@x>', metadata: { subject: 'Garbage', message_id: '<g1@x>' } }))!;
  await handleInbound(w.deps, { channel: emailChannel, conversationId: e.conversationId, from: 'sam@example.com', body: 'When is garbage day?', messageSid: '<g1@x>' }, log);
  const t = (await w.store.recordInbound({ channel, from: '+14165559999', body: 'so tuesday right?', providerMessageId: 'SMg2' }))!;
  await handleInbound(w.deps, { channel, conversationId: t.conversationId, from: '+14165559999', body: 'so tuesday right?', messageSid: 'SMg2' }, log);
  const second = w.calls[1] as { messages: { role: string; content: string }[] };
  assert.deepEqual(second.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(second.messages[0].content, '[by email] When is garbage day?');
  assert.match(second.messages[1].content, /^\[by email\] Hi Sam/);
  assert.equal(second.messages[2].content, 'so tuesday right?');
  assert.equal(w.sent.at(-1)!.channel, 'sms', 'the answer goes out on the channel they used');
});

test('unknown senders never see anyone else\'s history', async () => {
  const w = emailWorld([msg([toolUse('reply', { text: 'Hi!' })]), msg([toolUse('reply', { text: 'Hello' })])]);
  await inboundEmail(w, 'private stuff from a guest');
  const r = (await w.store.recordInbound({ channel, from: '+14165550123', body: 'hi', providerMessageId: 'SMx' }))!;
  await handleInbound(w.deps, { channel, conversationId: r.conversationId, from: '+14165550123', body: 'hi', messageSid: 'SMx' }, log);
  const second = w.calls[1] as { messages: { content: string }[] };
  assert.deepEqual(second.messages.map((m) => m.content), ['hi']);
});

test('the owner emailing from a second address is still the owner', async () => {
  const w = emailWorld([msg([toolUse('reply', { text: 'Hi Jan' })])]);
  const jan = w.store.people.find((p) => p.id === 'p-owner')!;
  jan.email = 'jan@personal.example';
  jan.otherEmails = ['jan@work.example'];
  const r = (await w.store.recordInbound({ channel: emailChannel, from: 'jan@work.example', body: 'how are bookings?', providerMessageId: '<o1@x>', metadata: { message_id: '<o1@x>' } }))!;
  await handleInbound(w.deps, { channel: emailChannel, conversationId: r.conversationId, from: 'jan@work.example', body: 'how are bookings?', messageSid: '<o1@x>' }, log);
  const system = (w.calls[0] as { system: { text: string }[] }).system.map((b) => b.text).join('\n');
  assert.match(system, /This is the owner of Le Chi/);
});

test('forwarded mail keeps the forwarded part (Gmail marker, Apple marker, Outlook FW:)', () => {
  const gmail = 'Can you handle this one?\n\n---------- Forwarded message ---------\nFrom: Enbridge Gas <noreply@enbridge.com>\nDate: Thu, Nov 26, 2026 at 9:12 AM\nSubject: Your Payment is Due\nTo: <mike@example.com>\n\nAmount due: $84.12\nDue date: Dec 15, 2026\n\n> not a quote, part of the bill';
  const out = stripQuotedReply(gmail, 'Fwd: Enbridge - Your Payment is Due');
  assert.match(out, /^Can you handle this one\?/);
  assert.match(out, /From: Enbridge Gas/);
  assert.match(out, /Amount due: \$84\.12\nDue date: Dec 15, 2026/);
  assert.match(out, /> not a quote/);

  assert.match(stripQuotedReply('Begin forwarded message:\n\nFrom: Alectra\nDate: today\n\nYour bill is $61.40', 'Fwd: bill'), /\$61\.40/);
  assert.match(stripQuotedReply('From: Reliance\nSent: Monday\nSubject: eBill\n\nTotal $40.00', 'FW: eBill'), /Total \$40\.00/);
  // Plain replies are still trimmed.
  assert.equal(stripQuotedReply('Sounds good\n\nOn Thu, Kira wrote:\n> old', 'Re: hi'), 'Sounds good');
  assert.equal(stripQuotedReply('Sounds good\n\nFrom: Kira\nSent: Monday\nold stuff', 'RE: hi'), 'Sounds good');
});

test('email webhook: CC or BCC means read along: stored with a note, audited, no reply', async () => {
  const { post, jobs, store, settle, audits } = await emailApp();
  const res = await post({ ...base, message_id: '<cc@x>', from: 'mike@example.com', subject: 'Furnace visit', text: 'Hi Anna, the technician comes Tuesday.', header_to: ['anna@example.com'], header_cc: [KIRA_EMAIL] });
  await settle();
  assert.equal(res.json().observed, true);
  assert.equal(jobs.length, 0, 'the agent never runs');
  const stored = store.history(store.conversationWith('mike@example.com')!).at(-1)!;
  assert.match(stored.body, /^\[CC'd for your information: this email was written to anna@example\.com, not to you\. Don't reply to it; use it as context\.\]/);
  assert.match(stored.body, /technician comes Tuesday/);
  assert.ok(audits.some((a) => a.action === 'email_observed'));

  // BCC (in neither header) is the same; in To, she answers; no headers (older Worker) means To.
  await post({ ...base, message_id: '<bcc@x>', header_to: ['anna@example.com'], header_cc: [] });
  await post({ ...base, message_id: '<to@x>', header_to: ['anna@example.com', KIRA_EMAIL] });
  await post({ ...base, message_id: '<old@x>' });
  await settle();
  assert.equal(jobs.length, 2);
});

test('worker payload: To and Cc headers, groups flattened, lowercased', async () => {
  const { buildPayload } = await import('../workers/email/src/payload.js');
  const p = buildPayload({ from: 'mike@example.com', to: 'kira@agents.rallycrew.ai' }, {
    to: [{ address: 'Anna@Example.com' }, { name: 'Team', group: [{ address: 'b@x.com' }] }],
    cc: [{ address: 'KIRA@agents.rallycrew.ai' }],
  });
  assert.deepEqual(p.header_to, ['anna@example.com', 'b@x.com']);
  assert.deepEqual(p.header_cc, ['kira@agents.rallycrew.ai']);
});

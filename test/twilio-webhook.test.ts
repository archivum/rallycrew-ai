import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, sign, channel, PARENT_SID, TENANT } from './helpers.js';

const PATH = '/webhooks/twilio/sms';
const params = (over: Record<string, string> = {}) => ({
  AccountSid: PARENT_SID, MessageSid: 'SMin1', From: TENANT, To: channel.address, Body: 'hello', ...over,
});

async function post(app: Awaited<ReturnType<typeof makeApp>>['app'], p: Record<string, string>, signature?: string) {
  return app.inject({
    method: 'POST', url: PATH,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature ?? sign(PATH, p) },
    payload: new URLSearchParams(p).toString(),
  });
}

test('health returns ok', async () => {
  const { app } = await makeApp();
  const res = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { ok: true });
});

test('valid inbound sms is stored and handed to the agent', async () => {
  const { app, jobs, settle, conversations } = await makeApp();
  const res = await post(app, params());
  await settle();
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] as string, /text\/xml/);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].from, TENANT);
  assert.equal(jobs[0].body, 'hello');
  assert.deepEqual(conversations.get(jobs[0].conversationId), [{ direction: 'in', body: 'hello' }]);
});

test('bad signature is rejected with 403 and nothing runs', async () => {
  const { app, jobs } = await makeApp();
  const res = await post(app, params(), 'not-a-signature');
  assert.equal(res.statusCode, 403);
  assert.equal(jobs.length, 0);
});

test('signature over different params is rejected', async () => {
  const { app, jobs } = await makeApp();
  const res = await post(app, params({ Body: 'tampered' }), sign(PATH, params()));
  assert.equal(res.statusCode, 403);
  assert.equal(jobs.length, 0);
});

test('unknown account sid is rejected', async () => {
  const { app } = await makeApp();
  const res = await post(app, params({ AccountSid: 'AC' + '1'.repeat(32) }));
  assert.equal(res.statusCode, 403);
});

test('sms to an unknown number gets empty TwiML and no agent run', async () => {
  const { app, jobs } = await makeApp();
  const res = await post(app, params({ To: '+14165550199' }));
  assert.equal(res.statusCode, 200);
  assert.equal(jobs.length, 0);
});

test('a retried webhook (same MessageSid) runs the agent once', async () => {
  const { app, jobs, settle } = await makeApp();
  await post(app, params());
  await post(app, params());
  await settle();
  assert.equal(jobs.length, 1);
});

test('mms: shared contact cards become text, photos are kept, unreadable media becomes a note', async () => {
  const VCF = 'BEGIN:VCARD\r\nVERSION:3.0\r\nN:Plumber;Dave;;;\r\nFN:Dave Plumber\r\nORG:Dave\'s Plumbing;\r\nTEL;type=CELL:+1 (905) 555-0199\r\nitem1.EMAIL;type=INTERNET:dave@\r\n example.com\r\nEND:VCARD\r\nBEGIN:VCARD\r\nN:Tran;Anna;;;\r\nTEL:4165550101\r\nEND:VCARD\r\n';
  const auths: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    auths.push(String((init?.headers as Record<string, string>).authorization));
    if (url.endsWith('/card')) return new Response(VCF);
    if (url.endsWith('/photo')) return new Response(new Uint8Array([0xff, 0xd8, 9]));
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  const { app, jobs, settle, store } = await makeApp({ fetchImpl });
  const p = params({
    Body: 'Here you go', NumMedia: '3',
    MediaUrl0: 'https://api.twilio.com/media/card', MediaContentType0: 'text/x-vcard',
    MediaUrl1: 'https://api.twilio.com/media/photo', MediaContentType1: 'image/jpeg',
    MediaUrl2: 'https://api.twilio.com/media/gone', MediaContentType2: 'text/vcard',
  });
  await post(app, p);
  await settle();
  assert.equal(jobs.length, 1);
  const body = store.history(jobs[0].conversationId).at(-1)!.body;
  assert.equal(body, [
    'Here you go',
    "[Shared contact: Dave Plumber, Dave's Plumbing, +1 (905) 555-0199, dave@example.com]",
    '[Shared contact: Anna Tran, 4165550101]',
    '[Attached: photo-2.jpg]',
    "[Sent a contact card that couldn't be opened]",
  ].join('\n'));
  assert.deepEqual(store.attachments.map((a) => [a.filename, a.contentType]), [['photo-2.jpg', 'image/jpeg']]);
  assert.ok(auths.every((a) => a.startsWith('Basic ')), 'media fetched with account credentials');
});

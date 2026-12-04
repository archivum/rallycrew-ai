import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, sign, channel, PARENT_SID } from './helpers.js';

const PATH = '/webhooks/twilio/sms';
const params = (over: Record<string, string> = {}) => ({
  AccountSid: PARENT_SID, MessageSid: 'SMin1', From: '+14165559999', To: channel.address, Body: 'hello', ...over,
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

test('valid inbound sms is echoed, stored and audited', async () => {
  const { app, sent, audits, outbound } = await makeApp();
  const res = await post(app, params());
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] as string, /text\/xml/);
  assert.deepEqual(sent, [{ channel: 'sms', from: channel.address, to: '+14165559999', body: 'Echo: hello', providerRef: null }]);
  assert.deepEqual(outbound, ['Echo: hello']);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].clientId, 'cl1');
  assert.equal(audits[0].action, 'send_message');
});

test('bad signature is rejected with 403 and nothing is sent', async () => {
  const { app, sent } = await makeApp();
  const res = await post(app, params(), 'not-a-signature');
  assert.equal(res.statusCode, 403);
  assert.equal(sent.length, 0);
});

test('signature over different params is rejected', async () => {
  const { app, sent } = await makeApp();
  const res = await post(app, params({ Body: 'tampered' }), sign(PATH, params()));
  assert.equal(res.statusCode, 403);
  assert.equal(sent.length, 0);
});

test('unknown account sid is rejected', async () => {
  const { app } = await makeApp();
  const p = params({ AccountSid: 'AC' + '1'.repeat(32) });
  const res = await post(app, p);
  assert.equal(res.statusCode, 403);
});

test('sms to an unknown number gets empty TwiML and no reply', async () => {
  const { app, sent } = await makeApp();
  const res = await post(app, params({ To: '+14165550199' }));
  assert.equal(res.statusCode, 200);
  assert.equal(sent.length, 0);
});

test('a retried webhook (same MessageSid) is only echoed once', async () => {
  const { app, sent } = await makeApp();
  await post(app, params());
  await post(app, params());
  assert.equal(sent.length, 1);
});

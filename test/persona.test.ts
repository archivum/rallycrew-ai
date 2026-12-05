import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withPersona, emailHtml, contactCard } from '../src/channels/persona.js';
import { withDebugLabels, type OutboundMessage } from '../src/channels/index.js';
import { makeStore, makeApp, channel, OWNER, TENANT } from './helpers.js';

const BASE = 'https://platform.example.com';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const emailCh = { ...channel, id: 'ch-email', type: 'email' as const, address: 'kira@agents.rallycrew.ai', provider: 'cloudflare' };

function setup(withPhoto = true) {
  const s = makeStore();
  s.store.channels.push(emailCh);
  if (withPhoto) s.store.assets.set(`${channel.agentId}:avatar`, { contentType: 'image/jpeg', bytes: JPEG, updatedAt: new Date(1_800_000_000_000) });
  const got: OutboundMessage[] = [];
  let fail = false;
  const base = async (m: OutboundMessage) => { if (fail) throw new Error('twilio down'); got.push(m); return { providerMessageId: 'x' }; };
  const send = withPersona(base, { store: s.store, baseUrl: BASE });
  return { ...s, got, send, failNext: (v: boolean) => { fail = v; } };
}
const email = (body: string): OutboundMessage => ({ channel: 'email', from: emailCh.address, to: 'sam@example.com', body, email: { subject: 'Re: hi' } });
const sms = (to: string): OutboundMessage => ({ channel: 'sms', from: channel.address, to, body: 'Hi there' });

test('emails get an HTML version with her photo in place of the plain sign-off; text stays as is', async () => {
  const w = setup();
  await w.send(email('Hello Sam,\n\nGarbage is <Tuesday> & recycling.\nThanks\n\nKira\nLe Chi'));
  const m = w.got[0];
  assert.equal(m.body, 'Hello Sam,\n\nGarbage is <Tuesday> & recycling.\nThanks\n\nKira\nLe Chi', 'plain text untouched');
  const html = m.email!.html!;
  assert.match(html, /<img src="https:\/\/platform\.example\.com\/p\/ag1\/avatar\.jpg\?v=1800000000000"/);
  assert.match(html, /Garbage is &lt;Tuesday&gt; &amp; recycling\.<br>Thanks/);
  assert.match(html, /<strong style="font-size:15px">Kira<\/strong><br><span style="color:#59636e">Le Chi<\/span>/);
  assert.equal(html.match(/Kira/g)!.length, 2, 'sign-off replaced by the signature (name + alt text only)');
  assert.doesNotMatch(html, /\bAI\b/, 'no AI label');
});

test('no photo: emails go out as plain text; sms has no card', async () => {
  const w = setup(false);
  await w.send(email('Hello\n\nKira\nLe Chi'));
  await w.send(sms(TENANT));
  assert.equal(w.got[0].email!.html, undefined);
  assert.equal(w.got[1].mediaUrls, undefined);
});

test('the first text to each number carries the contact card, once; a failed send frees it for next time', async () => {
  const w = setup();
  await w.send(sms(TENANT));
  await w.send(sms(TENANT));
  await w.send(sms(OWNER));
  assert.deepEqual(w.got.map((m) => m.mediaUrls), [[`${BASE}/p/ag1/contact.vcf?v=1800000000000`], undefined, [`${BASE}/p/ag1/contact.vcf?v=1800000000000`]]);

  w.failNext(true);
  await assert.rejects(w.send(sms('+14165553333')));
  w.failNext(false);
  await w.send(sms('+14165553333'));
  assert.ok(w.got.at(-1)!.mediaUrls, 'card retried after a failed send');
});

test('debug labels stay in the HTML version too', async () => {
  const w = setup();
  const send = withDebugLabels(w.send, false, ['sam@example.com']);
  await send({ ...email('Hello\n\nKira\nLe Chi'), debugLabel: 'Kira → guest' });
  assert.match(w.got[0].email!.html!, /\[Kira → guest\] Hello/);
});

test('contact card: vCard 3.0 with name, business, number, email and folded photo', async () => {
  const s = setup();
  const p = (await s.store.persona(channel.agentId))!;
  const card = contactCard(p, { contentType: 'image/jpeg', bytes: Buffer.alloc(300, 7) });
  const lines = card.split('\r\n');
  assert.equal(lines[0], 'BEGIN:VCARD');
  assert.ok(lines.includes('FN:Kira') && lines.includes('ORG:Le Chi') && lines.includes(`TEL;TYPE=CELL:${channel.address}`) && lines.includes('EMAIL;TYPE=INTERNET:kira@agents.rallycrew.ai'));
  assert.ok(lines.every((l) => l.length <= 75), 'folded');
  assert.ok(lines.some((l) => l.startsWith('PHOTO;ENCODING=b;TYPE=JPEG:')));
  assert.equal(emailHtml('Hi\n\nKira', p, 'u').includes('<strong style="font-size:15px">Kira</strong>'), true);
});

test('public routes serve the photo and the contact card', async () => {
  const { app, store } = await makeApp();
  store.assets.set(`${channel.agentId}:avatar`, { contentType: 'image/jpeg', bytes: JPEG, updatedAt: new Date() });
  const img = await app.inject({ method: 'GET', url: `/p/${channel.agentId}/avatar.jpg` });
  assert.equal(img.statusCode, 200);
  assert.equal(img.headers['content-type'], 'image/jpeg');
  assert.deepEqual(img.rawPayload, JPEG);
  const vcf = await app.inject({ method: 'GET', url: `/p/${channel.agentId}/contact.vcf` });
  assert.equal(vcf.statusCode, 200);
  assert.match(String(vcf.headers['content-type']), /^text\/vcard/);
  assert.match(vcf.body, /FN:Kira/);
  assert.equal((await app.inject({ method: 'GET', url: '/p/nope/avatar.jpg' })).statusCode, 404);
});

test('oversight copy: every agent email is BCC\'d, never to the recipient themselves, never on texts', async () => {
  const { withOversightCopy } = await import('../src/channels/index.js');
  const got: OutboundMessage[] = [];
  const send = withOversightCopy(async (m) => { got.push(m); return { providerMessageId: 'x' }; }, [' Hello@RallyCrew.ai ', '']);
  await send(email('Hi\n\nKira'));
  await send({ ...email('Hi'), to: 'hello@rallycrew.ai' });
  await send(sms(TENANT));
  assert.deepEqual(got.map((m) => m.email?.bcc), [['hello@rallycrew.ai'], undefined, undefined]);
});

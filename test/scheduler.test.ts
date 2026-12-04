import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';
import { ConversationScheduler } from '../src/agent/scheduler.js';
import type { InboundJob } from '../src/agent/handle-inbound.js';
import { channel } from './helpers.js';

const log = pino({ level: 'silent' });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const job = (body: string, conversationId = 'c1'): InboundJob => ({ channel, conversationId, from: '+1', body, messageSid: body });

test('staggered texts within the quiet period produce one run, on the latest text', async () => {
  const runs: string[] = [];
  const s = new ConversationScheduler({ delayMs: 40, maxWaitMs: 1000, run: async (j) => { runs.push(j.body); } });
  s.schedule(job('hey'), log);
  await wait(20);
  s.schedule(job("what's your name?"), log);
  await wait(20);
  assert.deepEqual(runs, [], 'timer restarted by the second text');
  await wait(40);
  assert.deepEqual(runs, ["what's your name?"]);
});

test('max wait caps the delay for someone who keeps typing', async () => {
  const runs: string[] = [];
  const s = new ConversationScheduler({ delayMs: 40, maxWaitMs: 70, run: async (j) => { runs.push(j.body); } });
  for (let i = 0; i < 5; i++) { s.schedule(job(`t${i}`), log); await wait(25); }
  assert.equal(runs.length, 1, 'ran at the cap even though texts kept coming');
});

test('a text during a run triggers exactly one more run after it', async () => {
  const runs: string[] = [];
  const s = new ConversationScheduler({
    delayMs: 10, maxWaitMs: 1000,
    run: async (j) => { runs.push(`start ${j.body}`); await wait(40); runs.push(`end ${j.body}`); },
  });
  s.schedule(job('a'), log);
  await wait(20); // run for 'a' in progress
  s.schedule(job('b'), log);
  s.schedule(job('c'), log);
  await wait(100);
  assert.deepEqual(runs, ['start a', 'end a', 'start c', 'end c']);
});

test('different conversations do not wait on each other', async () => {
  const runs: string[] = [];
  const s = new ConversationScheduler({ delayMs: 20, maxWaitMs: 1000, run: async (j) => { runs.push(j.conversationId); } });
  s.schedule(job('x', 'c1'), log);
  s.schedule(job('y', 'c2'), log);
  await wait(40);
  assert.deepEqual(runs.sort(), ['c1', 'c2']);
});

test('drain answers waiting conversations immediately', async () => {
  const runs: string[] = [];
  const s = new ConversationScheduler({ delayMs: 10_000, maxWaitMs: 60_000, run: async (j) => { runs.push(j.body); } });
  s.schedule(job('pending'), log);
  await s.drain();
  assert.deepEqual(runs, ['pending']);
});

test('a superseded draft reruns, and after two in a row the next run may not supersede', async () => {
  const flags: (boolean | undefined)[] = [];
  let s!: ConversationScheduler;
  s = new ConversationScheduler({
    delayMs: 5, maxWaitMs: 1000,
    run: async (j) => {
      flags.push(j.canSupersede);
      // The sender keeps texting while each draft is written.
      if (j.canSupersede) { s.schedule(job(`more${flags.length}`), log); return 'superseded'; }
      return 'done';
    },
  });
  s.schedule(job('a'), log);
  await wait(150);
  assert.deepEqual(flags, [true, true, false]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import { claudeCost, marginOf, priceOf, smsSegments, suggestedFee, SMS_PRICES } from '../src/costs/prices.js';
import { computeCosts, finance, monthWindow, zeroCost, type CostRows } from '../src/costs/model.js';
import { withUsageRecording } from '../src/costs/record.js';
import { syncTwilioUsage } from '../src/costs/twilio-usage.js';
import { startOfDay } from '../src/console/digest.js';
import { knowledgeSections, pickClients, fmtMoney } from '../src/console/views-org.js';
import type { ClientSummary } from '../src/console/repo.js';
import type { PlatformFinance } from '../src/costs/summary.js';
import type { UsageEvent } from '../src/store/types.js';

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const msg = (model: string, usage: Partial<Anthropic.Beta.BetaUsage>) => ({ model, usage: { input_tokens: 0, output_tokens: 0, ...usage } as Anthropic.Beta.BetaUsage });

test('Claude cost: input, output, cache writes by TTL and cache reads, per million tokens', () => {
  // Sonnet 5.5: $2 in, $10 out, $2.50 5-minute writes, $4 1-hour writes, $0.10 reads.
  const c = claudeCost(msg('claude-sonnet-5-5', {
    input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 3000, cache_read_input_tokens: 10_000,
    cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 1000 },
  }), 'claude-sonnet-5-5');
  close(c.usd, (1000 * 2 + 500 * 10 + 2000 * 2.5 + 1000 * 4 + 10_000 * 0.1) / 1e6);
  assert.equal(c.cacheWriteTokens, 3000);
  // Without the TTL breakdown, every cache write counts as a 5-minute write.
  close(claudeCost(msg('claude-sonnet-5-5', { cache_creation_input_tokens: 1_000_000 }), 'x').usd, 2.5);
});

test('a server-side fallback bills each attempt at the model that ran it', () => {
  const c = claudeCost(msg('claude-opus-5-5', {
    input_tokens: 999, output_tokens: 999,
    iterations: [
      { type: 'message', model: null, input_tokens: 1_000_000, output_tokens: 0, cache_creation: null, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      { type: 'fallback_message', model: 'claude-opus-5-5', input_tokens: 1_000_000, output_tokens: 100_000, cache_creation: null, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    ] as Anthropic.Beta.BetaUsage['iterations'],
  }), 'claude-sonnet-5-5');
  close(c.usd, 2 + 4 + 2, 1e-9); // the declined Sonnet attempt + Opus input + Opus output
  assert.equal(c.inputTokens, 2_000_000);
});

test('unknown and dated model ids are priced safely', () => {
  assert.equal(priceOf('claude-sonnet-5-5-20261001').input, 2);
  assert.ok(priceOf('some-future-model').input >= 8, 'never understated');
});

test('SMS segments: 160 plain characters, 70 with emoji, then 153 / 67 per part', () => {
  assert.equal(smsSegments('hi'), 1);
  assert.equal(smsSegments('a'.repeat(160)), 1);
  assert.equal(smsSegments('a'.repeat(161)), 2);
  assert.equal(smsSegments('a'.repeat(306)), 2);
  assert.equal(smsSegments('a'.repeat(307)), 3);
  assert.equal(smsSegments('🙂' + 'a'.repeat(69)), 1);
  assert.equal(smsSegments('🙂' + 'a'.repeat(70)), 2);
});

test('margin and suggested fee', () => {
  close(suggestedFee(100, 0.8), 500);
  close(marginOf(500, 100)!, 0.8);
  assert.equal(marginOf(null, 100), null);
});

const FROM = new Date('2026-12-01T05:00:00Z');
const TO = new Date('2026-12-11T05:00:00Z'); // 10 days
function rows(over: Partial<CostRows> = {}): CostRows {
  return { from: FROM, to: TO, claude: [], smsEstimate: [], twilioActual: [], numbers: [], fixedMonthlyUsd: 0, activeClientIds: [], ...over };
}

test("texts use Twilio's actual bill on synced days and the estimate on the rest, split by agent", () => {
  const c = computeCosts(rows({
    claude: [{ clientId: 'c1', agentId: 'a1', day: '2026-12-02', usd: 3 }, { clientId: 'c2', agentId: 'b1', day: '2026-12-02', usd: 99 }],
    smsEstimate: [
      { clientId: 'c1', agentId: 'a1', day: '2026-12-02', usd: 0.3 }, { clientId: 'c1', agentId: 'a2', day: '2026-12-02', usd: 0.1 },
      { clientId: 'c1', agentId: 'a1', day: '2026-12-10', usd: 0.5 },
    ],
    // Dec 2 synced: $2.40 total of which $1.15 is the phone number, so $1.25 of texts.
    twilioActual: [{ clientId: 'c1', day: '2026-12-02', category: 'totalprice', usd: 2.4 }, { clientId: 'c1', day: '2026-12-02', category: 'phonenumbers', usd: 1.15 }],
    numbers: [{ clientId: 'c1', agentId: 'a1', count: 1 }],
  })).get('c1')!;
  close(c.claude, 3);
  close(c.messaging, 1.25 + 0.5);
  assert.equal(c.messagingActual, true);
  close(c.numbers, SMS_PRICES.numberPerMonth * (10 / 30.4375));
  close(c.agents.get('a1')!.messaging + c.agents.get('a2')!.messaging, c.messaging);
  close(c.agents.get('a2')!.messaging, (0.1 / 0.9) * 1.75);
  close(c.total, c.claude + c.messaging + c.numbers + c.fixed);
});

test('fixed platform costs are shared evenly by active clients, prorated to the window', () => {
  const m = computeCosts(rows({ fixedMonthlyUsd: 60, activeClientIds: ['c1', 'c2', 'c3'] }));
  close(m.get('c1')!.fixedMonthly, 20);
  close(m.get('c1')!.fixed, 20 * (10 / 30.4375));
  assert.equal(m.get('c3')!.total, m.get('c3')!.fixed);
});

test('finance: projection, run rate and the suggested fee, converted to CAD', () => {
  const mtd = { ...zeroCost(), variable: 10, numbersMonthly: 1, fixedMonthly: 9 };
  const last30 = { ...zeroCost(), variable: 30 };
  const f = finance({ mtd, last30, monthDays: 31, elapsedDays: 10, fee: 200, targetMargin: 0.8, fx: 1.5 });
  close(f.projectedMonth, (10 * 3.1 + 10) * 1.5);
  close(f.runRateMonth, (30 * (30.4375 / 30) + 10) * 1.5);
  close(f.suggestedFee, f.runRateMonth / 0.2);
  close(f.margin!, (200 - f.projectedMonth) / 200);
});

test('monthWindow finds the local month, its length and how far in we are', () => {
  const m = monthWindow(new Date('2026-12-06T17:00:00Z'), 'America/Toronto', startOfDay);
  assert.equal(m.start.toISOString(), '2026-12-01T05:00:00.000Z');
  assert.equal(m.monthDays, 31);
  close(m.elapsedDays, 5.5);
});

test('usage is recorded per call, and a failed write never loses the reply', async () => {
  const saved: UsageEvent[] = [];
  const errors: unknown[] = [];
  const response = { model: 'claude-sonnet-5-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } } as Anthropic.Beta.BetaMessage;
  const create = withUsageRecording(async () => response, { recordUsage: async (e) => { saved.push(e); } }, (e) => errors.push(e));
  await create({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }, { clientId: 'c1', agentId: 'a1', conversationId: 'v1', purpose: 'reply' });
  await create({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }); // no context: not attributed, not recorded
  assert.equal(saved.length, 1);
  assert.deepEqual({ ...saved[0], costUsd: Math.round(saved[0]!.costUsd * 100) / 100 }, {
    clientId: 'c1', agentId: 'a1', conversationId: 'v1', purpose: 'reply', model: 'claude-sonnet-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, costUsd: 2,
  });
  const failing = withUsageRecording(async () => response, { recordUsage: async () => { throw new Error('db down'); } }, (e) => errors.push(e));
  assert.equal(await failing({ model: 'm', max_tokens: 1, messages: [] }, { clientId: 'c1', agentId: null, purpose: 'reply' }), response);
  assert.equal(errors.length, 1);
});

test('Twilio sync: each subaccount bills its own client; a shared account is never guessed', async () => {
  const saved: { clientId: string; category: string; usd: number }[] = [];
  const fetched: (string | null)[] = [];
  const r = await syncTwilioUsage({
    repo: {
      twilioAccounts: async () => [
        { clientId: 'aats', account: 'AC_aats' }, { clientId: 'lechi', account: null },
        { clientId: 'x', account: 'AC_shared' }, { clientId: 'y', account: 'AC_shared' },
      ],
      upsertProviderCost: async (c) => { saved.push(c); },
    },
    fetch: async (account) => { fetched.push(account); return [{ day: '2026-12-05', category: 'totalprice', usd: account === null ? 3 : 2, quantity: null }]; },
    now: () => new Date('2026-12-06T12:00:00Z'),
  });
  assert.deepEqual(fetched.sort(), ['AC_aats', null].sort());
  assert.deepEqual(saved.map((s) => `${s.clientId}:${s.usd}`).sort(), ['aats:2', 'lechi:3']);
  assert.deepEqual(r.skipped, ['AC_shared']);
});

test('knowledge splits into titled sections; sentences are facts, not headings', () => {
  const s = knowledgeSections('About the firm\n- Founded 2005\n- Office in North York\n\n## Services\n- Tax\nWe also do bookkeeping for small firms.\nNew clients (DEMO PLACEHOLDER: confirm)\n1. Free consult');
  assert.deepEqual(s.map((x) => [x.title, x.facts.length]), [['About the firm', 2], ['Services', 2], ['New clients (DEMO PLACEHOLDER: confirm)', 1]]);
  assert.deepEqual(knowledgeSections('- loose fact'), [{ title: 'General', facts: ['loose fact'] }]);
});

test('clients list: search by name, slug or agent, sort, and page 25 at a time', () => {
  const clients: ClientSummary[] = Array.from({ length: 60 }, (_, i) => ({
    id: `c${i}`, slug: `client${i}`, name: `Client ${String(i).padStart(2, '0')}`, status: 'active', timezone: 'America/Toronto', targetMargin: 0.8,
    agents: i === 7 ? [{ id: 'a', slug: 'intake', persona: 'Katie' }] : [], lastActivity: new Date(Date.UTC(2026, 11, 1, 0, i)), pending: i === 42 ? 3 : 0, flags: 0, escalations: 0, problems: 0, onboarding: 0,
  }));
  const fin = { clients: new Map(), fx: 1 } as unknown as PlatformFinance;
  const p1 = pickClients(clients, fin, '', 'activity', 1);
  assert.equal(p1.rows.length, 25);
  assert.equal(p1.pages, 3);
  assert.equal(p1.rows[0]!.id, 'c59');
  assert.equal(pickClients(clients, fin, '', 'activity', 9).page, 3, 'past the end shows the last page');
  assert.equal(pickClients(clients, fin, '', 'attention', 1).rows[0]!.id, 'c42');
  assert.deepEqual(pickClients(clients, fin, 'katie', 'name', 1).rows.map((c) => c.id), ['c7']);
  assert.equal(pickClients(clients, fin, 'client1', 'name', 1).total, 11);
});

test('money reads well at every size', () => {
  assert.equal(fmtMoney(0.4213), '$0.42');
  assert.equal(fmtMoney(123.4), '$123');
  assert.equal(fmtMoney(12345.6), '$12,346');
  assert.equal(fmtMoney(null), '—');
  assert.equal(fmtMoney(-5), '−$5.00');
});

test("the digest adds yesterday's spend and clients below their target margin", async () => {
  const { digestText } = await import('../src/console/digest.js');
  const text = digestText('2026-12-05', [], { approvals: [], sessions: [], flags: [], problems: [] }, 'https://x', { spent: 3.456, below: [{ name: 'TaxAtoZ', margin: 0.62, target: 0.8 }] });
  assert.match(text, /Spent yesterday: \$3\.46 CAD/);
  assert.match(text, /TaxAtoZ is on track for a 62% margin this month \(target 80%\)/);
});

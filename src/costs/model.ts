// Turns raw cost rows into what each client and agent costs, and what the client should pay.
// Pure functions: the repo loads the rows, the console shows the result.
import { SMS_PRICES, marginOf, suggestedFee } from './prices.js';

export const DAYS_PER_MONTH = 30.4375;
const DAY_MS = 86_400_000;

export interface CostRows {
  from: Date;
  to: Date;
  /** Claude spend per client, agent and local day (YYYY-MM-DD). */
  claude: { clientId: string; agentId: string | null; day: string; usd: number }[];
  /** Estimated SMS spend from the messages table, per client, agent and day. */
  smsEstimate: { clientId: string; agentId: string; day: string; usd: number }[];
  /** Twilio's actual daily bill per client: totalprice (everything) and phonenumbers. */
  twilioActual: { clientId: string; day: string; category: string; usd: number }[];
  /** Phone numbers each agent holds. */
  numbers: { clientId: string; agentId: string; count: number }[];
  /** Fixed platform costs per month, shared evenly by the active clients. */
  fixedMonthlyUsd: number;
  activeClientIds: string[];
}

export interface AgentCost { claude: number; messaging: number; numbers: number; total: number }

/** What a client cost over the window, in USD. */
export interface ClientCost {
  claude: number;
  /** Texts: Twilio's actual bill on days it has synced, the estimate on the others. */
  messaging: number;
  /** True when some of `messaging` is Twilio's actual bill. */
  messagingActual: boolean;
  numbers: number;
  fixed: number;
  /** Claude + messaging: what grows with use. */
  variable: number;
  total: number;
  /** Monthly rates of the recurring parts. */
  numbersMonthly: number;
  fixedMonthly: number;
  agents: Map<string, AgentCost>;
}

const emptyAgent = (): AgentCost => ({ claude: 0, messaging: 0, numbers: 0, total: 0 });

export function computeCosts(r: CostRows): Map<string, ClientCost> {
  const days = Math.max(0, (r.to.getTime() - r.from.getTime()) / DAY_MS);
  const share = days / DAYS_PER_MONTH;
  const fixedEach = r.activeClientIds.length ? r.fixedMonthlyUsd / r.activeClientIds.length : 0;
  const ids = new Set([...r.claude, ...r.smsEstimate, ...r.twilioActual, ...r.numbers].map((x) => x.clientId).concat(r.activeClientIds));
  const out = new Map<string, ClientCost>();

  for (const id of ids) {
    const agents = new Map<string, AgentCost>();
    const agent = (a: string) => { if (!agents.has(a)) agents.set(a, emptyAgent()); return agents.get(a)!; };

    let claude = 0;
    for (const x of r.claude) if (x.clientId === id) { claude += x.usd; if (x.agentId) agent(x.agentId).claude += x.usd; }

    // Actual messaging per day = Twilio's total minus phone numbers (numbers are counted below).
    // A day counts as synced once it has a totalprice row.
    const actualByDay = new Map<string, number>();
    const numbersByDay = new Map<string, number>();
    for (const x of r.twilioActual) {
      if (x.clientId !== id) continue;
      if (x.category === 'totalprice') actualByDay.set(x.day, (actualByDay.get(x.day) ?? 0) + x.usd);
      if (x.category === 'phonenumbers') numbersByDay.set(x.day, (numbersByDay.get(x.day) ?? 0) + x.usd);
    }
    for (const [day, v] of actualByDay) actualByDay.set(day, v - (numbersByDay.get(day) ?? 0));
    const est = r.smsEstimate.filter((x) => x.clientId === id);
    const estTotal = est.reduce((s, x) => s + x.usd, 0);
    const estOnUnsynced = est.filter((x) => !actualByDay.has(x.day)).reduce((s, x) => s + x.usd, 0);
    const actual = [...actualByDay.values()].reduce((s, v) => s + Math.max(0, v), 0);
    const messaging = actual + estOnUnsynced;
    // Spread the client's messaging over its agents by their share of the estimate.
    if (estTotal > 0) for (const x of est) agent(x.agentId).messaging += (x.usd / estTotal) * messaging;
    else if (messaging > 0) {
      const holders = r.numbers.filter((n) => n.clientId === id);
      for (const n of holders) agent(n.agentId).messaging += messaging / holders.length;
    }

    let numbersMonthly = 0;
    for (const n of r.numbers) if (n.clientId === id) { numbersMonthly += n.count * SMS_PRICES.numberPerMonth; agent(n.agentId).numbers += n.count * SMS_PRICES.numberPerMonth * share; }

    for (const a of agents.values()) a.total = a.claude + a.messaging + a.numbers;
    const fixedMonthly = r.activeClientIds.includes(id) ? fixedEach : 0;
    const numbers = numbersMonthly * share, fixed = fixedMonthly * share;
    out.set(id, {
      claude, messaging, messagingActual: actualByDay.size > 0, numbers, fixed, variable: claude + messaging,
      total: claude + messaging + numbers + fixed, numbersMonthly, fixedMonthly, agents,
    });
  }
  return out;
}

export const zeroCost = (): ClientCost => ({ claude: 0, messaging: 0, messagingActual: false, numbers: 0, fixed: 0, variable: 0, total: 0, numbersMonthly: 0, fixedMonthly: 0, agents: new Map() });

/** A client's money picture in the display currency (CAD). */
export interface ClientFinance {
  /** This month so far. */
  mtd: ClientCost;
  /** The whole month if use continues at this month's pace. */
  projectedMonth: number;
  /** A month at the last 30 days' pace: the basis for the suggested fee. */
  runRateMonth: number;
  fee: number | null;
  margin: number | null;
  targetMargin: number;
  suggestedFee: number;
}

/**
 * Projects and prices one client. Costs come in USD and are converted with `fx` (USD to CAD);
 * the fee is already in CAD. `elapsedDays` is how far into the month we are.
 */
export function finance(o: { mtd: ClientCost; last30: ClientCost; monthDays: number; elapsedDays: number; fee: number | null; targetMargin: number; fx: number }): ClientFinance {
  const recurring = o.mtd.numbersMonthly + o.mtd.fixedMonthly;
  const pace = o.monthDays / Math.max(1, o.elapsedDays);
  const projectedMonth = (o.mtd.variable * pace + recurring) * o.fx;
  const runRateMonth = (o.last30.variable * (DAYS_PER_MONTH / 30) + recurring) * o.fx;
  return {
    mtd: o.mtd, projectedMonth, runRateMonth, fee: o.fee, margin: marginOf(o.fee, projectedMonth), targetMargin: o.targetMargin,
    suggestedFee: suggestedFee(runRateMonth, o.targetMargin),
  };
}

/** Start of the month containing `now` in `tz`, the month's length in days, and days elapsed. */
export function monthWindow(now: Date, tz: string, startOfDay: (day: string, tz: string) => Date) {
  const [y, m] = now.toLocaleDateString('en-CA', { timeZone: tz }).split('-').map(Number) as [number, number];
  const start = startOfDay(`${y}-${String(m).padStart(2, '0')}-01`, tz);
  const next = startOfDay(m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`, tz);
  return { start, end: next, monthDays: Math.round((next.getTime() - start.getTime()) / DAY_MS), elapsedDays: (now.getTime() - start.getTime()) / DAY_MS };
}

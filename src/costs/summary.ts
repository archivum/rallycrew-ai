// The money picture the console and `npm run costs -- report` show: per client this month,
// projected, the last 30 days, the fee, the margin and the suggested fee. All in CAD.
import { startOfDay } from '../console/digest.js';
import { COST_TZ, type CostsRepo } from './repo.js';
import { computeCosts, finance, monthWindow, zeroCost, type ClientCost, type ClientFinance } from './model.js';

export interface PlatformFinance {
  /** USD to CAD rate used. */
  fx: number;
  clients: Map<string, ClientFinance>;
  /** Sum of fees in effect (CAD per month). */
  revenueMonthly: number;
  /** This month so far, by part (CAD). */
  mtd: { claude: number; messaging: number; numbers: number; fixed: number; total: number };
  projectedMonth: number;
  projectedMargin: number | null;
  /** Fixed platform costs per month (CAD). */
  fixedMonthly: number;
  monthDays: number;
  elapsedDays: number;
}

export async function loadFinance(
  repo: Pick<CostsRepo, 'rows' | 'fees' | 'usdCad'>,
  clients: { id: string; targetMargin: number }[],
  now: Date,
): Promise<PlatformFinance> {
  const m = monthWindow(now, COST_TZ, startOfDay);
  const ids = clients.map((c) => c.id);
  const [mtdRows, lastRows, fees, fx] = await Promise.all([
    repo.rows(m.start, now, ids), repo.rows(new Date(now.getTime() - 30 * 86_400_000), now, ids), repo.fees(now), repo.usdCad(),
  ]);
  const mtd = computeCosts(mtdRows), last30 = computeCosts(lastRows);
  const out = new Map<string, ClientFinance>();
  for (const c of clients) {
    const f = fees.get(c.id);
    const fee = f ? (f.currency === 'USD' ? f.amount * fx : f.amount) : null;
    out.set(c.id, finance({ mtd: mtd.get(c.id) ?? zeroCost(), last30: last30.get(c.id) ?? zeroCost(), monthDays: m.monthDays, elapsedDays: m.elapsedDays, fee, targetMargin: c.targetMargin, fx }));
  }
  const all = [...out.values()];
  const sum = (pick: (c: ClientCost) => number) => all.reduce((s, c) => s + pick(c.mtd), 0) * fx;
  const revenueMonthly = all.reduce((s, c) => s + (c.fee ?? 0), 0);
  const projectedMonth = all.reduce((s, c) => s + c.projectedMonth, 0);
  return {
    fx, clients: out, revenueMonthly,
    mtd: { claude: sum((c) => c.claude), messaging: sum((c) => c.messaging), numbers: sum((c) => c.numbers), fixed: sum((c) => c.fixed), total: sum((c) => c.total) },
    projectedMonth, projectedMargin: revenueMonthly > 0 ? (revenueMonthly - projectedMonth) / revenueMonthly : null,
    fixedMonthly: mtdRows.fixedMonthlyUsd * fx, monthDays: m.monthDays, elapsedDays: m.elapsedDays,
  };
}

/** Monthly totals (CAD) for the last `n` calendar months of one client, oldest first. */
export async function monthlyHistory(repo: Pick<CostsRepo, 'rows' | 'usdCad'>, clientId: string, now: Date, n = 6) {
  const fx = await repo.usdCad();
  const months: { label: string; claude: number; messaging: number; recurring: number; total: number }[] = [];
  let cursor = monthWindow(now, COST_TZ, startOfDay);
  const windows = [cursor];
  for (let i = 1; i < n; i++) { cursor = monthWindow(new Date(cursor.start.getTime() - 3600_000), COST_TZ, startOfDay); windows.unshift(cursor); }
  for (const w of windows) {
    const end = w.end < now ? w.end : now;
    const c = computeCosts(await repo.rows(w.start, end, [clientId])).get(clientId) ?? zeroCost();
    months.push({
      label: w.start.toLocaleDateString('en-US', { timeZone: COST_TZ, month: 'short', year: 'numeric' }),
      claude: c.claude * fx, messaging: c.messaging * fx, recurring: (c.numbers + c.fixed) * fx, total: c.total * fx,
    });
  }
  return months;
}

/** For the daily digest: what the platform spent in [from, to) (CAD), and clients projected below their target margin. */
export async function digestMoney(
  repo: Pick<CostsRepo, 'rows' | 'fees' | 'usdCad'>,
  clients: { id: string; name: string; targetMargin: number }[],
  from: Date, to: Date, now: Date,
): Promise<DigestMoney> {
  const [day, fin] = await Promise.all([repo.rows(from, to, null), loadFinance(repo, clients, now)]);
  const spent = [...computeCosts(day).values()].reduce((s, c) => s + c.claude + c.messaging, 0) * fin.fx;
  const below = clients.map((c) => ({ name: c.name, f: fin.clients.get(c.id)! }))
    .filter((x) => x.f.margin !== null && x.f.margin < x.f.targetMargin)
    .map((x) => ({ name: x.name, margin: x.f.margin!, target: x.f.targetMargin }));
  return { spent, below };
}
export interface DigestMoney { spent: number; below: { name: string; margin: number; target: number }[] }

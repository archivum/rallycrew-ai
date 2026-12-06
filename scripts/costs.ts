// Fees, fixed platform costs and the exchange rate behind the console's money views.
//   npm run costs -- report                              this month per client, in CAD
//   npm run costs -- fee <client-slug> <amount> [--usd] [--from YYYY-MM-DD]
//   npm run costs -- margin <client-slug> <0.80>         target margin for suggested fees
//   npm run costs -- fixed list
//   npm run costs -- fixed add "<name>" <usd-per-month> [--from YYYY-MM-DD]
//   npm run costs -- fixed end <id-or-name> [--from YYYY-MM-DD]
//   npm run costs -- fx <usd-to-cad>                     e.g. 1.38
//   npm run costs -- sync                                read Twilio usage now
import pg from 'pg';
import { createCostsRepo } from '../src/costs/repo.js';
import { loadFinance } from '../src/costs/summary.js';
import { syncTwilioUsage, twilioUsageFetcher } from '../src/costs/twilio-usage.js';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
// Positional arguments: everything except flags and the value after --from.
const pos = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--from');
const [cmd = 'report', a1, a2, a3] = pos;
const day = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const money = (v: number) => `$${v.toFixed(2)}`;
const usage = 'Usage: npm run costs -- report | fee <slug> <amount> [--usd] [--from YYYY-MM-DD] | margin <slug> <0.8> | fixed list|add|end | fx <rate> | sync';

if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const repo = createCostsRepo(pool);
try {
  if (cmd === 'report') {
    const { rows } = await pool.query(`SELECT id, slug, target_margin FROM clients ORDER BY slug`);
    const f = await loadFinance(repo, rows.map((r) => ({ id: r.id, targetMargin: Number(r.target_margin) })), new Date());
    console.log(`This month so far (CAD, at ${f.fx} per USD): ${money(f.mtd.total)} (Claude ${money(f.mtd.claude)}, texts ${money(f.mtd.messaging)}, numbers ${money(f.mtd.numbers)}, fixed ${money(f.mtd.fixed)})`);
    console.log(`Projected month: ${money(f.projectedMonth)} · fees ${money(f.revenueMonthly)}/mo${f.projectedMargin === null ? '' : ` · margin ${Math.round(f.projectedMargin * 100)}%`}\n`);
    for (const r of rows) {
      const c = f.clients.get(r.id)!;
      console.log(`${r.slug.padEnd(14)} so far ${money(c.mtd.total * f.fx).padStart(9)} · projected ${money(c.projectedMonth).padStart(9)} · fee ${c.fee === null ? 'none'.padStart(9) : money(c.fee).padStart(9)}`
        + ` · margin ${c.margin === null ? ' -- ' : `${Math.round(c.margin * 100)}%`.padStart(4)} · suggested ${money(c.suggestedFee)} at ${Math.round(c.targetMargin * 100)}%`);
    }
  } else if (cmd === 'fee' && a1 && a2 && Number(a2) >= 0) {
    const ok = await repo.setFee(a1, Number(a2), args.includes('--usd') ? 'USD' : 'CAD', day(flag('--from')));
    console.log(ok ? `Fee for ${a1}: ${money(Number(a2))} ${args.includes('--usd') ? 'USD' : 'CAD'} per month${flag('--from') ? ` from ${flag('--from')}` : ' from today'}.` : `No client with slug "${a1}".`);
    if (!ok) process.exitCode = 1;
  } else if (cmd === 'margin' && a1 && a2 && Number(a2) >= 0 && Number(a2) < 1) {
    const ok = await repo.setTargetMargin(a1, Number(a2));
    console.log(ok ? `Target margin for ${a1}: ${Math.round(Number(a2) * 100)}%.` : `No client with slug "${a1}".`);
    if (!ok) process.exitCode = 1;
  } else if (cmd === 'fixed' && (a1 === 'list' || !a1)) {
    const rows = await repo.listFixed();
    if (!rows.length) console.log('No fixed costs yet. Add one: npm run costs -- fixed add "Railway" 20');
    for (const r of rows) console.log(`${r.id.slice(0, 8)}  ${r.name.padEnd(24)} ${money(r.monthlyUsd).padStart(9)} USD/mo  from ${r.startsOn}${r.endsOn ? ` to ${r.endsOn}` : ''}`);
  } else if (cmd === 'fixed' && a1 === 'add' && a2 && a3 && Number(a3) >= 0) {
    await repo.addFixed(a2, Number(a3), day(flag('--from')));
    console.log(`Added ${a2}: ${money(Number(a3))} USD per month.`);
  } else if (cmd === 'fixed' && a1 === 'end' && a2) {
    const n = await repo.endFixed(a2, day(flag('--from')));
    console.log(n ? `Ended ${n} fixed cost(s).` : 'No running fixed cost with that id or name.');
  } else if (cmd === 'fx' && a1 && Number(a1) > 0) {
    await repo.setUsdCad(Number(a1));
    console.log(`Costs now convert at ${Number(a1)} CAD per USD.`);
  } else if (cmd === 'sync') {
    if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are needed');
    const r = await syncTwilioUsage({ repo, fetch: twilioUsageFetcher(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN) }, 35);
    console.log(`Synced ${r.rows} usage rows from ${r.accounts} Twilio account(s).${r.skipped.length ? ` Skipped (shared by several clients): ${r.skipped.join(', ')}` : ''}`);
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}

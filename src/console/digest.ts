// Daily digest: yesterday's activity per agent, emailed once a day after 8am Toronto.
// Runs from the sweeper; digests_sent makes it once a day even across restarts.
import type { FastifyBaseLogger } from 'fastify';
import type { SendMessage } from '../channels/types.js';
import type { ConsoleRepo } from './repo.js';
import type { DigestMoney } from '../costs/summary.js';

export const DIGEST_TZ = 'America/Toronto';
export const DIGEST_HOUR = 8;

export interface DigestDeps {
  repo: Pick<ConsoleRepo, 'claimDigest' | 'releaseDigest' | 'digestStats' | 'today'>;
  sendEmail: SendMessage;
  to: string[];
  baseUrl: string;
  fromAddress?: string;
  now?: () => Date;
  log: FastifyBaseLogger;
  /** Yesterday's spend and clients below their target margin, when cost data is available. */
  money?: (from: Date, to: Date) => Promise<DigestMoney>;
}

/** Wall-clock parts of `d` in `tz`. */
function parts(d: Date, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(d).map((x) => [x.type, x.value]),
  );
  return { y: +p.year!, m: +p.month!, d: +p.day!, h: +p.hour!, min: +p.minute!, s: +p.second! };
}

/** The instant when `day` (YYYY-MM-DD) starts in `tz`. */
export function startOfDay(day: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  let guess = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(guess), tz);
    const shown = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
    guess -= shown - Date.UTC(y, m - 1, d);
  }
  return new Date(guess);
}

export const localDay = (d: Date, tz: string) => d.toLocaleDateString('en-CA', { timeZone: tz });

export async function runDigest(deps: DigestDeps): Promise<'sent' | 'quiet' | 'skipped'> {
  const now = deps.now ? deps.now() : new Date();
  if (!deps.to.length || parts(now, DIGEST_TZ).h < DIGEST_HOUR) return 'skipped';
  const today = localDay(now, DIGEST_TZ);
  if (!(await deps.repo.claimDigest(today))) return 'skipped';
  try {
    const to = startOfDay(today, DIGEST_TZ);
    const midYesterday = new Date(to.getTime() - 12 * 3600 * 1000);
    const yesterday = startOfDay(localDay(midYesterday, DIGEST_TZ), DIGEST_TZ);
    const [stats, open, money] = await Promise.all([
      deps.repo.digestStats(yesterday, to), deps.repo.today({ clientIds: null }),
      // Money is a bonus: the digest still goes out without it.
      deps.money ? deps.money(yesterday, to).catch((err) => { deps.log.error({ client_id: null, err }, 'digest money failed'); return undefined; }) : undefined,
    ]);
    const active = stats.agents.filter((a) => a.inbound + a.outbound + a.escalations + a.approvals + a.learned + a.flags > 0);
    const attention = open.approvals.length + open.flags.length + open.problems.length;
    if (!active.length && !attention) return 'quiet';
    await deps.sendEmail({
      channel: 'email', from: deps.fromAddress ?? 'console@agents.rallycrew.ai', to: deps.to[0]!,
      body: digestText(localDay(yesterday, DIGEST_TZ), active, open, deps.baseUrl, money),
      email: { subject: `Rally Crew daily: ${active.reduce((s, a) => s + a.conversations, 0)} conversations${attention ? `, ${attention} need attention` : ''}`, fromName: 'Rally Crew', bcc: deps.to.slice(1) },
    });
    return 'sent';
  } catch (err) {
    await deps.repo.releaseDigest(today).catch(() => {});
    throw err;
  }
}

type Stats = Awaited<ReturnType<ConsoleRepo['digestStats']>>['agents'];
type Open = Awaited<ReturnType<ConsoleRepo['today']>>;

export function digestText(day: string, active: Stats, open: Open, baseUrl: string, money?: DigestMoney): string {
  const lines = [`Yesterday (${day}):`, ''];
  if (!active.length) lines.push('No agent activity.');
  for (const a of active) {
    lines.push(`${a.persona ?? a.agentSlug} (${a.clientSlug}.${a.agentSlug}): ${a.conversations} conversation(s), ${a.inbound} in / ${a.outbound} out`);
    const extra = [a.escalations && `${a.escalations} escalated`, a.approvals && `${a.approvals} approval(s) asked`, a.learned && `${a.learned} thing(s) learned`, a.flags && `${a.flags} flagged`].filter(Boolean);
    if (extra.length) lines.push(`  ${extra.join(', ')}`);
  }
  const attention = [
    ...open.approvals.map((x) => `- Waiting for approval ${x.code} (${x.clientSlug}): ${x.summary}`),
    ...open.flags.map((x) => `- Open flag (${x.clientSlug}): ${x.note}`),
    ...open.problems.map((x) => `- ${x.action === 'escalation_undelivered' ? "Escalation couldn't be delivered" : 'Message not answered (agent not live)'} (${x.clientSlug})`),
  ];
  if (attention.length) lines.push('', 'Needs attention:', ...attention);
  if (money) {
    lines.push('', `Spent yesterday: $${money.spent.toFixed(2)} CAD (Claude and texts).`);
    for (const b of money.below) lines.push(`- ${b.name} is on track for a ${Math.round(b.margin * 100)}% margin this month (target ${Math.round(b.target * 100)}%).`);
  }
  lines.push('', `Open the console: ${baseUrl}/console`);
  return lines.join('\n');
}

// Brings in what Twilio actually charged each client, day by day, from the usage records
// of the client's own subaccount. Runs from the sweeper a few times a day; re-reading the
// last few days picks up late adjustments.
import twilio from 'twilio';
import type { CostsRepo } from './repo.js';

export const TWILIO_CATEGORIES = ['totalprice', 'sms', 'phonenumbers'] as const;

export interface UsageRecord { day: string; category: string; usd: number; quantity: number | null }
/** Daily usage records of one account (null = the parent account on its own). */
export type FetchUsage = (account: string | null, from: Date, to: Date) => Promise<UsageRecord[]>;

export function twilioUsageFetcher(parentSid: string, authToken: string): FetchUsage {
  return async (account, from, to) => {
    const client = twilio(parentSid, authToken, { accountSid: account ?? parentSid });
    const out: UsageRecord[] = [];
    for (const category of TWILIO_CATEGORIES) {
      const recs = await client.usage.records.daily.list({ category, startDate: from, endDate: to, includeSubaccounts: false, pageSize: 100 });
      for (const r of recs) {
        out.push({ day: new Date(r.startDate).toISOString().slice(0, 10), category, usd: Number(r.price ?? 0), quantity: r.count == null ? null : Number(r.count) });
      }
    }
    return out;
  };
}

/**
 * Syncs the last `days` days for every client. The parent account's usage is only
 * attributed when exactly one client sends from it; otherwise it can't be split, so it's skipped.
 */
export async function syncTwilioUsage(
  deps: { repo: Pick<CostsRepo, 'twilioAccounts' | 'upsertProviderCost'>; fetch: FetchUsage; now?: () => Date },
  days = 4,
): Promise<{ accounts: number; rows: number; skipped: string[] }> {
  const now = deps.now ? deps.now() : new Date();
  const from = new Date(now.getTime() - days * 86_400_000);
  const accounts = await deps.repo.twilioAccounts();
  const parentUsers = new Set(accounts.filter((a) => !a.account).map((a) => a.clientId));
  // One subaccount belongs to one client; a subaccount listed for two clients is skipped too.
  const owners = new Map<string, Set<string>>();
  for (const a of accounts) if (a.account) owners.set(a.account, (owners.get(a.account) ?? new Set()).add(a.clientId));
  const jobs: { clientId: string; account: string | null }[] = [];
  const skipped: string[] = [];
  for (const [account, ids] of owners) {
    if (ids.size === 1) jobs.push({ clientId: [...ids][0]!, account });
    else skipped.push(account);
  }
  if (parentUsers.size === 1) jobs.push({ clientId: [...parentUsers][0]!, account: null });
  else if (parentUsers.size > 1) skipped.push('parent');

  let rows = 0;
  for (const j of jobs) {
    const recs = await deps.fetch(j.account, from, now);
    for (const r of recs) {
      await deps.repo.upsertProviderCost({ clientId: j.clientId, day: r.day, provider: 'twilio', category: r.category, usd: r.usd, quantity: r.quantity });
      rows++;
    }
  }
  return { accounts: jobs.length, rows, skipped };
}

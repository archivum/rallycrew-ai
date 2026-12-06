// Cost data: loads the rows computeCosts needs, and the writes behind `npm run costs`
// and the nightly Twilio sync. Every per-client row carries client_id.
import type pg from 'pg';
import { SMS_PRICES, SMS_SEGMENTS_SQL } from './prices.js';
import type { CostRows } from './model.js';

export const COST_TZ = 'America/Toronto';
export const DEFAULT_USD_CAD = 1.38;
const SCOPE = (col: string, n: number) => `($${n}::uuid[] IS NULL OR ${col} = ANY($${n}::uuid[]))`;
const num = (v: unknown) => Number(v ?? 0);
const isoDay = (d: Date | string) => (typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

export interface FeeRow { clientId: string; amount: number; currency: 'CAD' | 'USD'; startsOn: string }

export function createCostsRepo(pool: pg.Pool) {
  return {
    /** Everything computeCosts needs for [from, to), for the given clients (null = all). */
    async rows(from: Date, to: Date, clientIds: string[] | null): Promise<CostRows> {
      const [claude, sms, actual, numbers, fixed, active] = await Promise.all([
        pool.query(
          `SELECT client_id, agent_id, to_char(created_at AT TIME ZONE $4, 'YYYY-MM-DD') AS day, sum(cost_usd) AS usd
             FROM usage_events WHERE created_at >= $1 AND created_at < $2 AND ${SCOPE('client_id', 3)} GROUP BY 1, 2, 3`,
          [from, to, clientIds, COST_TZ],
        ),
        // Demo history (provider ids starting demo-) never went through Twilio.
        pool.query(
          `SELECT m.client_id, ch.agent_id, to_char(m.created_at AT TIME ZONE $4, 'YYYY-MM-DD') AS day,
                  sum(${SMS_SEGMENTS_SQL('m.body')} * CASE WHEN m.direction = 'out' THEN $5::numeric ELSE $6::numeric END) AS usd
             FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN channels ch ON ch.id = c.channel_id
            WHERE ch.type IN ('sms', 'whatsapp') AND m.created_at >= $1 AND m.created_at < $2 AND ${SCOPE('m.client_id', 3)}
              AND coalesce(m.provider_message_id, '') NOT LIKE 'demo-%'
            GROUP BY 1, 2, 3`,
          [from, to, clientIds, COST_TZ, SMS_PRICES.outPerSegment, SMS_PRICES.inPerSegment],
        ),
        pool.query(
          `SELECT client_id, to_char(day, 'YYYY-MM-DD') AS day, category, amount_usd FROM provider_costs
            WHERE provider = 'twilio' AND day >= ($1 AT TIME ZONE $4)::date AND day < ($2 AT TIME ZONE $4)::date + 1 AND ${SCOPE('client_id', 3)}`,
          [from, to, clientIds, COST_TZ],
        ),
        pool.query(
          `SELECT ch.client_id, ch.agent_id, count(DISTINCT ch.address) AS n FROM channels ch JOIN agents a ON a.id = ch.agent_id
            WHERE ch.type IN ('sms', 'whatsapp') AND a.status <> 'archived' AND ${SCOPE('ch.client_id', 1)} GROUP BY 1, 2`,
          [clientIds],
        ),
        pool.query(
          `SELECT coalesce(sum(monthly_usd), 0) AS usd FROM platform_costs WHERE starts_on <= ($1 AT TIME ZONE $2)::date AND (ends_on IS NULL OR ends_on > ($1 AT TIME ZONE $2)::date)`,
          [new Date(to.getTime() - 1), COST_TZ],
        ),
        pool.query(`SELECT id FROM clients WHERE status = 'active'`),
      ]);
      return {
        from, to,
        claude: claude.rows.map((r) => ({ clientId: r.client_id, agentId: r.agent_id, day: r.day, usd: num(r.usd) })),
        smsEstimate: sms.rows.map((r) => ({ clientId: r.client_id, agentId: r.agent_id, day: r.day, usd: num(r.usd) })),
        twilioActual: actual.rows.map((r) => ({ clientId: r.client_id, day: r.day, category: r.category, usd: num(r.amount_usd) })),
        numbers: numbers.rows.map((r) => ({ clientId: r.client_id, agentId: r.agent_id, count: num(r.n) })),
        fixedMonthlyUsd: num(fixed.rows[0]?.usd),
        activeClientIds: active.rows.map((r) => r.id),
      };
    },

    /** Each client's fee in effect on `day`. */
    async fees(day: Date): Promise<Map<string, FeeRow>> {
      const { rows } = await pool.query(
        `SELECT DISTINCT ON (client_id) client_id, monthly_amount, currency, starts_on FROM client_fees
          WHERE starts_on <= ($1 AT TIME ZONE $2)::date ORDER BY client_id, starts_on DESC, created_at DESC`,
        [day, COST_TZ],
      );
      return new Map(rows.map((r) => [r.client_id, { clientId: r.client_id, amount: num(r.monthly_amount), currency: r.currency, startsOn: isoDay(r.starts_on) }]));
    },

    async usdCad(): Promise<number> {
      const { rows } = await pool.query(`SELECT value FROM settings WHERE key = 'usd_cad'`);
      const v = Number(rows[0]?.value);
      return v > 0 ? v : DEFAULT_USD_CAD;
    },

    async setUsdCad(rate: number) {
      await pool.query(`INSERT INTO settings (key, value) VALUES ('usd_cad', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(rate)]);
    },

    async setFee(clientSlug: string, amount: number, currency: 'CAD' | 'USD', startsOn: string | null): Promise<boolean> {
      const { rowCount } = await pool.query(
        `INSERT INTO client_fees (client_id, monthly_amount, currency, starts_on)
         SELECT id, $2, $3, coalesce($4::date, (now() AT TIME ZONE $5)::date) FROM clients WHERE slug = $1`,
        [clientSlug, amount, currency, startsOn, COST_TZ],
      );
      return rowCount === 1;
    },

    async setTargetMargin(clientSlug: string, margin: number): Promise<boolean> {
      const { rowCount } = await pool.query(`UPDATE clients SET target_margin = $2 WHERE slug = $1`, [clientSlug, margin]);
      return rowCount === 1;
    },

    async feeHistory(clientSlug: string) {
      const { rows } = await pool.query(
        `SELECT f.monthly_amount, f.currency, to_char(f.starts_on, 'YYYY-MM-DD') AS starts_on FROM client_fees f JOIN clients c ON c.id = f.client_id
          WHERE c.slug = $1 ORDER BY f.starts_on DESC, f.created_at DESC`,
        [clientSlug],
      );
      return rows.map((r) => ({ amount: num(r.monthly_amount), currency: r.currency as string, startsOn: r.starts_on as string }));
    },

    async addFixed(name: string, monthlyUsd: number, startsOn: string | null) {
      const { rows } = await pool.query(
        `INSERT INTO platform_costs (name, monthly_usd, starts_on) VALUES ($1, $2, coalesce($3::date, (now() AT TIME ZONE $4)::date)) RETURNING id`,
        [name, monthlyUsd, startsOn, COST_TZ],
      );
      return rows[0].id as string;
    },

    /** Ends a fixed cost (by id or exact name) from a day on. */
    async endFixed(idOrName: string, endsOn: string | null): Promise<number> {
      const { rowCount } = await pool.query(
        `UPDATE platform_costs SET ends_on = coalesce($2::date, (now() AT TIME ZONE $3)::date)
          WHERE ends_on IS NULL AND (id::text = $1 OR name = $1)`,
        [idOrName, endsOn, COST_TZ],
      );
      return rowCount ?? 0;
    },

    async listFixed() {
      const { rows } = await pool.query(
        `SELECT id, name, monthly_usd, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on FROM platform_costs ORDER BY ends_on NULLS FIRST, starts_on`,
      );
      return rows.map((r) => ({ id: r.id as string, name: r.name as string, monthlyUsd: num(r.monthly_usd), startsOn: r.starts_on as string, endsOn: r.ends_on as string | null }));
    },

    /** Twilio accounts to read usage from: each client's subaccount(s), or null for the parent account. */
    async twilioAccounts(): Promise<{ clientId: string; account: string | null }[]> {
      const { rows } = await pool.query(
        `SELECT DISTINCT client_id, provider_ref FROM channels WHERE provider = 'twilio' AND type IN ('sms', 'whatsapp')`,
      );
      return rows.map((r) => ({ clientId: r.client_id, account: r.provider_ref }));
    },

    async upsertProviderCost(c: { clientId: string; day: string; provider: string; category: string; usd: number; quantity: number | null }) {
      await pool.query(
        `INSERT INTO provider_costs (client_id, day, provider, category, amount_usd, quantity) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (client_id, day, provider, category) DO UPDATE SET amount_usd = EXCLUDED.amount_usd, quantity = EXCLUDED.quantity, updated_at = now()`,
        [c.clientId, c.day, c.provider, c.category, c.usd, c.quantity],
      );
    },

    /** Claude calls per agent in a window: count and tokens, for the agent page. */
    async claudeCalls(agentId: string, from: Date) {
      const { rows } = await pool.query(
        `SELECT count(*) AS calls, coalesce(sum(input_tokens + cache_write_tokens + cache_read_tokens), 0) AS input, coalesce(sum(output_tokens), 0) AS output
           FROM usage_events WHERE agent_id = $1 AND created_at >= $2`,
        [agentId, from],
      );
      return { calls: num(rows[0]?.calls), inputTokens: num(rows[0]?.input), outputTokens: num(rows[0]?.output) };
    },
  };
}

export type CostsRepo = ReturnType<typeof createCostsRepo>;

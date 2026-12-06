// Playbooks: Rally Crew's own processes (onboarding first), step by step, edited in the console.
// Platform-wide, so nothing here is scoped to a client. Every change is logged in playbook_changes.
import type pg from 'pg';

export const PLAYBOOKS = [{ slug: 'onboarding', title: 'Onboarding', blurb: 'From the first call to a live agent, and the two weeks after. Every new client goes through these steps, top to bottom.' }] as const;
export const ACTORS = { rally_crew: 'Rally Crew', client: 'Client', agent: 'Agent', platform: 'Automatic' } as const;
export type Actor = keyof typeof ACTORS;

export interface PlaybookStep {
  id: string; playbook: string; position: number; phase: string; title: string; actor: Actor;
  timing: string; body: string; updatedAt: Date; updatedBy: string | null;
}
export interface PlaybookChange { id: string; stepId: string | null; action: 'added' | 'edited' | 'moved' | 'deleted'; title: string; by: string; at: Date }
export type StepFields = Pick<PlaybookStep, 'phase' | 'title' | 'actor' | 'timing' | 'body'>;

const LIMITS = { phase: 80, title: 120, timing: 40, body: 4000 };

/** Cleans a submitted form, or returns null when a required field is missing. */
export function stepFields(form: Record<string, unknown>): StepFields | null {
  const s = (k: keyof typeof LIMITS) => String(form[k] ?? '').replace(/\r\n/g, '\n').trim().slice(0, LIMITS[k]);
  const actor = String(form.actor ?? '') as Actor;
  const f = { phase: s('phase'), title: s('title'), timing: s('timing'), body: s('body'), actor };
  return f.phase && f.title && actor in ACTORS ? f : null;
}

const COLS = `id, playbook, position, phase, title, actor, timing, body, updated_at, updated_by`;
type Row = { id: string; playbook: string; position: number; phase: string; title: string; actor: Actor; timing: string; body: string; updated_at: Date; updated_by: string | null };
const toStep = (r: Row): PlaybookStep => ({
  id: r.id, playbook: r.playbook, position: r.position, phase: r.phase, title: r.title, actor: r.actor, timing: r.timing, body: r.body, updatedAt: r.updated_at, updatedBy: r.updated_by,
});
const snapshot = (s: StepFields & { position?: number }) => ({ phase: s.phase, title: s.title, actor: s.actor, timing: s.timing, body: s.body, ...(s.position ? { position: s.position } : {}) });
const UUID = /^[0-9a-f-]{36}$/i;

export function createPlaybookRepo(pool: pg.Pool) {
  /** Runs fn in a transaction that also writes one change row. */
  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }
  const log = (c: pg.PoolClient, playbook: string, stepId: string | null, action: PlaybookChange['action'], title: string, by: string, before: unknown, after: unknown) =>
    c.query(`INSERT INTO playbook_changes (playbook, step_id, action, title, by_email, before, after) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [playbook, stepId, action, title, by, before, after]);
  const lock = async (c: pg.PoolClient, id: string) => (UUID.test(id) ? (await c.query<Row>(`SELECT ${COLS} FROM playbook_steps WHERE id = $1 FOR UPDATE`, [id])).rows[0] : undefined);

  return {
    async steps(playbook: string): Promise<PlaybookStep[]> {
      const { rows } = await pool.query<Row>(`SELECT ${COLS} FROM playbook_steps WHERE playbook = $1 ORDER BY position, created_at`, [playbook]);
      return rows.map(toStep);
    },

    async changes(playbook: string, limit = 10): Promise<PlaybookChange[]> {
      const { rows } = await pool.query<{ id: string; step_id: string | null; action: PlaybookChange['action']; title: string; by_email: string; created_at: Date }>(
        `SELECT id, step_id, action, title, by_email, created_at FROM playbook_changes WHERE playbook = $1 ORDER BY created_at DESC LIMIT $2`, [playbook, limit],
      );
      return rows.map((r) => ({ id: r.id, stepId: r.step_id, action: r.action, title: r.title, by: r.by_email, at: r.created_at }));
    },

    /** Adds a step after `afterId` (or at the top when it's empty or unknown). Returns the new step's id. */
    async add(playbook: string, afterId: string | null, f: StepFields, by: string): Promise<string> {
      return tx(async (c) => {
        // Serialise edits to one playbook, so concurrent adds can't take the same position.
        await c.query(`SELECT pg_advisory_xact_lock(hashtext('playbook:' || $1))`, [playbook]);
        const after = afterId ? await lock(c, afterId) : undefined;
        const position = after && after.playbook === playbook ? after.position + 1 : 1;
        await c.query(`UPDATE playbook_steps SET position = position + 1 WHERE playbook = $1 AND position >= $2`, [playbook, position]);
        const id = (await c.query<{ id: string }>(
          `INSERT INTO playbook_steps (playbook, position, phase, title, actor, timing, body, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [playbook, position, f.phase, f.title, f.actor, f.timing, f.body, by],
        )).rows[0]!.id;
        await log(c, playbook, id, 'added', f.title, by, null, snapshot({ ...f, position }));
        return id;
      });
    },

    async update(id: string, f: StepFields, by: string): Promise<PlaybookStep | null> {
      return tx(async (c) => {
        const before = await lock(c, id);
        if (!before) return null;
        const { rows } = await c.query<Row>(
          `UPDATE playbook_steps SET phase = $2, title = $3, actor = $4, timing = $5, body = $6, updated_at = now(), updated_by = $7 WHERE id = $1 RETURNING ${COLS}`,
          [id, f.phase, f.title, f.actor, f.timing, f.body, by],
        );
        await log(c, before.playbook, id, 'edited', f.title, by, snapshot(before), snapshot(f));
        return toStep(rows[0]!);
      });
    },

    /** Swaps a step with its neighbour above or below. Returns the step, or null when it doesn't exist. */
    async move(id: string, dir: 'up' | 'down', by: string): Promise<PlaybookStep | null> {
      return tx(async (c) => {
        const step = await lock(c, id);
        if (!step) return null;
        await c.query(`SELECT pg_advisory_xact_lock(hashtext('playbook:' || $1))`, [step.playbook]);
        const other = (await c.query<Row>(
          dir === 'up'
            ? `SELECT ${COLS} FROM playbook_steps WHERE playbook = $1 AND position < $2 ORDER BY position DESC LIMIT 1`
            : `SELECT ${COLS} FROM playbook_steps WHERE playbook = $1 AND position > $2 ORDER BY position LIMIT 1`,
          [step.playbook, step.position],
        )).rows[0];
        if (!other) return toStep(step);
        await c.query(`UPDATE playbook_steps SET position = $2 WHERE id = $1`, [step.id, other.position]);
        await c.query(`UPDATE playbook_steps SET position = $2 WHERE id = $1`, [other.id, step.position]);
        await log(c, step.playbook, id, 'moved', step.title, by, { position: step.position }, { position: other.position });
        return toStep(step);
      });
    },

    async remove(id: string, by: string): Promise<PlaybookStep | null> {
      return tx(async (c) => {
        const step = await lock(c, id);
        if (!step) return null;
        await c.query(`DELETE FROM playbook_steps WHERE id = $1`, [id]);
        // The full step is kept in the log, so a deleted step can be put back by hand.
        await log(c, step.playbook, id, 'deleted', step.title, by, snapshot({ ...step, position: step.position }), null);
        return toStep(step);
      });
    },
  };
}
export type PlaybookRepo = ReturnType<typeof createPlaybookRepo>;

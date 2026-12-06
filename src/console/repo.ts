// Console reads. Every query takes a scope: operators see every client, a client user
// only their own. Read-mostly: feedback is the only write.
import type pg from 'pg';

/** null = every client (operators). */
export type Scope = { clientIds: string[] | null };

export interface InboxRow {
  key: string;
  clientId: string;
  clientSlug: string;
  agentSlug: string;
  persona: string | null;
  personName: string | null;
  roles: string | null;
  counterpart: string;
  channels: string[];
  firstConversationId: string;
  lastAt: Date;
  lastBody: string | null;
  lastDirection: 'in' | 'out' | null;
  escalations: number;
  pending: number;
  held: number;
  observed: number;
  flags: number;
  learned: number;
}

export interface TimelineMessage {
  kind: 'message';
  id: string;
  at: Date;
  direction: 'in' | 'out';
  channel: string;
  conversationId: string;
  /** Email only. */
  subject: string | null;
  fromName: string | null;
  body: string;
  attachments: { id: string; filename: string; size: number }[];
  feedback: { kind: 'flag' | 'teach'; note: string; author: string; status: string }[];
}
export interface TimelineEvent { kind: 'event'; at: Date; action: string; detail: Record<string, unknown>; channel: string | null }
export interface TimelineUpdate { kind: 'update'; at: Date; updateKind: string; payload: Record<string, unknown>; status: string }
export type TimelineItem = TimelineMessage | TimelineEvent | TimelineUpdate;

export interface Timeline {
  clientId: string;
  agentId: string;
  clientSlug: string;
  agentSlug: string;
  persona: string | null;
  timezone: string;
  personName: string | null;
  roles: string | null;
  counterparts: string[];
  phone: string | null;
  emails: string[];
  /** This person's conversations with the agent, one per channel. */
  threads: { conversationId: string; channel: string; counterpart: string }[];
  items: TimelineItem[];
}

export interface TodayData {
  approvals: { clientSlug: string; code: string; summary: string; createdAt: Date; expiresAt: Date; conversationId: string | null }[];
  sessions: { clientSlug: string; address: string; status: string; startedAt: Date; total: number; covered: number; required: number; requiredCovered: number; staged: number }[];
  flags: { id: string; clientSlug: string; note: string; author: string; createdAt: Date; messageBody: string | null; conversationId: string | null }[];
  problems: { clientSlug: string; action: string; detail: Record<string, unknown>; createdAt: Date; conversationId: string | null }[];
}

export interface DigestStats {
  agents: { clientSlug: string; agentSlug: string; persona: string | null; conversations: number; inbound: number; outbound: number; escalations: number; approvals: number; learned: number; flags: number }[];
}

export interface ClientSummary {
  id: string;
  slug: string;
  name: string;
  status: string;
  timezone: string;
  targetMargin: number;
  agents: { id: string; slug: string; persona: string | null }[];
  lastActivity: Date | null;
  pending: number;
  flags: number;
  escalations: number;
  problems: number;
  onboarding: number;
}

export interface AgentCard {
  id: string;
  slug: string;
  template: string;
  status: string;
  persona: string | null;
  hasPhoto: boolean;
  channels: { type: string; address: string }[];
  conversations30d: number;
}

export interface PersonRow { name: string | null; phone: string | null; email: string | null; roles: string[] }

export interface AgentDetail extends AgentCard {
  clientId: string;
  config: Record<string, unknown>;
  knowledge: string;
  version: number;
  versions: { version: number; changedBy: string | null; note: string | null; at: Date; knowledge: string }[];
  updates: { kind: string; payload: Record<string, unknown>; status: string; proposedBy: string; at: Date }[];
  learnedByWeek: { week: string; n: number }[];
  stats: { conversations: number; inbound: number; outbound: number; escalations: number; approvals: number; flags: number };
}

export interface Kpis { clients: number; agents: number; liveAgents: number; conversations: number; messages: number; escalations: number }

const SCOPE_SQL = (col: string, n: number) => `($${n}::uuid[] IS NULL OR ${col} = ANY($${n}::uuid[]))`;

/** Conversations with this person (all their channels) for the same agent, or just the one for strangers. */
const PERSON_CONVS = `
  WITH me AS (SELECT id, client_id, agent_id, counterpart FROM conversations WHERE id = $1),
  person AS (
    SELECT p.id, p.name, p.phone, array_append(p.other_emails, lower(p.email)) AS emails FROM people p
      JOIN client_people cp ON cp.person_id = p.id, me
     WHERE cp.client_id = me.client_id AND (p.phone = me.counterpart OR lower(p.email) = lower(me.counterpart) OR lower(me.counterpart) = ANY(p.other_emails))
     LIMIT 1),
  convs AS (
    SELECT c.id, c.counterpart, ch.type FROM conversations c JOIN channels ch ON ch.id = c.channel_id, me
     WHERE c.client_id = me.client_id AND c.agent_id = me.agent_id
       AND (c.id = me.id OR EXISTS (SELECT 1 FROM person WHERE c.counterpart = person.phone OR lower(c.counterpart) = ANY(person.emails))))`;

/** Event types worth showing in a timeline (send_message duplicates the message itself). */
export const TIMELINE_ACTIONS = [
  'escalate_to_owner', 'escalation_undelivered', 'request_approval', 'approval_decided', 'approval_edited', 'approval_expired',
  'inbound_held', 'message_deferred', 'email_observed', 'draft_superseded', 'onboarding_submitted', 'no_reply',
];

const n = (v: unknown) => Number(v ?? 0);

export function createPgConsoleRepo(pool: pg.Pool) {
  return {
    async consoleUser(email: string): Promise<{ role: 'operator' | 'client'; clientId: string | null; clientName?: string | null; clientSlug?: string | null } | null> {
      const { rows } = await pool.query(
        `SELECT u.role, u.client_id, COALESCE(cl.display_name, cl.legal_name) AS client_name, cl.slug AS client_slug
           FROM console_users u LEFT JOIN clients cl ON cl.id = u.client_id WHERE u.email = lower($1)`,
        [email],
      );
      return rows[0] ? { role: rows[0].role, clientId: rows[0].client_id, clientName: rows[0].client_name, clientSlug: rows[0].client_slug } : null;
    },

    async listConsoleUsers(): Promise<{ email: string; role: string; clientSlug: string | null; createdAt: Date }[]> {
      const { rows } = await pool.query(
        `SELECT u.email, u.role, cl.slug, u.created_at FROM console_users u LEFT JOIN clients cl ON cl.id = u.client_id ORDER BY u.role DESC, cl.slug NULLS FIRST, u.email`,
      );
      return rows.map((r) => ({ email: r.email, role: r.role, clientSlug: r.slug, createdAt: r.created_at }));
    },

    /** Gives an email console access: an operator (every client) or a client user (one client). */
    async upsertConsoleUser(email: string, clientSlug: string | null): Promise<'ok' | 'no-client'> {
      let clientId: string | null = null;
      if (clientSlug) {
        const { rows } = await pool.query(`SELECT id FROM clients WHERE slug = $1`, [clientSlug]);
        if (!rows[0]) return 'no-client';
        clientId = rows[0].id;
      }
      await pool.query(
        `INSERT INTO console_users (email, role, client_id) VALUES (lower($1), $2, $3)
         ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, client_id = EXCLUDED.client_id`,
        [email, clientId ? 'client' : 'operator', clientId],
      );
      return 'ok';
    },

    async removeConsoleUser(email: string): Promise<boolean> {
      const { rowCount } = await pool.query(`DELETE FROM console_users WHERE email = lower($1)`, [email]);
      return (rowCount ?? 0) > 0;
    },

    async ensureOperator(email: string) {
      await pool.query(`INSERT INTO console_users (email, role) VALUES (lower($1), 'operator') ON CONFLICT (email) DO NOTHING`, [email]);
    },

    async createLogin(tokenHash: string, email: string, expiresAt: Date) {
      await pool.query(`INSERT INTO console_logins (token_hash, email, expires_at) VALUES ($1, lower($2), $3)`, [tokenHash, email, expiresAt]);
    },

    /** Marks the link used and returns its email, once, if it hasn't expired. */
    async consumeLogin(tokenHash: string, now: Date): Promise<string | null> {
      const { rows } = await pool.query(
        `UPDATE console_logins SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING email`,
        [tokenHash, now],
      );
      return rows[0]?.email ?? null;
    },

    async inbox(scope: Scope, limit = 60): Promise<InboxRow[]> {
      const { rows } = await pool.query(
        `WITH conv AS (
           SELECT c.id, c.client_id, c.agent_id, c.counterpart, ch.type AS channel, c.last_message_at,
                  (SELECT p.id FROM people p JOIN client_people cp ON cp.person_id = p.id AND cp.client_id = c.client_id
                    WHERE p.phone = c.counterpart OR lower(p.email) = lower(c.counterpart) OR lower(c.counterpart) = ANY(p.other_emails) LIMIT 1) AS person_id
             FROM conversations c JOIN channels ch ON ch.id = c.channel_id
            WHERE ${SCOPE_SQL('c.client_id', 1)}
         ), grp AS (
           SELECT client_id, agent_id, coalesce(person_id::text, id::text) AS key, person_id,
                  array_agg(id ORDER BY last_message_at DESC) AS conv_ids, array_agg(DISTINCT channel) AS channels,
                  array_agg(counterpart) AS counterparts, max(last_message_at) AS last_at
             FROM conv GROUP BY client_id, agent_id, coalesce(person_id::text, id::text), person_id
         )
         SELECT g.key, g.client_id, cl.slug AS client_slug, a.slug AS agent_slug, a.config->>'persona_name' AS persona,
                p.name AS person_name, g.counterparts[1] AS counterpart, g.channels, g.conv_ids[1] AS first_conv, g.last_at,
                (SELECT string_agg(DISTINCT cp.role, ', ') FROM client_people cp WHERE cp.client_id = g.client_id AND cp.person_id = g.person_id) AS roles,
                lm.body AS last_body, lm.direction AS last_dir,
                (SELECT count(*) FROM audit_log al WHERE al.conversation_id = ANY(g.conv_ids) AND al.action = 'escalate_to_owner' AND al.created_at > now() - interval '7 days') AS escalations,
                (SELECT count(*) FROM approvals ap WHERE ap.conversation_id = ANY(g.conv_ids) AND ap.status = 'pending') AS pending,
                (SELECT count(*) FROM audit_log al WHERE al.conversation_id = ANY(g.conv_ids) AND al.action = 'inbound_held' AND al.created_at > now() - interval '7 days') AS held,
                (SELECT count(*) FROM audit_log al WHERE al.conversation_id = ANY(g.conv_ids) AND al.action = 'email_observed') AS observed,
                (SELECT count(*) FROM feedback f JOIN messages m ON m.id = f.message_id WHERE m.conversation_id = ANY(g.conv_ids) AND f.kind = 'flag' AND f.status = 'open') AS flags,
                (SELECT count(*) FROM agent_updates u WHERE u.client_id = g.client_id AND u.agent_id = g.agent_id AND lower(u.proposed_by) = ANY(SELECT lower(x) FROM unnest(g.counterparts) x)) AS learned
           FROM grp g JOIN clients cl ON cl.id = g.client_id JOIN agents a ON a.id = g.agent_id
           LEFT JOIN people p ON p.id = g.person_id
           LEFT JOIN LATERAL (SELECT body, direction FROM messages WHERE conversation_id = ANY(g.conv_ids) ORDER BY created_at DESC, id DESC LIMIT 1) lm ON true
          ORDER BY g.last_at DESC LIMIT $2`,
        [scope.clientIds, limit],
      );
      return rows.map((r) => ({
        key: r.key, clientId: r.client_id, clientSlug: r.client_slug, agentSlug: r.agent_slug, persona: r.persona,
        personName: r.person_name, roles: r.roles, counterpart: r.counterpart, channels: r.channels, firstConversationId: r.first_conv,
        lastAt: r.last_at, lastBody: r.last_body, lastDirection: r.last_dir,
        escalations: n(r.escalations), pending: n(r.pending), held: n(r.held), observed: n(r.observed), flags: n(r.flags), learned: n(r.learned),
      }));
    },

    async timeline(scope: Scope, conversationId: string, limit = 200): Promise<Timeline | null> {
      if (!/^[0-9a-f-]{36}$/i.test(conversationId)) return null;
      const head = await pool.query(
        `${PERSON_CONVS}
         SELECT me.client_id, me.agent_id, cl.slug AS client_slug, cl.timezone, a.slug AS agent_slug, a.config->>'persona_name' AS persona,
                (SELECT name FROM person) AS person_name,
                (SELECT string_agg(DISTINCT cp.role, ', ') FROM client_people cp, person WHERE cp.client_id = me.client_id AND cp.person_id = person.id) AS roles,
                (SELECT array_agg(id) FROM convs) AS conv_ids, (SELECT array_agg(DISTINCT counterpart) FROM convs) AS counterparts,
                (SELECT phone FROM person) AS phone, (SELECT array_remove(emails, NULL) FROM person) AS emails,
                (SELECT json_agg(json_build_object('conversationId', id, 'channel', type, 'counterpart', counterpart)) FROM convs) AS threads
           FROM me JOIN clients cl ON cl.id = me.client_id JOIN agents a ON a.id = me.agent_id
          WHERE ${SCOPE_SQL('me.client_id', 2)}`,
        [conversationId, scope.clientIds],
      );
      const h = head.rows[0];
      if (!h) return null;
      const [msgs, events, updates] = await Promise.all([
        pool.query(
          `SELECT * FROM (
             SELECT m.id, m.direction, m.body, m.created_at, ch.type AS channel, m.conversation_id, m.metadata->>'subject' AS subject, m.metadata->>'from_name' AS from_name,
                    COALESCE((SELECT json_agg(json_build_object('id', at.id, 'filename', at.filename, 'size', at.size_bytes) ORDER BY at.created_at) FROM attachments at WHERE at.message_id = m.id), '[]') AS attachments,
                    COALESCE((SELECT json_agg(json_build_object('kind', f.kind, 'note', f.note, 'author', f.author, 'status', f.status) ORDER BY f.created_at) FROM feedback f WHERE f.message_id = m.id), '[]') AS feedback
               FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN channels ch ON ch.id = c.channel_id
              WHERE m.client_id = $2 AND m.conversation_id = ANY($1::uuid[])
              ORDER BY m.created_at DESC, m.id DESC LIMIT $3) x ORDER BY created_at, id`,
          [h.conv_ids, h.client_id, limit],
        ),
        pool.query(
          `SELECT action, detail, created_at, conversation_id FROM audit_log
            WHERE client_id = $2 AND conversation_id = ANY($1::uuid[]) AND action = ANY($3::text[])
            ORDER BY created_at DESC LIMIT $4`,
          [h.conv_ids, h.client_id, TIMELINE_ACTIONS, limit],
        ),
        pool.query(
          `SELECT kind, payload, status, created_at FROM agent_updates
            WHERE client_id = $1 AND agent_id = $2 AND lower(proposed_by) = ANY(SELECT lower(x) FROM unnest($3::text[]) x)
            ORDER BY created_at DESC LIMIT $4`,
          [h.client_id, h.agent_id, h.counterparts, limit],
        ),
      ]);
      const threads: Timeline['threads'] = h.threads ?? [];
      const channelOf = new Map(threads.map((t) => [t.conversationId, t.channel]));
      const items: TimelineItem[] = [
        ...msgs.rows.map((m): TimelineMessage => ({
          kind: 'message', id: m.id, at: m.created_at, direction: m.direction, channel: m.channel, conversationId: m.conversation_id,
          subject: m.subject, fromName: m.from_name, body: m.body, attachments: m.attachments, feedback: m.feedback,
        })),
        ...events.rows.map((e): TimelineEvent => ({ kind: 'event', at: e.created_at, action: e.action, detail: e.detail, channel: channelOf.get(e.conversation_id) ?? null })),
        ...updates.rows.map((u): TimelineUpdate => ({ kind: 'update', at: u.created_at, updateKind: u.kind, payload: u.payload, status: u.status })),
      ].sort((a, b) => a.at.getTime() - b.at.getTime());
      return {
        clientId: h.client_id, agentId: h.agent_id, clientSlug: h.client_slug, agentSlug: h.agent_slug, persona: h.persona, timezone: h.timezone,
        personName: h.person_name, roles: h.roles, counterparts: h.counterparts ?? [], phone: h.phone, emails: h.emails ?? [], threads, items,
      };
    },

    /** Every client in scope with what needs attention, for the overview and the clients list. */
    async clientList(scope: Scope): Promise<ClientSummary[]> {
      const { rows } = await pool.query(
        `SELECT cl.id, cl.slug, COALESCE(cl.display_name, cl.legal_name) AS name, cl.status, cl.timezone, cl.target_margin,
                COALESCE((SELECT json_agg(json_build_object('id', a.id, 'slug', a.slug, 'persona', a.config->>'persona_name') ORDER BY a.slug)
                            FROM agents a WHERE a.client_id = cl.id AND a.status <> 'archived'), '[]') AS agents,
                (SELECT max(c.last_message_at) FROM conversations c WHERE c.client_id = cl.id) AS last_activity,
                (SELECT count(*) FROM approvals ap WHERE ap.client_id = cl.id AND ap.status = 'pending') AS pending,
                (SELECT count(*) FROM feedback f WHERE f.client_id = cl.id AND f.kind = 'flag' AND f.status = 'open') AS flags,
                (SELECT count(*) FROM audit_log al WHERE al.client_id = cl.id AND al.action = 'escalate_to_owner' AND al.created_at > now() - interval '48 hours') AS escalations,
                (SELECT count(*) FROM audit_log al WHERE al.client_id = cl.id AND al.action IN ('escalation_undelivered', 'inbound_held') AND al.created_at > now() - interval '3 days') AS problems,
                (SELECT count(*) FROM onboarding_sessions s WHERE s.client_id = cl.id AND s.status = 'active') AS onboarding
           FROM clients cl WHERE ${SCOPE_SQL('cl.id', 1)} AND cl.status <> 'archived'
          ORDER BY cl.slug`,
        [scope.clientIds],
      );
      return rows.map((r) => ({
        id: r.id, slug: r.slug, name: r.name, status: r.status, timezone: r.timezone, targetMargin: Number(r.target_margin ?? 0.8), agents: r.agents,
        lastActivity: r.last_activity, pending: n(r.pending), flags: n(r.flags), escalations: n(r.escalations), problems: n(r.problems), onboarding: n(r.onboarding),
      }));
    },

    async clientBySlug(scope: Scope, slug: string): Promise<ClientSummary | null> {
      return (await this.clientList(scope)).find((c) => c.slug === slug) ?? null;
    },

    async agentCards(clientId: string): Promise<AgentCard[]> {
      const { rows } = await pool.query(
        `SELECT a.id, a.slug, a.template, a.status, a.config->>'persona_name' AS persona,
                EXISTS (SELECT 1 FROM agent_assets x WHERE x.agent_id = a.id AND x.kind = 'avatar') AS has_photo,
                COALESCE((SELECT json_agg(json_build_object('type', ch.type, 'address', ch.address) ORDER BY ch.type) FROM channels ch WHERE ch.agent_id = a.id), '[]') AS channels,
                (SELECT count(DISTINCT m.conversation_id) FROM messages m JOIN conversations c ON c.id = m.conversation_id
                  WHERE c.agent_id = a.id AND m.created_at > now() - interval '30 days') AS conv30
           FROM agents a WHERE a.client_id = $1 AND a.status <> 'archived' ORDER BY a.slug`,
        [clientId],
      );
      return rows.map((r) => ({ id: r.id, slug: r.slug, template: r.template, status: r.status, persona: r.persona, hasPhoto: r.has_photo, channels: r.channels, conversations30d: n(r.conv30) }));
    },

    async people(clientId: string): Promise<PersonRow[]> {
      const { rows } = await pool.query(
        `SELECT p.name, p.phone, p.email, array_agg(cp.role ORDER BY cp.role) AS roles FROM client_people cp JOIN people p ON p.id = cp.person_id
          WHERE cp.client_id = $1 GROUP BY p.id, p.name, p.phone, p.email
          ORDER BY bool_or(cp.role IN ('owner', 'approver', 'staff')) DESC, p.name NULLS LAST`,
        [clientId],
      );
      return rows.map((r) => ({ name: r.name, phone: r.phone, email: r.email, roles: r.roles }));
    },

    async agentDetail(clientId: string, agentSlug: string): Promise<AgentDetail | null> {
      const card = (await this.agentCards(clientId)).find((a) => a.slug === agentSlug);
      if (!card) return null;
      const [agent, versions, updates, weeks, stats] = await Promise.all([
        pool.query(`SELECT config, knowledge FROM agents WHERE id = $1 AND client_id = $2`, [card.id, clientId]),
        pool.query(`SELECT version, changed_by, note, created_at, knowledge FROM agent_versions WHERE agent_id = $1 AND client_id = $2 ORDER BY version DESC LIMIT 30`, [card.id, clientId]),
        pool.query(`SELECT kind, payload, status, proposed_by, created_at FROM agent_updates WHERE agent_id = $1 AND client_id = $2 ORDER BY created_at DESC LIMIT 30`, [card.id, clientId]),
        pool.query(
          `SELECT to_char(date_trunc('week', coalesce(decided_at, created_at)), 'YYYY-MM-DD') AS week, count(*) AS n FROM agent_updates
            WHERE agent_id = $1 AND client_id = $2 AND status = 'applied' AND coalesce(decided_at, created_at) > now() - interval '8 weeks' GROUP BY 1 ORDER BY 1`,
          [card.id, clientId],
        ),
        pool.query(
          `SELECT (SELECT count(DISTINCT m.conversation_id) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.agent_id = $1 AND m.created_at > now() - interval '30 days') AS conversations,
                  (SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.agent_id = $1 AND m.direction = 'in' AND m.created_at > now() - interval '30 days') AS inbound,
                  (SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.agent_id = $1 AND m.direction = 'out' AND m.created_at > now() - interval '30 days') AS outbound,
                  (SELECT count(*) FROM audit_log WHERE agent_id = $1 AND action = 'escalate_to_owner' AND created_at > now() - interval '30 days') AS escalations,
                  (SELECT count(*) FROM approvals WHERE agent_id = $1 AND created_at > now() - interval '30 days') AS approvals,
                  (SELECT count(*) FROM feedback WHERE agent_id = $1 AND kind = 'flag' AND created_at > now() - interval '30 days') AS flags`,
          [card.id],
        ),
      ]);
      const a = agent.rows[0];
      if (!a) return null;
      const st = stats.rows[0] ?? {};
      return {
        ...card, clientId, config: a.config ?? {}, knowledge: a.knowledge ?? '', version: n(versions.rows[0]?.version),
        versions: versions.rows.map((v) => ({ version: n(v.version), changedBy: v.changed_by, note: v.note, at: v.created_at, knowledge: v.knowledge ?? '' })),
        updates: updates.rows.map((u) => ({ kind: u.kind, payload: u.payload, status: u.status, proposedBy: u.proposed_by, at: u.created_at })),
        learnedByWeek: weeks.rows.map((w) => ({ week: w.week, n: n(w.n) })),
        stats: { conversations: n(st.conversations), inbound: n(st.inbound), outbound: n(st.outbound), escalations: n(st.escalations), approvals: n(st.approvals), flags: n(st.flags) },
      };
    },

    /** Platform activity over the last 7 days. */
    async kpis(scope: Scope): Promise<Kpis> {
      const { rows } = await pool.query(
        `SELECT (SELECT count(*) FROM clients WHERE status = 'active' AND ${SCOPE_SQL('id', 1)}) AS clients,
                (SELECT count(*) FROM agents WHERE status IN ('active', 'onboarding') AND ${SCOPE_SQL('client_id', 1)}) AS agents,
                (SELECT count(*) FROM agents WHERE status = 'active' AND ${SCOPE_SQL('client_id', 1)}) AS live_agents,
                (SELECT count(DISTINCT conversation_id) FROM messages WHERE created_at > now() - interval '7 days' AND ${SCOPE_SQL('client_id', 1)}) AS conversations,
                (SELECT count(*) FROM messages WHERE created_at > now() - interval '7 days' AND ${SCOPE_SQL('client_id', 1)}) AS messages,
                (SELECT count(*) FROM audit_log WHERE action = 'escalate_to_owner' AND created_at > now() - interval '7 days' AND ${SCOPE_SQL('client_id', 1)}) AS escalations`,
        [scope.clientIds],
      );
      const r = rows[0];
      return { clients: n(r.clients), agents: n(r.agents), liveAgents: n(r.live_agents), conversations: n(r.conversations), messages: n(r.messages), escalations: n(r.escalations) };
    },

    /** The message (if in scope), for feedback. */
    async messageForFeedback(scope: Scope, messageId: string): Promise<{ id: string; clientId: string; agentId: string; conversationId: string; direction: string } | null> {
      if (!/^[0-9a-f-]{36}$/i.test(messageId)) return null;
      const { rows } = await pool.query(
        `SELECT m.id, m.client_id, c.agent_id, m.conversation_id, m.direction FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE m.id = $1 AND ${SCOPE_SQL('m.client_id', 2)}`,
        [messageId, scope.clientIds],
      );
      const r = rows[0];
      return r ? { id: r.id, clientId: r.client_id, agentId: r.agent_id, conversationId: r.conversation_id, direction: r.direction } : null;
    },

    async addFeedback(f: { clientId: string; agentId: string; messageId: string; author: string; kind: 'flag' | 'teach'; note: string }) {
      await pool.query(
        `INSERT INTO feedback (client_id, agent_id, message_id, author, kind, note) VALUES ($1, $2, $3, $4, $5, $6)`,
        [f.clientId, f.agentId, f.messageId, f.author, f.kind, f.note],
      );
    },

    async attachment(scope: Scope, id: string): Promise<{ filename: string; contentType: string; content: Buffer } | null> {
      if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
      const { rows } = await pool.query(
        `SELECT filename, content_type, content FROM attachments WHERE id = $1 AND ${SCOPE_SQL('client_id', 2)}`, [id, scope.clientIds],
      );
      return rows[0] ? { filename: rows[0].filename, contentType: rows[0].content_type, content: rows[0].content } : null;
    },

    async today(scope: Scope): Promise<TodayData> {
      const [approvals, sessions, flags, problems] = await Promise.all([
        pool.query(
          `SELECT cl.slug, ap.code, ap.summary, ap.created_at, ap.expires_at, ap.conversation_id FROM approvals ap JOIN clients cl ON cl.id = ap.client_id
            WHERE ap.status = 'pending' AND ${SCOPE_SQL('ap.client_id', 1)} ORDER BY ap.created_at`,
          [scope.clientIds],
        ),
        pool.query(
          `SELECT cl.slug, s.address, s.status, s.started_at, s.questions, s.covered,
                  (SELECT count(*) FROM agent_updates u WHERE u.session_id = s.id AND u.status = 'staged') AS staged
             FROM onboarding_sessions s JOIN clients cl ON cl.id = s.client_id
            WHERE ${SCOPE_SQL('s.client_id', 1)} AND (s.status = 'active' OR s.started_at > now() - interval '7 days')
            ORDER BY s.started_at DESC LIMIT 10`,
          [scope.clientIds],
        ),
        pool.query(
          `SELECT f.id, cl.slug, f.note, f.author, f.created_at, m.body, m.conversation_id FROM feedback f
             JOIN clients cl ON cl.id = f.client_id LEFT JOIN messages m ON m.id = f.message_id
            WHERE f.kind = 'flag' AND f.status = 'open' AND ${SCOPE_SQL('f.client_id', 1)} ORDER BY f.created_at DESC LIMIT 30`,
          [scope.clientIds],
        ),
        pool.query(
          `SELECT cl.slug, al.action, al.detail, al.created_at, al.conversation_id FROM audit_log al JOIN clients cl ON cl.id = al.client_id
            WHERE al.action IN ('escalation_undelivered', 'inbound_held') AND al.created_at > now() - interval '3 days' AND ${SCOPE_SQL('al.client_id', 1)}
            ORDER BY al.created_at DESC LIMIT 20`,
          [scope.clientIds],
        ),
      ]);
      return {
        approvals: approvals.rows.map((r) => ({ clientSlug: r.slug, code: r.code, summary: r.summary, createdAt: r.created_at, expiresAt: r.expires_at, conversationId: r.conversation_id })),
        sessions: sessions.rows.map((r) => {
          const qs = r.questions as { id: string; required: boolean }[];
          const cov = new Set<string>(r.covered);
          return {
            clientSlug: r.slug, address: r.address, status: r.status, startedAt: r.started_at, total: qs.length, covered: qs.filter((q) => cov.has(q.id)).length,
            required: qs.filter((q) => q.required).length, requiredCovered: qs.filter((q) => q.required && cov.has(q.id)).length, staged: n(r.staged),
          };
        }),
        flags: flags.rows.map((r) => ({ id: r.id, clientSlug: r.slug, note: r.note, author: r.author, createdAt: r.created_at, messageBody: r.body, conversationId: r.conversation_id })),
        problems: problems.rows.map((r) => ({ clientSlug: r.slug, action: r.action, detail: r.detail, createdAt: r.created_at, conversationId: r.conversation_id })),
      };
    },

    /** Activity per agent between two instants (the digest's day). */
    async digestStats(from: Date, to: Date): Promise<DigestStats> {
      const { rows } = await pool.query(
        `SELECT cl.slug AS client_slug, a.slug AS agent_slug, a.config->>'persona_name' AS persona,
                (SELECT count(DISTINCT m.conversation_id) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.agent_id = a.id AND m.created_at >= $1 AND m.created_at < $2) AS conversations,
                (SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.agent_id = a.id AND m.direction = 'in' AND m.created_at >= $1 AND m.created_at < $2) AS inbound,
                (SELECT count(*) FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.agent_id = a.id AND m.direction = 'out' AND m.created_at >= $1 AND m.created_at < $2) AS outbound,
                (SELECT count(*) FROM audit_log al WHERE al.agent_id = a.id AND al.action = 'escalate_to_owner' AND al.created_at >= $1 AND al.created_at < $2) AS escalations,
                (SELECT count(*) FROM approvals ap WHERE ap.agent_id = a.id AND ap.created_at >= $1 AND ap.created_at < $2) AS approvals,
                (SELECT count(*) FROM agent_updates u WHERE u.agent_id = a.id AND u.created_at >= $1 AND u.created_at < $2) AS learned,
                (SELECT count(*) FROM feedback f WHERE f.agent_id = a.id AND f.kind = 'flag' AND f.created_at >= $1 AND f.created_at < $2) AS flags
           FROM agents a JOIN clients cl ON cl.id = a.client_id ORDER BY cl.slug, a.slug`,
        [from, to],
      );
      return {
        agents: rows.map((r) => ({
          clientSlug: r.client_slug, agentSlug: r.agent_slug, persona: r.persona, conversations: n(r.conversations), inbound: n(r.inbound), outbound: n(r.outbound),
          escalations: n(r.escalations), approvals: n(r.approvals), learned: n(r.learned), flags: n(r.flags),
        })),
      };
    },

    /** True once per day: claims the digest for `day` (YYYY-MM-DD). */
    async claimDigest(day: string): Promise<boolean> {
      const { rowCount } = await pool.query(`INSERT INTO digests_sent (day) VALUES ($1) ON CONFLICT DO NOTHING`, [day]);
      return rowCount === 1;
    },

    async releaseDigest(day: string) {
      await pool.query(`DELETE FROM digests_sent WHERE day = $1`, [day]);
    },

    async openFeedback() {
      const { rows } = await pool.query(
        `SELECT f.id, cl.slug, f.kind, f.note, f.author, f.status, f.created_at, m.body, m.direction FROM feedback f
           JOIN clients cl ON cl.id = f.client_id LEFT JOIN messages m ON m.id = f.message_id
          ORDER BY (f.status = 'open') DESC, f.created_at DESC LIMIT 100`,
      );
      return rows;
    },

    async resolveFeedback(id: string) {
      const { rowCount } = await pool.query(`UPDATE feedback SET status = 'resolved', resolved_at = now() WHERE id = $1 AND status = 'open'`, [id]);
      return rowCount === 1;
    },
  };
}

export type ConsoleRepo = ReturnType<typeof createPgConsoleRepo>;

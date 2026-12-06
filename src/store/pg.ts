import type pg from 'pg';
import type { ChannelType } from '../channels/types.js';
import type { AgentUpdate, ApprovalRecord, AuditEntry, ChannelRecord, InboundRecord, OnboardingSession, OutboundRecord, OutboxItem, Store } from './types.js';

const toSession = (r: any): OnboardingSession => ({
  id: r.id, clientId: r.client_id, agentId: r.agent_id, address: r.address, channelType: r.channel_type,
  questions: r.questions, covered: r.covered, status: r.status, startedAt: r.started_at,
});
const toUpdate = (r: any): AgentUpdate => ({
  id: r.id, clientId: r.client_id, agentId: r.agent_id, sessionId: r.session_id, proposedBy: r.proposed_by,
  kind: r.kind, payload: r.payload, status: r.status, approvalId: r.approval_id, createdAt: r.created_at,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANNEL_COLUMNS = `ch.id, ch.client_id, c.slug AS client_slug, ch.agent_id, a.slug AS agent_slug,
                ch.type, ch.address, ch.provider, ch.provider_ref`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toChannel(r: any): ChannelRecord {
  return {
    id: r.id, clientId: r.client_id, clientSlug: r.client_slug, agentId: r.agent_id, agentSlug: r.agent_slug,
    type: r.type, address: r.address, provider: r.provider, providerRef: r.provider_ref,
  };
}

const APPROVAL_COLUMNS = `ap.id, ap.client_id, ap.agent_id, ap.conversation_id, ap.requester, ap.code, ap.action_type,
  ap.summary, ap.payload, ap.status, ap.created_at, ap.expires_at, ap.decided_at,
  (SELECT name FROM people WHERE id = ap.decided_by_person_id) AS decided_by_name`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toApproval(r: any): ApprovalRecord {
  return {
    id: r.id, clientId: r.client_id, agentId: r.agent_id, conversationId: r.conversation_id, requester: r.requester,
    code: r.code, actionType: r.action_type, summary: r.summary, payload: r.payload, status: r.status,
    createdAt: r.created_at, expiresAt: r.expires_at, decidedAt: r.decided_at, decidedByName: r.decided_by_name,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toOutbox(r: any): OutboxItem {
  return {
    id: r.id, clientId: r.client_id, agentId: r.agent_id, channelId: r.channel_id, conversationId: r.conversation_id,
    to: r.to_address, body: r.body, reason: r.reason, attempts: r.attempts,
  };
}

export function createPgStore(pool: pg.Pool): Store {
  return {
    async loadAgent(clientId, agentId) {
      const { rows } = await pool.query(
        `SELECT c.legal_name, c.timezone, a.template, a.config, a.knowledge, a.status
           FROM agents a JOIN clients c ON c.id = a.client_id
          WHERE a.id = $1 AND a.client_id = $2`,
        [agentId, clientId],
      );
      const r = rows[0];
      return r ? { clientName: r.legal_name, timezone: r.timezone, template: r.template, config: r.config, knowledge: r.knowledge, status: r.status } : null;
    },

    async findSender(clientId, address) {
      const { rows } = await pool.query<{ name: string; roles: string[]; notes: string | null }>(
        `SELECT p.name, array_agg(cp.role ORDER BY cp.role) AS roles,
                string_agg(NULLIF(trim(cp.metadata->>'notes'), ''), E'\n' ORDER BY cp.role) AS notes
           FROM people p JOIN client_people cp ON cp.person_id = p.id
          WHERE cp.client_id = $1 AND (p.phone = $2 OR lower(p.email) = lower($2) OR lower($2) = ANY(p.other_emails))
          GROUP BY p.id, p.name LIMIT 1`,
        [clientId, address],
      );
      return rows[0] ? { name: rows[0].name, roles: rows[0].roles, notes: rows[0].notes } : null;
    },

    async listPeople(clientId, roles) {
      const { rows } = await pool.query(
        `SELECT DISTINCT p.id, p.name, p.phone, p.email
           FROM people p JOIN client_people cp ON cp.person_id = p.id
          WHERE cp.client_id = $1 AND cp.role = ANY($2)`,
        [clientId, roles],
      );
      return rows.map((r) => ({ personId: r.id, name: r.name, phone: r.phone, email: r.email }));
    },

    async recentMessages(clientId, conversationId, limit) {
      // One history per person: when the counterpart is a known person, include their
      // conversations with this agent on every channel (text, email, ...), each message
      // tagged with its channel. Unknown senders only see their own conversation.
      const { rows } = await pool.query(
        `WITH me AS (
           SELECT agent_id, counterpart FROM conversations WHERE client_id = $1 AND id = $2
         ), person AS (
           SELECT p.phone, array_append(p.other_emails, lower(p.email)) AS emails FROM people p
             JOIN client_people cp ON cp.person_id = p.id, me
            WHERE cp.client_id = $1 AND (p.phone = me.counterpart OR lower(p.email) = lower(me.counterpart) OR lower(me.counterpart) = ANY(p.other_emails))
            LIMIT 1
         ), convs AS (
           SELECT c.id, ch.type FROM conversations c JOIN channels ch ON ch.id = c.channel_id, me
            WHERE c.client_id = $1 AND c.agent_id = me.agent_id
              AND (c.id = $2 OR EXISTS (SELECT 1 FROM person WHERE c.counterpart = person.phone OR lower(c.counterpart) = ANY(person.emails)))
         )
         SELECT clock_timestamp() AS as_of,
                COALESCE((SELECT json_agg(json_build_object('direction', direction, 'body', body, 'channel', type) ORDER BY created_at, id)
                            FROM (SELECT m.direction, m.body, m.created_at, m.id, convs.type FROM messages m
                                    JOIN convs ON convs.id = m.conversation_id
                                   WHERE m.client_id = $1
                                   ORDER BY m.created_at DESC LIMIT $3) x), '[]'::json) AS messages`,
        [clientId, conversationId, limit],
      );
      return { messages: rows[0].messages, asOf: rows[0].as_of };
    },

    async ensureConversation(channel, counterpart) {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO conversations (client_id, agent_id, channel_id, counterpart, person_id)
         VALUES ($1, $2, $3, $4,
                 (SELECT p.id FROM people p JOIN client_people cp ON cp.person_id = p.id
                   WHERE cp.client_id = $1 AND (p.phone = $4 OR lower(p.email) = lower($4) OR lower($4) = ANY(p.other_emails)) LIMIT 1))
         ON CONFLICT (channel_id, counterpart) DO UPDATE SET counterpart = EXCLUDED.counterpart
         RETURNING id`,
        [channel.clientId, channel.agentId, channel.id, counterpart],
      );
      return rows[0].id;
    },

    async persona(agentId: string) {
      if (!UUID.test(agentId)) return null;
      const { rows } = await pool.query(
        `SELECT a.id, a.client_id, a.config->>'persona_name' AS name, c.legal_name,
                (SELECT address FROM channels WHERE agent_id = a.id AND type = 'sms' ORDER BY created_at LIMIT 1) AS phone,
                (SELECT address FROM channels WHERE agent_id = a.id AND type = 'email' ORDER BY created_at LIMIT 1) AS email,
                (SELECT extract(epoch FROM updated_at)::bigint::text FROM agent_assets WHERE agent_id = a.id AND kind = 'avatar') AS avatar_version
           FROM agents a JOIN clients c ON c.id = a.client_id WHERE a.id = $1`,
        [agentId],
      );
      const r = rows[0];
      return r ? { clientId: r.client_id, agentId: r.id, name: r.name || 'Your assistant', business: r.legal_name, phone: r.phone, email: r.email, avatarVersion: r.avatar_version } : null;
    },

    async getAsset(agentId: string, kind: 'avatar') {
      if (!UUID.test(agentId)) return null;
      const { rows } = await pool.query(`SELECT content_type, bytes, updated_at FROM agent_assets WHERE agent_id = $1 AND kind = $2`, [agentId, kind]);
      return rows[0] ? { contentType: rows[0].content_type, bytes: rows[0].bytes, updatedAt: rows[0].updated_at } : null;
    },

    async setAsset(clientId: string, agentId: string, kind: 'avatar', contentType: string, bytes: Buffer) {
      await pool.query(
        `INSERT INTO agent_assets (agent_id, client_id, kind, content_type, bytes) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (agent_id, kind) DO UPDATE SET content_type = EXCLUDED.content_type, bytes = EXCLUDED.bytes, updated_at = now()`,
        [agentId, clientId, kind, contentType, bytes],
      );
    },

    async claimContactCard(clientId: string, agentId: string, address: string) {
      const { rowCount } = await pool.query(
        `INSERT INTO contact_cards_sent (agent_id, client_id, address) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [agentId, clientId, address],
      );
      return rowCount === 1;
    },

    async releaseContactCard(agentId: string, address: string) {
      await pool.query(`DELETE FROM contact_cards_sent WHERE agent_id = $1 AND address = $2`, [agentId, address]);
    },

    async findChannel(type: ChannelType, address: string) {
      const { rows } = await pool.query(
        `SELECT ${CHANNEL_COLUMNS}
           FROM channels ch
           JOIN agents a ON a.id = ch.agent_id AND a.client_id = ch.client_id
           JOIN clients c ON c.id = ch.client_id
          WHERE ch.type = $1 AND ch.address = $2
            AND a.status IN ('active', 'onboarding') AND c.status = 'active'`,
        [type, address],
      );
      return rows[0] ? toChannel(rows[0]) : null;
    },

    async loadChannel(clientId, channelId) {
      const { rows } = await pool.query(
        `SELECT ${CHANNEL_COLUMNS}
           FROM channels ch JOIN agents a ON a.id = ch.agent_id JOIN clients c ON c.id = ch.client_id
          WHERE ch.id = $1 AND ch.client_id = $2`,
        [channelId, clientId],
      );
      return rows[0] ? toChannel(rows[0]) : null;
    },

    async loadConversation(clientId, conversationId) {
      const { rows } = await pool.query(
        `SELECT ${CHANNEL_COLUMNS}, cv.counterpart
           FROM conversations cv
           JOIN channels ch ON ch.id = cv.channel_id
           JOIN agents a ON a.id = ch.agent_id JOIN clients c ON c.id = ch.client_id
          WHERE cv.id = $1 AND cv.client_id = $2`,
        [conversationId, clientId],
      );
      return rows[0] ? { channel: toChannel(rows[0]), counterpart: rows[0].counterpart } : null;
    },

    async unansweredAttachments(clientId: string, conversationId: string) {
      const { rows } = await pool.query(
        `SELECT a.filename, a.content_type, a.content FROM attachments a JOIN messages m ON m.id = a.message_id
          WHERE a.client_id = $1 AND m.conversation_id = $2 AND m.direction = 'in'
            AND m.created_at > COALESCE((SELECT max(created_at) FROM messages WHERE client_id = $1 AND conversation_id = $2 AND direction = 'out'), '-infinity')
          ORDER BY m.created_at, a.created_at LIMIT 10`,
        [clientId, conversationId],
      );
      return rows.map((r) => ({ filename: r.filename, contentType: r.content_type, content: r.content as Buffer }));
    },

    async saveAttachments(clientId, messageId, files) {
      for (const f of files) {
        await pool.query(
          `INSERT INTO attachments (client_id, message_id, filename, content_type, size_bytes, content)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [clientId, messageId, f.filename, f.contentType, f.content.length, f.content],
        );
      }
    },

    async lastInboundEmailMeta(clientId, conversationId) {
      const { rows } = await pool.query(
        `SELECT metadata FROM messages
          WHERE client_id = $1 AND conversation_id = $2 AND direction = 'in' AND metadata ? 'message_id'
          ORDER BY created_at DESC LIMIT 1`,
        [clientId, conversationId],
      );
      return rows[0]?.metadata ?? null;
    },

    async findAgentChannel(clientId, agentId, type) {
      const { rows } = await pool.query(
        `SELECT ${CHANNEL_COLUMNS}
           FROM channels ch JOIN agents a ON a.id = ch.agent_id JOIN clients c ON c.id = ch.client_id
          WHERE ch.client_id = $1 AND ch.agent_id = $2 AND ch.type = $3
          ORDER BY ch.created_at LIMIT 1`,
        [clientId, agentId, type],
      );
      return rows[0] ? toChannel(rows[0]) : null;
    },

    async lastInboundAt(clientId, conversationId) {
      const { rows } = await pool.query(
        `SELECT max(created_at) AS at FROM messages WHERE client_id = $1 AND conversation_id = $2 AND direction = 'in'`,
        [clientId, conversationId],
      );
      return rows[0]?.at ?? null;
    },

    async createApproval(a) {
      try {
        const { rows } = await pool.query(
          `WITH ap AS (
             INSERT INTO approvals (client_id, agent_id, conversation_id, requester, code, action_type, summary, payload, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(hours => $9))
             RETURNING *)
           SELECT ${APPROVAL_COLUMNS} FROM ap`,
          [a.clientId, a.agentId, a.conversationId, a.requester, a.code, a.actionType, a.summary, a.payload, a.ttlHours],
        );
        return toApproval(rows[0]);
      } catch (err) {
        if ((err as { code?: string }).code === '23505') return null; // code taken
        throw err;
      }
    },

    async pendingApprovals(clientId) {
      const { rows } = await pool.query(
        `SELECT ${APPROVAL_COLUMNS} FROM approvals ap
          WHERE ap.client_id = $1 AND ap.status = 'pending' AND ap.expires_at > now()
          ORDER BY ap.created_at`,
        [clientId],
      );
      return rows.map(toApproval);
    },

    async pendingApprovalsForConversation(clientId, conversationId) {
      const { rows } = await pool.query(
        `SELECT ${APPROVAL_COLUMNS} FROM approvals ap
          WHERE ap.client_id = $1 AND ap.conversation_id = $2 AND ap.status = 'pending' AND ap.expires_at > now()
          ORDER BY ap.created_at`,
        [clientId, conversationId],
      );
      return rows.map(toApproval);
    },

    async pendingCodes(clientId) {
      const { rows } = await pool.query(
        `SELECT code FROM approvals WHERE client_id = $1 AND status = 'pending'`,
        [clientId],
      );
      return rows.map((r) => r.code);
    },

    async findApprovalByCode(clientId, code) {
      const { rows } = await pool.query(
        `SELECT ${APPROVAL_COLUMNS} FROM approvals ap
          WHERE ap.client_id = $1 AND upper(ap.code) = upper($2)
          ORDER BY ap.created_at DESC LIMIT 1`,
        [clientId, code],
      );
      return rows[0] ? toApproval(rows[0]) : null;
    },

    async decideApproval(id, status, deciderPersonId, note) {
      const { rows } = await pool.query(
        `WITH ap AS (
           UPDATE approvals SET status = $2, decided_at = now(), decided_by_person_id = $3, decision_note = $4
            WHERE id = $1 AND status = 'pending' AND expires_at > now()
            RETURNING *)
         SELECT ${APPROVAL_COLUMNS} FROM ap`,
        [id, status, deciderPersonId, note],
      );
      return rows[0] ? toApproval(rows[0]) : null;
    },

    async setReplacedBy(id, replacedById) {
      await pool.query(`UPDATE approvals SET replaced_by = $2 WHERE id = $1`, [id, replacedById]);
    },

    async expireDueApprovals(limit) {
      const { rows } = await pool.query(
        `WITH ap AS (
           UPDATE approvals SET status = 'expired', decided_at = now()
            WHERE id IN (SELECT id FROM approvals WHERE status = 'pending' AND expires_at <= now()
                          ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED)
            RETURNING *)
         SELECT ${APPROVAL_COLUMNS} FROM ap`,
        [limit],
      );
      return rows.map(toApproval);
    },

    async enqueueOutbox(item) {
      await pool.query(
        `INSERT INTO outbox (client_id, agent_id, channel_id, conversation_id, to_address, body, reason, send_after)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [item.clientId, item.agentId, item.channelId, item.conversationId, item.to, item.body, item.reason, item.sendAfter],
      );
    },

    async claimDueOutbox(limit) {
      const { rows } = await pool.query(
        `UPDATE outbox SET status = 'sending', attempts = attempts + 1
          WHERE id IN (SELECT id FROM outbox WHERE status = 'pending' AND send_after <= now()
                        ORDER BY send_after LIMIT $1 FOR UPDATE SKIP LOCKED)
          RETURNING *`,
        [limit],
      );
      return rows.map(toOutbox);
    },

    async markOutboxSent(id, providerMessageId) {
      await pool.query(`UPDATE outbox SET status = 'sent', sent_at = now(), provider_message_id = $2 WHERE id = $1`, [id, providerMessageId]);
    },

    async markOutboxFailed(id, error, retry) {
      await pool.query(
        `UPDATE outbox SET status = $3, last_error = $2, send_after = now() + interval '5 minutes' WHERE id = $1`,
        [id, error, retry ? 'pending' : 'failed'],
      );
    },

    async recordInbound({ channel, from, body, providerMessageId, metadata }: InboundRecord) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const conv = await db.query<{ id: string }>(
          `INSERT INTO conversations (client_id, agent_id, channel_id, counterpart, person_id)
           VALUES ($1, $2, $3, $4,
                   (SELECT p.id FROM people p JOIN client_people cp ON cp.person_id = p.id
                     WHERE cp.client_id = $1 AND (p.phone = $4 OR lower(p.email) = lower($4) OR lower($4) = ANY(p.other_emails)) LIMIT 1))
           ON CONFLICT (channel_id, counterpart) DO UPDATE SET last_message_at = now()
           RETURNING id`,
          [channel.clientId, channel.agentId, channel.id, from],
        );
        const conversationId = conv.rows[0].id;
        const msg = await db.query<{ id: string }>(
          `INSERT INTO messages (client_id, conversation_id, direction, body, provider_message_id, metadata)
           VALUES ($1, $2, 'in', $3, $4, $5)
           ON CONFLICT (provider_message_id) DO NOTHING RETURNING id`,
          [channel.clientId, conversationId, body, providerMessageId, metadata ?? {}],
        );
        if (msg.rowCount === 0) {
          await db.query('ROLLBACK');
          return null;
        }
        await db.query('COMMIT');
        return { conversationId, messageId: msg.rows[0].id };
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      } finally {
        db.release();
      }
    },

    async recordOutbound({ clientId, conversationId, body, providerMessageId, at, metadata }: OutboundRecord) {
      await pool.query(
        `WITH m AS (
           INSERT INTO messages (client_id, conversation_id, direction, body, provider_message_id, created_at, metadata)
           VALUES ($1, $2, 'out', $3, $4, COALESCE($5, now()), $6))
         UPDATE conversations SET last_message_at = now() WHERE id = $2 AND client_id = $1`,
        [clientId, conversationId, body, providerMessageId, at ?? null, metadata ?? {}],
      );
    },

    async audit({ clientId, agentId, action, detail, conversationId }: AuditEntry) {
      await pool.query(`INSERT INTO audit_log (client_id, agent_id, action, detail, conversation_id) VALUES ($1, $2, $3, $4, $5)`, [
        clientId,
        agentId,
        action,
        detail,
        conversationId ?? null,
      ]);
    },

    async recordUsage(e) {
      await pool.query(
        `INSERT INTO usage_events (client_id, agent_id, conversation_id, purpose, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [e.clientId, e.agentId, e.conversationId ?? null, e.purpose, e.model, e.inputTokens, e.outputTokens, e.cacheWriteTokens, e.cacheReadTokens, e.costUsd],
      );
    },

    async activeSession(clientId, agentId, address) {
      const { rows } = await pool.query(
        // The session belongs to the person: they can answer by email or text from any of their addresses.
        `SELECT s.* FROM onboarding_sessions s
          WHERE s.client_id = $1 AND s.agent_id = $2 AND s.status = 'active'
            AND (lower(s.address) = lower($3) OR EXISTS (
              SELECT 1 FROM people p JOIN client_people cp ON cp.person_id = p.id AND cp.client_id = $1
               WHERE (p.phone = $3 OR lower(p.email) = lower($3) OR lower($3) = ANY(p.other_emails))
                 AND (p.phone = s.address OR lower(p.email) = lower(s.address) OR lower(s.address) = ANY(p.other_emails))))
          ORDER BY s.started_at DESC LIMIT 1`,
        [clientId, agentId, address],
      );
      return rows[0] ? toSession(rows[0]) : null;
    },

    async createSession({ clientId, agentId, address, channelType, questions }) {
      const { rows } = await pool.query(
        `INSERT INTO onboarding_sessions (client_id, agent_id, address, channel_type, questions) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [clientId, agentId, address, channelType, JSON.stringify(questions)],
      );
      return toSession(rows[0]);
    },

    async markCovered(sessionId, questionIds) {
      if (!questionIds.length) return;
      await pool.query(
        `UPDATE onboarding_sessions SET covered = ARRAY(SELECT DISTINCT unnest(covered || $2::text[])) WHERE id = $1`,
        [sessionId, questionIds],
      );
    },

    async setSessionStatus(sessionId, status) {
      await pool.query(`UPDATE onboarding_sessions SET status = $2, finished_at = now() WHERE id = $1`, [sessionId, status]);
    },

    async createUpdate({ clientId, agentId, sessionId, proposedBy, kind, payload, status }) {
      const { rows } = await pool.query(
        `INSERT INTO agent_updates (client_id, agent_id, session_id, proposed_by, kind, payload, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [clientId, agentId, sessionId, proposedBy, kind, payload, status],
      );
      return toUpdate(rows[0]);
    },

    async listUpdates(clientId, { ids, sessionId, status }) {
      const { rows } = await pool.query(
        `SELECT * FROM agent_updates
          WHERE client_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2)) AND ($3::uuid IS NULL OR session_id = $3)
            AND ($4::text IS NULL OR status = $4)
          ORDER BY created_at, id`,
        [clientId, ids ?? null, sessionId ?? null, status ?? null],
      );
      return rows.map(toUpdate);
    },

    async setUpdates(clientId, ids, { status, approvalId, decidedBy }) {
      if (!ids.length) return;
      await pool.query(
        `UPDATE agent_updates SET status = $3, approval_id = COALESCE($4, approval_id), decided_by = COALESCE($5, decided_by),
                decided_at = CASE WHEN $3 IN ('applied', 'rejected', 'expired') THEN now() ELSE decided_at END
          WHERE client_id = $1 AND id = ANY($2)`,
        [clientId, ids, status, approvalId ?? null, decidedBy ?? null],
      );
    },

    async appendKnowledge(clientId, agentId, text, actor, note) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        await db.query(`SELECT set_config('rallycrew.actor', $1, true), set_config('rallycrew.note', $2, true)`, [actor, note]);
        await db.query(
          `UPDATE agents SET knowledge = CASE WHEN knowledge = '' THEN $3 ELSE rtrim(knowledge) || E'\n\n' || $3 END
            WHERE id = $1 AND client_id = $2`,
          [agentId, clientId, text],
        );
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        db.release();
      }
    },

    async addClientPerson(clientId, { name, phone, email, role, notes }) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const found = await db.query<{ id: string }>(
          `SELECT id FROM people WHERE ($1::text IS NOT NULL AND phone = $1) OR ($2::text IS NOT NULL AND (lower(email) = lower($2) OR lower($2) = ANY(other_emails)))
            ORDER BY (phone = $1) DESC NULLS LAST LIMIT 1`,
          [phone, email],
        );
        let id = found.rows[0]?.id;
        if (!id) {
          id = (await db.query<{ id: string }>(`INSERT INTO people (name, phone, email) VALUES ($1, $2, lower($3)) RETURNING id`, [name, phone, email])).rows[0].id;
        } else {
          // Fill in what we didn't have; never overwrite an existing phone, email or name.
          await db.query(
            `UPDATE people SET phone = COALESCE(phone, $2), email = COALESCE(email, lower($3)) WHERE id = $1
               AND NOT EXISTS (SELECT 1 FROM people o WHERE o.id <> $1 AND (o.phone = $2 OR lower(o.email) = lower($3)))`,
            [id, phone, email],
          );
        }
        await db.query(
          `INSERT INTO client_people (client_id, person_id, role, metadata) VALUES ($1, $2, $3, $4)
           ON CONFLICT (client_id, person_id, role) DO UPDATE SET metadata = client_people.metadata || EXCLUDED.metadata`,
          [clientId, id, role, notes ? { notes } : {}],
        );
        await db.query('COMMIT');
        return id;
      } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        db.release();
      }
    },
  };
}

import type pg from 'pg';
import type { ChannelType } from '../channels/types.js';
import type { AuditEntry, ChannelRecord, InboundRecord, OutboundRecord, Store } from './types.js';

export function createPgStore(pool: pg.Pool): Store {
  return {
    async loadAgent(clientId, agentId) {
      const { rows } = await pool.query(
        `SELECT c.legal_name, c.timezone, a.template, a.config, a.knowledge
           FROM agents a JOIN clients c ON c.id = a.client_id
          WHERE a.id = $1 AND a.client_id = $2`,
        [agentId, clientId],
      );
      const r = rows[0];
      return r ? { clientName: r.legal_name, timezone: r.timezone, template: r.template, config: r.config, knowledge: r.knowledge } : null;
    },

    async findSender(clientId, address) {
      const { rows } = await pool.query<{ name: string; roles: string[] }>(
        `SELECT p.name, array_agg(cp.role ORDER BY cp.role) AS roles
           FROM people p JOIN client_people cp ON cp.person_id = p.id
          WHERE cp.client_id = $1 AND (p.phone = $2 OR lower(p.email) = lower($2))
          GROUP BY p.id, p.name LIMIT 1`,
        [clientId, address],
      );
      return rows[0] ? { name: rows[0].name, roles: rows[0].roles } : null;
    },

    async listOwners(clientId) {
      const { rows } = await pool.query(
        `SELECT DISTINCT p.id, p.name, p.phone
           FROM people p JOIN client_people cp ON cp.person_id = p.id
          WHERE cp.client_id = $1 AND cp.role = 'owner'`,
        [clientId],
      );
      return rows.map((r) => ({ personId: r.id, name: r.name, phone: r.phone }));
    },

    async recentMessages(clientId, conversationId, limit) {
      const { rows } = await pool.query(
        `SELECT clock_timestamp() AS as_of,
                COALESCE((SELECT json_agg(json_build_object('direction', direction, 'body', body) ORDER BY created_at, id)
                            FROM (SELECT direction, body, created_at, id FROM messages
                                   WHERE client_id = $1 AND conversation_id = $2
                                   ORDER BY created_at DESC LIMIT $3) m), '[]'::json) AS messages`,
        [clientId, conversationId, limit],
      );
      return { messages: rows[0].messages, asOf: rows[0].as_of };
    },

    async ensureConversation(channel, counterpart) {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO conversations (client_id, agent_id, channel_id, counterpart, person_id)
         VALUES ($1, $2, $3, $4,
                 (SELECT p.id FROM people p JOIN client_people cp ON cp.person_id = p.id
                   WHERE cp.client_id = $1 AND p.phone = $4 LIMIT 1))
         ON CONFLICT (channel_id, counterpart) DO UPDATE SET counterpart = EXCLUDED.counterpart
         RETURNING id`,
        [channel.clientId, channel.agentId, channel.id, counterpart],
      );
      return rows[0].id;
    },

    async findChannel(type: ChannelType, address: string) {
      const { rows } = await pool.query(
        `SELECT ch.id, ch.client_id, c.slug AS client_slug, ch.agent_id, a.slug AS agent_slug,
                ch.type, ch.address, ch.provider, ch.provider_ref
           FROM channels ch
           JOIN agents a ON a.id = ch.agent_id AND a.client_id = ch.client_id
           JOIN clients c ON c.id = ch.client_id
          WHERE ch.type = $1 AND ch.address = $2
            AND a.status = 'active' AND c.status = 'active'`,
        [type, address],
      );
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        clientId: r.client_id,
        clientSlug: r.client_slug,
        agentId: r.agent_id,
        agentSlug: r.agent_slug,
        type: r.type,
        address: r.address,
        provider: r.provider,
        providerRef: r.provider_ref,
      } satisfies ChannelRecord;
    },

    async recordInbound({ channel, from, body, providerMessageId }: InboundRecord) {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const conv = await db.query<{ id: string }>(
          `INSERT INTO conversations (client_id, agent_id, channel_id, counterpart, person_id)
           VALUES ($1, $2, $3, $4,
                   (SELECT p.id FROM people p JOIN client_people cp ON cp.person_id = p.id
                     WHERE cp.client_id = $1 AND p.phone = $4 LIMIT 1))
           ON CONFLICT (channel_id, counterpart) DO UPDATE SET last_message_at = now()
           RETURNING id`,
          [channel.clientId, channel.agentId, channel.id, from],
        );
        const conversationId = conv.rows[0].id;
        const msg = await db.query(
          `INSERT INTO messages (client_id, conversation_id, direction, body, provider_message_id)
           VALUES ($1, $2, 'in', $3, $4)
           ON CONFLICT (provider_message_id) DO NOTHING RETURNING id`,
          [channel.clientId, conversationId, body, providerMessageId],
        );
        if (msg.rowCount === 0) {
          await db.query('ROLLBACK');
          return null;
        }
        await db.query('COMMIT');
        return { conversationId };
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      } finally {
        db.release();
      }
    },

    async recordOutbound({ clientId, conversationId, body, providerMessageId, at }: OutboundRecord) {
      await pool.query(
        `WITH m AS (
           INSERT INTO messages (client_id, conversation_id, direction, body, provider_message_id, created_at)
           VALUES ($1, $2, 'out', $3, $4, COALESCE($5, now())))
         UPDATE conversations SET last_message_at = now() WHERE id = $2 AND client_id = $1`,
        [clientId, conversationId, body, providerMessageId, at ?? null],
      );
    },

    async audit({ clientId, agentId, action, detail }: AuditEntry) {
      await pool.query(`INSERT INTO audit_log (client_id, agent_id, action, detail) VALUES ($1, $2, $3, $4)`, [
        clientId,
        agentId,
        action,
        detail,
      ]);
    },
  };
}

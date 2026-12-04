import type pg from 'pg';
import type { ChannelType } from '../channels/types.js';
import type { AuditEntry, ChannelRecord, InboundRecord, OutboundRecord, Store } from './types.js';

export function createPgStore(pool: pg.Pool): Store {
  return {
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

    async recordOutbound({ clientId, conversationId, body, providerMessageId }: OutboundRecord) {
      await pool.query(
        `WITH m AS (
           INSERT INTO messages (client_id, conversation_id, direction, body, provider_message_id)
           VALUES ($1, $2, 'out', $3, $4))
         UPDATE conversations SET last_message_at = now() WHERE id = $2 AND client_id = $1`,
        [clientId, conversationId, body, providerMessageId],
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

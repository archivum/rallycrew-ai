import type { FastifyInstance } from 'fastify';
import type { Store } from '../store/types.js';
import { contactCard } from '../channels/persona.js';

/** Public: the persona's photo and contact card. Nothing here is private (name, business, her own addresses). */
export async function personaRoutes(app: FastifyInstance, deps: { store: Store }) {
  app.get<{ Params: { agentId: string } }>('/p/:agentId/avatar.jpg', async (req, reply) => {
    const a = await deps.store.getAsset(req.params.agentId, 'avatar');
    if (!a) return reply.code(404).send({ ok: false });
    return reply.header('content-type', a.contentType).header('cache-control', 'public, max-age=86400').send(a.bytes);
  });
  app.get<{ Params: { agentId: string } }>('/p/:agentId/contact.vcf', async (req, reply) => {
    const p = await deps.store.persona(req.params.agentId);
    if (!p) return reply.code(404).send({ ok: false });
    const photo = await deps.store.getAsset(p.agentId, 'avatar');
    const file = `${p.name.replace(/[^\w-]+/g, '_') || 'contact'}.vcf`;
    return reply.header('content-type', 'text/vcard; charset=utf-8').header('content-disposition', `inline; filename="${file}"`)
      .header('cache-control', 'public, max-age=3600').send(contactCard(p, photo));
  });
}

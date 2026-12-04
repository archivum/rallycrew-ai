import twilio from 'twilio';
import type Anthropic from '@anthropic-ai/sdk';
import { buildServer } from '../src/server.js';
import type { OutboundMessage } from '../src/channels/index.js';
import type { AuditEntry, ChannelRecord, Store, StoredMessage } from '../src/store/types.js';
import type { InboundJob } from '../src/agent/handle-inbound.js';

export const PARENT_SID = 'AC' + '0'.repeat(32);
export const TOKEN = 'test-auth-token';
export const BASE = 'https://platform.example.com';
export const OWNER = '+14165550001';
export const TENANT = '+14165559999';

export const channel: ChannelRecord = {
  id: 'ch1', clientId: 'cl1', clientSlug: 'lechi', agentId: 'ag1', agentSlug: 'pm',
  type: 'sms', address: '+14165550100', provider: 'twilio', providerRef: null,
};

export function sign(path: string, params: Record<string, string>, token = TOKEN) {
  return twilio.getExpectedTwilioSignature(token, BASE + path, params);
}

/** In-memory Store with the demo client: Kira, an owner and a tenant. */
export function makeStore(opts: { config?: unknown; owners?: boolean } = {}) {
  const sent: OutboundMessage[] = [];
  const audits: AuditEntry[] = [];
  type Row = StoredMessage & { t: number };
  const rows = new Map<string, Row[]>();
  let clock = 0;
  const put = (id: string, row: Row) => rows.set(id, [...(rows.get(id) ?? []), row].sort((a, b) => a.t - b.t));
  const conversations = {
    get: (id: string) => rows.get(id)?.map(({ direction, body }) => ({ direction, body })),
  };
  const seen = new Set<string>();
  const convId = (counterpart: string) => `conv:${counterpart}`;
  const store: Store = {
    findChannel: async (type, address) => (type === 'sms' && address === channel.address ? channel : null),
    recordInbound: async ({ from, body, providerMessageId }) => {
      if (seen.has(providerMessageId)) return null;
      seen.add(providerMessageId);
      const id = convId(from);
      put(id, { direction: 'in', body, t: ++clock });
      return { conversationId: id };
    },
    recordOutbound: async ({ conversationId, body, at }) => {
      put(conversationId, { direction: 'out', body, t: at ? at.getTime() + 0.5 : ++clock });
    },
    audit: async (e) => { audits.push(e); },
    loadAgent: async () => ({
      clientName: 'Le Chi', timezone: 'America/Toronto', template: 'property_manager',
      config: opts.config ?? { persona_name: 'Kira' }, knowledge: 'Garbage day is Tuesday.',
    }),
    findSender: async (_c, address) =>
      address === OWNER ? { name: 'Jan', roles: ['approver', 'owner'] }
      : address === TENANT ? { name: 'Sam', roles: ['tenant'] } : null,
    listOwners: async () => (opts.owners === false ? [] : [{ personId: 'p-owner', name: 'Jan', phone: OWNER }]),
    recentMessages: async (_c, id, limit) => ({ messages: (conversations.get(id) ?? []).slice(-limit), asOf: new Date(clock) }),
    ensureConversation: async (_ch, counterpart) => convId(counterpart),
  };
  const sendMessage = async (m: OutboundMessage) => { sent.push(m); return { providerMessageId: 'SM' + sent.length }; };
  return { store, sendMessage, sent, audits, conversations };
}

export async function makeApp() {
  const s = makeStore();
  const jobs: InboundJob[] = [];
  const pending: Promise<void>[] = [];
  const app = await buildServer(
    {
      store: s.store,
      resolveAuthToken: async (sid) => (sid === PARENT_SID ? TOKEN : null),
      publicBaseUrl: BASE,
      healthCheck: async () => {},
      onInbound: async (job) => { jobs.push(job); },
      runInBackground: (work) => { pending.push(work()); },
    },
    { logger: false },
  );
  return { app, jobs, settle: () => Promise.all(pending), ...s };
}

/** A fake model response. */
export function msg(content: unknown[], stop_reason = 'tool_use'): Anthropic.Beta.BetaMessage {
  return { id: 'msg', type: 'message', role: 'assistant', model: 'test', content, stop_reason, usage: {} } as unknown as Anthropic.Beta.BetaMessage;
}
export const toolUse = (name: string, input: unknown, id = 'tu1') => ({ type: 'tool_use', id, name, input });

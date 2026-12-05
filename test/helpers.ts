import twilio from 'twilio';
import type Anthropic from '@anthropic-ai/sdk';
import { buildServer } from '../src/server.js';
import type { OutboundMessage } from '../src/channels/index.js';
import type { ChannelRecord } from '../src/store/types.js';
import { MemoryStore } from '../src/store/memory.js';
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

/** In-memory store with the demo client: Kira, owner/approver Jan, tenant Sam. */
export function makeStore(opts: { config?: unknown; owners?: boolean; knowledge?: string } = {}) {
  const store = new MemoryStore();
  store.channels.push(channel);
  store.agents.push({
    id: channel.agentId, clientId: channel.clientId, clientName: 'Le Chi', timezone: 'America/Toronto',
    template: 'property_manager', config: opts.config ?? { persona_name: 'Kira' }, knowledge: opts.knowledge ?? 'Garbage day is Tuesday. Checkout is 11am.',
  });
  if (opts.owners !== false) store.people.push({ id: 'p-owner', clientId: channel.clientId, name: 'Jan', phone: OWNER, roles: ['owner', 'approver'] });
  store.people.push({ id: 'p-tenant', clientId: channel.clientId, name: 'Sam', phone: TENANT, roles: ['tenant'] });
  const sent: OutboundMessage[] = [];
  const sendMessage = async (m: OutboundMessage) => { sent.push(m); return { providerMessageId: 'SM' + sent.length }; };
  const conversations = { get: (id: string) => store.history(id) };
  return { store, sendMessage, sent, audits: store.auditLog, conversations, convOf: (who: string) => store.conversationWith(who)! };
}

export const EMAIL_SECRET = 'test-email-secret';

export async function makeApp(opts: { fetchImpl?: typeof fetch } = {}) {
  const s = makeStore();
  const jobs: InboundJob[] = [];
  const pending: Promise<void>[] = [];
  const app = await buildServer(
    {
      store: s.store,
      resolveAuthToken: async (sid) => (sid === PARENT_SID ? TOKEN : null),
      publicBaseUrl: BASE,
      healthCheck: async () => {},
      emailWebhookSecret: EMAIL_SECRET,
      onInbound: async (job) => { jobs.push(job); },
      runInBackground: (work) => { pending.push(work()); },
      fetchImpl: opts.fetchImpl,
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

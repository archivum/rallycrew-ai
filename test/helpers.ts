import twilio from 'twilio';
import { buildServer } from '../src/server.js';
import type { OutboundMessage } from '../src/channels/index.js';
import type { AuditEntry, ChannelRecord, Store } from '../src/store/types.js';

export const PARENT_SID = 'AC' + '0'.repeat(32);
export const TOKEN = 'test-auth-token';
export const BASE = 'https://platform.example.com';

export const channel: ChannelRecord = {
  id: 'ch1', clientId: 'cl1', clientSlug: 'lechi', agentId: 'ag1', agentSlug: 'pm',
  type: 'sms', address: '+14165550100', provider: 'twilio', providerRef: null,
};

export function sign(path: string, params: Record<string, string>, token = TOKEN) {
  return twilio.getExpectedTwilioSignature(token, BASE + path, params);
}

export async function makeApp() {
  const sent: OutboundMessage[] = [];
  const audits: AuditEntry[] = [];
  const outbound: string[] = [];
  const seen = new Set<string>();
  const store: Store = {
    findChannel: async (type, address) => (type === 'sms' && address === channel.address ? channel : null),
    recordInbound: async ({ providerMessageId }) => {
      if (seen.has(providerMessageId)) return null;
      seen.add(providerMessageId);
      return { conversationId: 'conv1' };
    },
    recordOutbound: async ({ body }) => { outbound.push(body); },
    audit: async (e) => { audits.push(e); },
  };
  const app = await buildServer(
    {
      store,
      sendMessage: async (m) => { sent.push(m); return { providerMessageId: 'SM' + sent.length }; },
      resolveAuthToken: async (sid) => (sid === PARENT_SID ? TOKEN : null),
      publicBaseUrl: BASE,
      healthCheck: async () => {},
    },
    { logger: false },
  );
  return { app, sent, audits, outbound };
}

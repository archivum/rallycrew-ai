import type { ChannelType } from '../channels/types.js';

export interface ChannelRecord {
  id: string;
  clientId: string;
  clientSlug: string;
  agentId: string;
  agentSlug: string;
  type: ChannelType;
  address: string;
  provider: string;
  providerRef: string | null;
}

export interface InboundRecord {
  channel: ChannelRecord;
  from: string;
  body: string;
  providerMessageId: string;
}

export interface OutboundRecord {
  clientId: string;
  conversationId: string;
  body: string;
  providerMessageId: string;
}

export interface AuditEntry {
  clientId: string | null;
  agentId: string | null;
  action: string;
  detail: Record<string, unknown>;
}

export interface Store {
  findChannel(type: ChannelType, address: string): Promise<ChannelRecord | null>;
  /** Stores an inbound message. Returns null when provider_message_id was already seen (webhook retry). */
  recordInbound(msg: InboundRecord): Promise<{ conversationId: string } | null>;
  recordOutbound(msg: OutboundRecord): Promise<void>;
  audit(entry: AuditEntry): Promise<void>;
}

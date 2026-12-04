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
  /**
   * Where the message sits in the conversation. A reply is placed at the moment the agent
   * read the history, so texts that arrived while it was writing sort after it.
   */
  at?: Date;
}

export interface AuditEntry {
  clientId: string | null;
  agentId: string | null;
  action: string;
  detail: Record<string, unknown>;
}

export interface AgentRecord {
  clientName: string;
  timezone: string;
  template: string;
  config: unknown;
  knowledge: string;
}

export interface SenderRecord {
  name: string | null;
  roles: string[];
}

export interface OwnerRecord {
  personId: string;
  name: string;
  phone: string | null;
}

export interface StoredMessage {
  direction: 'in' | 'out';
  body: string;
}

export interface Store {
  loadAgent(clientId: string, agentId: string): Promise<AgentRecord | null>;
  /** The person behind an address within this client, with their roles. */
  findSender(clientId: string, address: string): Promise<SenderRecord | null>;
  listOwners(clientId: string): Promise<OwnerRecord[]>;
  /** Oldest first, plus the database time the history was read at. */
  recentMessages(clientId: string, conversationId: string, limit: number): Promise<{ messages: StoredMessage[]; asOf: Date }>;
  ensureConversation(channel: ChannelRecord, counterpart: string): Promise<string>;
  findChannel(type: ChannelType, address: string): Promise<ChannelRecord | null>;
  /** Stores an inbound message. Returns null when provider_message_id was already seen (webhook retry). */
  recordInbound(msg: InboundRecord): Promise<{ conversationId: string } | null>;
  recordOutbound(msg: OutboundRecord): Promise<void>;
  audit(entry: AuditEntry): Promise<void>;
}

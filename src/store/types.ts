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
  /** Channel details, e.g. email subject and Message-ID. */
  metadata?: Record<string, unknown>;
}

export interface EmailMeta {
  subject?: string;
  message_id?: string;
  in_reply_to?: string;
  references?: string[];
  from_name?: string;
}

export interface NewAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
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
  /** Channel details, e.g. { subject } for an email. */
  metadata?: Record<string, unknown>;
}

export interface AuditEntry {
  clientId: string | null;
  agentId: string | null;
  action: string;
  detail: Record<string, unknown>;
  /** The conversation this happened in, so the console can show it in the timeline. */
  conversationId?: string | null;
}

/** One Claude call and what it cost (see src/costs/prices.ts). */
export interface UsageEvent {
  clientId: string;
  agentId: string | null;
  conversationId?: string | null;
  purpose: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface AgentRecord {
  clientName: string;
  timezone: string;
  template: string;
  config: unknown;
  knowledge: string;
  /** active | paused | archived | onboarding. Optional in older test fixtures: treated as active. */
  status?: string;
}

export interface OnboardingQuestion { id: string; topic: string; question: string; required: boolean; /** Shown in the email questionnaire, e.g. "easiest by text". */ hint?: string }

export interface OnboardingSession {
  id: string;
  clientId: string;
  agentId: string;
  address: string;
  channelType: ChannelType;
  questions: OnboardingQuestion[];
  covered: string[];
  status: 'active' | 'submitted' | 'cancelled';
  startedAt: Date;
}

export type UpdateKind = 'fact' | 'contact';
export interface FactPayload { topic: string; fact: string }
export interface ContactPayload { name: string; role: string; phone: string | null; email: string | null; notes: string | null }
export type UpdateStatus = 'staged' | 'pending' | 'applied' | 'rejected' | 'expired';

export interface AgentUpdate {
  id: string;
  clientId: string;
  agentId: string;
  sessionId: string | null;
  proposedBy: string;
  kind: UpdateKind;
  payload: FactPayload | ContactPayload;
  status: UpdateStatus;
  approvalId: string | null;
  createdAt: Date;
}

export interface SenderRecord {
  name: string | null;
  roles: string[];
  /** What the business keeps on file about this person (client_people.metadata.notes), shown only in their own conversations. */
  notes?: string | null;
}

export interface PersonRecord {
  personId: string;
  name: string;
  phone: string | null;
  email?: string | null;
}

export interface ApprovalPayload {
  on_approve: { body: string };
  on_reject: { body: string };
  /** Agent updates to apply on YES (and reject on NO or expiry). */
  apply?: { update_ids: string[] };
}

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'edited';

export interface ApprovalRecord {
  id: string;
  clientId: string;
  agentId: string;
  conversationId: string;
  requester: string;
  code: string;
  actionType: string;
  summary: string;
  payload: ApprovalPayload;
  status: ApprovalStatus;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  decidedByName: string | null;
}

export interface NewApproval {
  clientId: string;
  agentId: string;
  conversationId: string;
  requester: string;
  code: string;
  actionType: string;
  summary: string;
  payload: ApprovalPayload;
  ttlHours: number;
}

export interface OutboxItem {
  id: string;
  clientId: string;
  agentId: string;
  channelId: string;
  conversationId: string;
  to: string;
  body: string;
  reason: string;
  attempts: number;
}

export interface ConversationRecord {
  channel: ChannelRecord;
  counterpart: string;
}

export interface StoredMessage {
  direction: 'in' | 'out';
  body: string;
  /** Channel the message went through; history can span a person's channels. */
  channel?: ChannelType;
}

/** What a contact card or email signature shows. */
export interface Persona {
  clientId: string;
  agentId: string;
  name: string;
  business: string;
  phone: string | null;
  email: string | null;
  /** Set when the agent has a photo: changes whenever the photo does (cache busting). */
  avatarVersion: string | null;
}

export interface Store {
  loadAgent(clientId: string, agentId: string): Promise<AgentRecord | null>;
  /** The person behind an address within this client, with their roles. */
  findSender(clientId: string, address: string): Promise<SenderRecord | null>;
  /** People of this client holding any of these roles. */
  listPeople(clientId: string, roles: string[]): Promise<PersonRecord[]>;
  loadConversation(clientId: string, conversationId: string): Promise<ConversationRecord | null>;
  loadChannel(clientId: string, channelId: string): Promise<ChannelRecord | null>;
  lastInboundAt(clientId: string, conversationId: string): Promise<Date | null>;

  /** Inserts an approval. Returns null if the code is already taken by a pending approval. */
  createApproval(a: NewApproval): Promise<ApprovalRecord | null>;
  /** Pending and not yet expired, oldest first. */
  pendingApprovals(clientId: string): Promise<ApprovalRecord[]>;
  pendingApprovalsForConversation(clientId: string, conversationId: string): Promise<ApprovalRecord[]>;
  /** Codes held by pending approvals, including expired ones not swept yet. */
  pendingCodes(clientId: string): Promise<string[]>;
  /** Most recent approval with this code, any status. */
  findApprovalByCode(clientId: string, code: string): Promise<ApprovalRecord | null>;
  /** Atomically moves a pending, unexpired approval to a decision. Null if someone got there first or it expired. */
  decideApproval(id: string, status: 'approved' | 'rejected' | 'edited', deciderPersonId: string, note: string | null): Promise<ApprovalRecord | null>;
  setReplacedBy(id: string, replacedById: string): Promise<void>;
  /** Marks due approvals expired and returns them (all clients). */
  expireDueApprovals(limit: number): Promise<ApprovalRecord[]>;

  enqueueOutbox(item: Omit<OutboxItem, 'id' | 'attempts'> & { sendAfter: Date }): Promise<void>;
  /** Claims due items for sending (all clients). */
  claimDueOutbox(limit: number): Promise<OutboxItem[]>;
  markOutboxSent(id: string, providerMessageId: string): Promise<void>;
  markOutboxFailed(id: string, error: string, retry: boolean): Promise<void>;
  /** Oldest first, plus the database time the history was read at. */
  recentMessages(clientId: string, conversationId: string, limit: number): Promise<{ messages: StoredMessage[]; asOf: Date }>;
  ensureConversation(channel: ChannelRecord, counterpart: string): Promise<string>;
  findChannel(type: ChannelType, address: string): Promise<ChannelRecord | null>;
  /** Public profile of an agent: name, business, addresses, photo version. */
  persona(agentId: string): Promise<Persona | null>;
  getAsset(agentId: string, kind: 'avatar'): Promise<{ contentType: string; bytes: Buffer; updatedAt: Date } | null>;
  setAsset(clientId: string, agentId: string, kind: 'avatar', contentType: string, bytes: Buffer): Promise<void>;
  /** True the first time for this agent and address: send the contact card now. */
  claimContactCard(clientId: string, agentId: string, address: string): Promise<boolean>;
  releaseContactCard(agentId: string, address: string): Promise<void>;
  /** Stores an inbound message. Returns null when provider_message_id was already seen (webhook retry). */
  recordInbound(msg: InboundRecord): Promise<{ conversationId: string; messageId: string } | null>;
  saveAttachments(clientId: string, messageId: string, files: NewAttachment[]): Promise<void>;
  /** Attachments on inbound messages the agent hasn't answered yet (since its last outbound), oldest first. */
  unansweredAttachments(clientId: string, conversationId: string): Promise<NewAttachment[]>;
  /** Metadata of the latest inbound email in a conversation, for threading replies. */
  lastInboundEmailMeta(clientId: string, conversationId: string): Promise<EmailMeta | null>;
  /** The agent's channel of a given type, e.g. its SMS number for texting staff. */
  findAgentChannel(clientId: string, agentId: string, type: ChannelType): Promise<ChannelRecord | null>;
  recordOutbound(msg: OutboundRecord): Promise<void>;
  audit(entry: AuditEntry): Promise<void>;
  recordUsage(e: UsageEvent): Promise<void>;

  // Learning and onboarding
  activeSession(clientId: string, agentId: string, address: string): Promise<OnboardingSession | null>;
  createSession(s: { clientId: string; agentId: string; address: string; channelType: ChannelType; questions: OnboardingQuestion[] }): Promise<OnboardingSession>;
  markCovered(sessionId: string, questionIds: string[]): Promise<void>;
  setSessionStatus(sessionId: string, status: 'submitted' | 'cancelled'): Promise<void>;
  createUpdate(u: { clientId: string; agentId: string; sessionId: string | null; proposedBy: string; kind: UpdateKind; payload: FactPayload | ContactPayload; status: 'staged' | 'pending' }): Promise<AgentUpdate>;
  listUpdates(clientId: string, filter: { ids?: string[]; sessionId?: string; status?: UpdateStatus }): Promise<AgentUpdate[]>;
  setUpdates(clientId: string, ids: string[], change: { status: UpdateStatus; approvalId?: string; decidedBy?: string }): Promise<void>;
  /** Appends lines to the agent's knowledge as one new profile version (who and why recorded). */
  appendKnowledge(clientId: string, agentId: string, text: string, actor: string, note: string): Promise<void>;
  /** Finds or creates the person (matching phone or email) and gives them the role for this client. */
  addClientPerson(clientId: string, p: { name: string; phone: string | null; email: string | null; role: string; notes: string | null }): Promise<string>;
}

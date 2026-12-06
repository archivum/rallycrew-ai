// In-memory Store for tests and dry runs. Mirrors the Postgres store's behaviour,
// including atomic approval decisions and history ordering by time.
import { randomUUID } from 'node:crypto';
import type {
  AgentRecord, AgentUpdate, ApprovalRecord, AuditEntry, UsageEvent, ChannelRecord, ContactPayload, EmailMeta, FactPayload, NewApproval, NewAttachment,
  OnboardingQuestion, OnboardingSession, OutboxItem, Store, StoredMessage, UpdateKind, UpdateStatus,
} from './types.js';
import type { ChannelType } from '../channels/types.js';

export interface MemoryPerson { id: string; name: string; phone: string | null; email?: string | null; otherEmails?: string[]; roles: string[]; notes?: string | null }

/** Same matching as Postgres: phone, main email or any other email, emails case-insensitive. */
const isPerson = (p: MemoryPerson, address: string) =>
  p.phone === address || p.email?.toLowerCase() === address.toLowerCase() || (p.otherEmails ?? []).some((e) => e.toLowerCase() === address.toLowerCase());
export interface MemoryAgent extends AgentRecord { id: string; clientId: string }

interface Msg extends StoredMessage { id: string; conversationId: string; t: number; providerMessageId: string | null; metadata: Record<string, unknown> }
interface Conv { id: string; channelId: string; counterpart: string }
interface Approval extends ApprovalRecord { decidedById: string | null; replacedBy: string | null }
interface Outbox extends OutboxItem { sendAfter: Date; status: 'pending' | 'sending' | 'sent' | 'failed'; providerMessageId?: string; error?: string }

export class MemoryStore implements Store {
  channels: ChannelRecord[] = [];
  assets = new Map<string, { contentType: string; bytes: Buffer; updatedAt: Date }>();
  cardsSent = new Set<string>();
  agents: MemoryAgent[] = [];
  people: (MemoryPerson & { clientId: string })[] = [];
  sessions: OnboardingSession[] = [];
  updates: AgentUpdate[] = [];
  /** Profile versions written through appendKnowledge, for tests. */
  knowledgeVersions: { agentId: string; knowledge: string; actor: string; note: string }[] = [];
  conversations: Conv[] = [];
  messages: Msg[] = [];
  approvals: Approval[] = [];
  outbox: Outbox[] = [];
  auditLog: AuditEntry[] = [];
  usage: UsageEvent[] = [];
  attachments: (NewAttachment & { clientId: string; messageId: string })[] = [];
  /** Test clock. Defaults to real time. */
  now: () => Date = () => new Date();
  private seq = 0;

  private tick(): number {
    // Strictly increasing, and never behind the clock, so ordering by time is stable.
    this.seq = Math.max(this.seq + 1, this.now().getTime());
    return this.seq;
  }

  /** Messages of one conversation, oldest first. */
  history(conversationId: string): StoredMessage[] {
    return this.messages.filter((m) => m.conversationId === conversationId).sort((a, b) => a.t - b.t)
      .map(({ direction, body }) => ({ direction, body }));
  }
  conversationWith(counterpart: string): string | undefined {
    return this.conversations.find((c) => c.counterpart === counterpart)?.id;
  }

  async persona(agentId: string) {
    const a = this.agents.find((x) => x.id === agentId);
    if (!a) return null;
    const ch = (t: string) => this.channels.find((c) => c.agentId === agentId && c.type === t)?.address ?? null;
    const asset = this.assets.get(`${agentId}:avatar`);
    const name = (a.config as { persona_name?: string } | null)?.persona_name ?? 'Your assistant';
    return { clientId: a.clientId, agentId, name, business: a.clientName, phone: ch('sms'), email: ch('email'), avatarVersion: asset ? String(asset.updatedAt.getTime()) : null };
  }
  async getAsset(agentId: string, kind: 'avatar') {
    return this.assets.get(`${agentId}:${kind}`) ?? null;
  }
  async setAsset(_clientId: string, agentId: string, kind: 'avatar', contentType: string, bytes: Buffer) {
    this.assets.set(`${agentId}:${kind}`, { contentType, bytes, updatedAt: this.now() });
  }
  async claimContactCard(_clientId: string, agentId: string, address: string) {
    const k = `${agentId}:${address}`;
    if (this.cardsSent.has(k)) return false;
    this.cardsSent.add(k);
    return true;
  }
  async releaseContactCard(agentId: string, address: string) {
    this.cardsSent.delete(`${agentId}:${address}`);
  }
  async findChannel(type: ChannelType, address: string) {
    return this.channels.find((c) => c.type === type && c.address === address) ?? null;
  }
  async loadChannel(clientId: string, channelId: string) {
    return this.channels.find((c) => c.id === channelId && c.clientId === clientId) ?? null;
  }
  async ensureConversation(channel: ChannelRecord, counterpart: string) {
    let conv = this.conversations.find((c) => c.channelId === channel.id && c.counterpart === counterpart);
    if (!conv) { conv = { id: randomUUID(), channelId: channel.id, counterpart }; this.conversations.push(conv); }
    return conv.id;
  }
  async loadConversation(clientId: string, conversationId: string) {
    const conv = this.conversations.find((c) => c.id === conversationId);
    const channel = conv && this.channels.find((c) => c.id === conv.channelId && c.clientId === clientId);
    return conv && channel ? { channel, counterpart: conv.counterpart } : null;
  }
  async recordInbound({ channel, from, body, providerMessageId, metadata }: { channel: ChannelRecord; from: string; body: string; providerMessageId: string; metadata?: Record<string, unknown> }) {
    if (this.messages.some((m) => m.providerMessageId === providerMessageId)) return null;
    const conversationId = await this.ensureConversation(channel, from);
    const id = randomUUID();
    this.messages.push({ id, conversationId, direction: 'in', body, providerMessageId, metadata: metadata ?? {}, t: this.tick() });
    return { conversationId, messageId: id };
  }
  async recordOutbound({ conversationId, body, providerMessageId, at }: { conversationId: string; body: string; providerMessageId: string; at?: Date }) {
    this.messages.push({ id: randomUUID(), conversationId, direction: 'out', body, providerMessageId, metadata: {}, t: at ? at.getTime() + 0.5 : this.tick() });
  }
  async unansweredAttachments(clientId: string, conversationId: string) {
    const msgs = this.messages.filter((m) => m.conversationId === conversationId);
    const lastOut = Math.max(-Infinity, ...msgs.filter((m) => m.direction === 'out').map((m) => m.t));
    const ids = new Set(msgs.filter((m) => m.direction === 'in' && m.t > lastOut).map((m) => m.id));
    return this.attachments.filter((a) => a.clientId === clientId && ids.has(a.messageId)).map(({ filename, contentType, content }) => ({ filename, contentType, content }));
  }
  async saveAttachments(clientId: string, messageId: string, files: NewAttachment[]) {
    for (const f of files) this.attachments.push({ ...f, clientId, messageId });
  }
  async lastInboundEmailMeta(_clientId: string, conversationId: string) {
    const m = this.messages.filter((x) => x.conversationId === conversationId && x.direction === 'in' && x.metadata.message_id)
      .sort((a, b) => a.t - b.t).at(-1);
    return m ? (m.metadata as EmailMeta) : null;
  }
  async findAgentChannel(clientId: string, agentId: string, type: ChannelType) {
    return this.channels.find((c) => c.clientId === clientId && c.agentId === agentId && c.type === type) ?? null;
  }
  async lastInboundAt(_clientId: string, conversationId: string) {
    const ts = this.messages.filter((m) => m.conversationId === conversationId && m.direction === 'in').map((m) => m.t);
    return ts.length ? new Date(Math.floor(Math.max(...ts))) : null;
  }
  async recentMessages(clientId: string, conversationId: string, limit: number) {
    const asOf = new Date(this.tick());
    const me = this.conversations.find((c) => c.id === conversationId);
    const agentOf = (c: Conv) => this.channels.find((ch) => ch.id === c.channelId);
    const person = me && this.people.find((p) => p.clientId === clientId && isPerson(p, me.counterpart));
    const convs = this.conversations.filter((c) => c.id === conversationId || (person && me && agentOf(c)?.agentId === agentOf(me)?.agentId
      && isPerson(person, c.counterpart)));
    const messages = this.messages.filter((m) => convs.some((c) => c.id === m.conversationId)).sort((a, b) => a.t - b.t)
      .map((m) => ({ direction: m.direction, body: m.body, channel: agentOf(convs.find((c) => c.id === m.conversationId)!)?.type }));
    return { messages: messages.slice(-limit), asOf };
  }
  async audit(entry: AuditEntry) { this.auditLog.push(entry); }
  async recordUsage(e: UsageEvent) { this.usage.push(e); }

  async loadAgent(clientId: string, agentId: string) {
    const a = this.agents.find((x) => x.id === agentId && x.clientId === clientId);
    return a ? { clientName: a.clientName, timezone: a.timezone, template: a.template, config: a.config, knowledge: a.knowledge, status: a.status ?? 'active' } : null;
  }
  async findSender(clientId: string, address: string) {
    const p = this.people.find((x) => x.clientId === clientId && isPerson(x, address));
    return p ? { name: p.name, roles: [...p.roles].sort(), notes: p.notes ?? null } : null;
  }
  async listPeople(clientId: string, roles: string[]) {
    return this.people.filter((p) => p.clientId === clientId && p.roles.some((r) => roles.includes(r)))
      .map((p) => ({ personId: p.id, name: p.name, phone: p.phone, email: p.email ?? null }));
  }

  private view(a: Approval): ApprovalRecord {
    const { decidedById, replacedBy, ...rest } = a;
    void replacedBy;
    return { ...rest, decidedByName: this.people.find((p) => p.id === decidedById)?.name ?? null };
  }
  private live(a: Approval) { return a.status === 'pending' && a.expiresAt > this.now(); }

  async createApproval(n: NewApproval) {
    if (this.approvals.some((a) => a.clientId === n.clientId && a.status === 'pending' && a.code === n.code)) return null;
    const now = this.now();
    const a: Approval = {
      id: randomUUID(), clientId: n.clientId, agentId: n.agentId, conversationId: n.conversationId, requester: n.requester,
      code: n.code, actionType: n.actionType, summary: n.summary, payload: n.payload, status: 'pending',
      createdAt: now, expiresAt: new Date(now.getTime() + n.ttlHours * 3_600_000), decidedAt: null, decidedByName: null,
      decidedById: null, replacedBy: null,
    };
    this.approvals.push(a);
    return this.view(a);
  }
  async pendingApprovals(clientId: string) {
    return this.approvals.filter((a) => a.clientId === clientId && this.live(a)).map((a) => this.view(a));
  }
  async pendingApprovalsForConversation(clientId: string, conversationId: string) {
    return this.approvals.filter((a) => a.clientId === clientId && a.conversationId === conversationId && this.live(a)).map((a) => this.view(a));
  }
  async pendingCodes(clientId: string) {
    return this.approvals.filter((a) => a.clientId === clientId && a.status === 'pending').map((a) => a.code);
  }
  async findApprovalByCode(clientId: string, code: string) {
    const found = this.approvals.filter((a) => a.clientId === clientId && a.code.toUpperCase() === code.toUpperCase()).at(-1);
    return found ? this.view(found) : null;
  }
  async decideApproval(id: string, status: 'approved' | 'rejected' | 'edited', personId: string) {
    const a = this.approvals.find((x) => x.id === id);
    if (!a || !this.live(a)) return null;
    Object.assign(a, { status, decidedAt: this.now(), decidedById: personId });
    return this.view(a);
  }
  async setReplacedBy(id: string, replacedBy: string) {
    const a = this.approvals.find((x) => x.id === id);
    if (a) a.replacedBy = replacedBy;
  }
  async expireDueApprovals(limit: number) {
    const due = this.approvals.filter((a) => a.status === 'pending' && a.expiresAt <= this.now()).slice(0, limit);
    for (const a of due) Object.assign(a, { status: 'expired', decidedAt: this.now() });
    return due.map((a) => this.view(a));
  }

  async enqueueOutbox(item: Omit<OutboxItem, 'id' | 'attempts'> & { sendAfter: Date }) {
    this.outbox.push({ ...item, id: randomUUID(), attempts: 0, status: 'pending' });
  }
  async claimDueOutbox(limit: number) {
    const due = this.outbox.filter((o) => o.status === 'pending' && o.sendAfter <= this.now()).slice(0, limit);
    for (const o of due) { o.status = 'sending'; o.attempts++; }
    return due.map(({ sendAfter, status, providerMessageId, error, ...item }) => { void sendAfter; void status; void providerMessageId; void error; return item; });
  }
  async markOutboxSent(id: string, providerMessageId: string) {
    const o = this.outbox.find((x) => x.id === id);
    if (o) Object.assign(o, { status: 'sent', providerMessageId });
  }
  async markOutboxFailed(id: string, error: string, retry: boolean) {
    const o = this.outbox.find((x) => x.id === id);
    if (o) Object.assign(o, { status: retry ? 'pending' : 'failed', error, sendAfter: new Date(this.now().getTime() + 300_000) });
  }

  async activeSession(clientId: string, agentId: string, address: string) {
    const person = this.people.find((p) => p.clientId === clientId && isPerson(p, address));
    return this.sessions.find((x) => x.clientId === clientId && x.agentId === agentId && x.status === 'active'
      && (x.address.toLowerCase() === address.toLowerCase() || (!!person && isPerson(person, x.address)))) ?? null;
  }
  async createSession(s: { clientId: string; agentId: string; address: string; channelType: ChannelType; questions: OnboardingQuestion[] }) {
    if (this.sessions.some((x) => x.agentId === s.agentId && x.status === 'active' && x.address.toLowerCase() === s.address.toLowerCase())) throw new Error('duplicate key: an onboarding session is already active');
    const session: OnboardingSession = { ...s, id: randomUUID(), covered: [], status: 'active', startedAt: this.now() };
    this.sessions.push(session);
    return session;
  }
  async markCovered(sessionId: string, questionIds: string[]) {
    const x = this.sessions.find((y) => y.id === sessionId);
    if (x) x.covered = [...new Set([...x.covered, ...questionIds])];
  }
  async setSessionStatus(sessionId: string, status: 'submitted' | 'cancelled') {
    const x = this.sessions.find((y) => y.id === sessionId);
    if (x) x.status = status;
  }
  async createUpdate(u: { clientId: string; agentId: string; sessionId: string | null; proposedBy: string; kind: UpdateKind; payload: FactPayload | ContactPayload; status: 'staged' | 'pending' }) {
    const update: AgentUpdate = { ...u, id: randomUUID(), approvalId: null, createdAt: new Date(this.tick()) };
    this.updates.push(update);
    return update;
  }
  async listUpdates(clientId: string, f: { ids?: string[]; sessionId?: string; status?: UpdateStatus }) {
    return this.updates.filter((x) => x.clientId === clientId && (!f.ids || f.ids.includes(x.id))
      && (!f.sessionId || x.sessionId === f.sessionId) && (!f.status || x.status === f.status));
  }
  async setUpdates(clientId: string, ids: string[], change: { status: UpdateStatus; approvalId?: string; decidedBy?: string }) {
    for (const x of this.updates) {
      if (x.clientId !== clientId || !ids.includes(x.id)) continue;
      x.status = change.status;
      if (change.approvalId) x.approvalId = change.approvalId;
    }
  }
  async appendKnowledge(clientId: string, agentId: string, text: string, actor: string, note: string) {
    const a = this.agents.find((x) => x.id === agentId && x.clientId === clientId);
    if (!a) return;
    a.knowledge = a.knowledge ? `${a.knowledge.trimEnd()}\n\n${text}` : text;
    this.knowledgeVersions.push({ agentId, knowledge: a.knowledge, actor, note });
  }
  async addClientPerson(clientId: string, p: { name: string; phone: string | null; email: string | null; role: string; notes: string | null }) {
    const existing = this.people.find((x) => x.clientId === clientId && ((p.phone && x.phone === p.phone) || (p.email && isPerson(x, p.email))));
    if (existing) {
      if (!existing.roles.includes(p.role)) existing.roles.push(p.role);
      existing.phone ??= p.phone;
      existing.email ??= p.email;
      if (p.notes) existing.notes = existing.notes ? `${existing.notes}\n${p.notes}` : p.notes;
      return existing.id;
    }
    const id = randomUUID();
    this.people.push({ id, clientId, name: p.name, phone: p.phone, email: p.email, roles: [p.role], notes: p.notes });
    return id;
  }
}

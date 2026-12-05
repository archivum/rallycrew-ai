import type { FastifyBaseLogger } from 'fastify';
import type { SendMessage } from './channels/index.js';
import type { ChannelRecord, Store } from './store/types.js';
import { formatLocalTime, isQuietHours, nextSendTime } from './quiet-hours.js';
import { replySubject } from './email-text.js';
import type { OutboundMessage } from './channels/index.js';

export interface DeliveryDeps {
  store: Store;
  sendMessage: SendMessage;
  now?: () => Date;
}

export interface Delivery {
  channel: ChannelRecord;
  conversationId: string;
  to: string;
  body: string;
  /** For the audit log, e.g. 'approval_approved'. */
  reason: string;
  timezone: string;
  /**
   * Respect quiet hours unless the person texted us within this many minutes (they're
   * awake and waiting). Leave undefined to send immediately regardless, e.g. to staff.
   */
  quietHoursGraceMinutes?: number;
  inReplyTo?: string;
  debugLabel?: string;
  /** Where the message sits in the conversation (see OutboundRecord.at). */
  at?: Date;
  /** Email subject when not replying in a thread (e.g. a first message to staff). */
  subject?: string;
  /** Extra fields for the audit entry. */
  auditDetail?: Record<string, unknown>;
}

/** Subject and threading headers for an email reply in this conversation. */
export async function emailThread(store: Store, clientId: string, conversationId: string, fallbackSubject?: string): Promise<OutboundMessage['email']> {
  const meta = await store.lastInboundEmailMeta(clientId, conversationId);
  if (!meta?.message_id) return { subject: fallbackSubject ?? 'Message from us' };
  return {
    subject: replySubject(meta.subject),
    inReplyTo: meta.message_id,
    references: [...(meta.references ?? []), meta.message_id],
  };
}

export type DeliveryResult = { sent: true } | { sent: false; deferredUntil: Date; local: string };

/** Sends a message now, or holds it in the outbox until quiet hours end. Either way it is audited. */
export async function deliver(deps: DeliveryDeps, d: Delivery): Promise<DeliveryResult> {
  const now = (deps.now ?? (() => new Date()))();
  // Quiet hours protect people's phones at night; email doesn't wake anyone.
  const isTextChannel = d.channel.type === 'sms' || d.channel.type === 'whatsapp';
  if (isTextChannel && d.quietHoursGraceMinutes !== undefined && isQuietHours(d.timezone, now)) {
    const last = await deps.store.lastInboundAt(d.channel.clientId, d.conversationId);
    const recentlyActive = last && now.getTime() - last.getTime() < d.quietHoursGraceMinutes * 60_000;
    if (!recentlyActive) {
      const sendAfter = nextSendTime(d.timezone, now);
      await deps.store.enqueueOutbox({
        clientId: d.channel.clientId, agentId: d.channel.agentId, channelId: d.channel.id,
        conversationId: d.conversationId, to: d.to, body: d.body, reason: d.reason, sendAfter,
      });
      await deps.store.audit({
        clientId: d.channel.clientId, agentId: d.channel.agentId, conversationId: d.conversationId, action: 'message_deferred',
        detail: { reason: d.reason, to: d.to, send_after: sendAfter.toISOString(), why: 'quiet hours' },
      });
      return { sent: false, deferredUntil: sendAfter, local: formatLocalTime(d.timezone, sendAfter) };
    }
  }
  const email = d.channel.type === 'email' ? await emailThread(deps.store, d.channel.clientId, d.conversationId, d.subject) : undefined;
  const sent = await deps.sendMessage({ channel: d.channel.type, from: d.channel.address, to: d.to, body: d.body, providerRef: d.channel.providerRef, debugLabel: d.debugLabel, email });
  await deps.store.recordOutbound({ clientId: d.channel.clientId, conversationId: d.conversationId, body: d.body, providerMessageId: sent.providerMessageId, at: d.at, metadata: email ? { subject: email.subject } : undefined });
  await deps.store.audit({
    clientId: d.channel.clientId, agentId: d.channel.agentId, conversationId: d.conversationId, action: 'send_message',
    detail: { reason: d.reason, channel: d.channel.type, to: d.to, provider_message_id: sent.providerMessageId, in_reply_to: d.inReplyTo ?? null, ...d.auditDetail },
  });
  return { sent: true };
}

/** Sends outbox items whose time has come. Called by the background sweeper. */
export async function flushOutbox(deps: DeliveryDeps, log: FastifyBaseLogger, limit = 50): Promise<number> {
  const items = await deps.store.claimDueOutbox(limit);
  for (const item of items) {
    try {
      const channel = await deps.store.loadChannel(item.clientId, item.channelId);
      if (!channel) throw new Error('channel no longer exists');
      const email = channel.type === 'email' ? await emailThread(deps.store, item.clientId, item.conversationId) : undefined;
      const sent = await deps.sendMessage({ channel: channel.type, from: channel.address, to: item.to, body: item.body, providerRef: channel.providerRef, debugLabel: `held until morning: ${item.reason}`, email });
      await deps.store.markOutboxSent(item.id, sent.providerMessageId);
      await deps.store.recordOutbound({ clientId: item.clientId, conversationId: item.conversationId, body: item.body, providerMessageId: sent.providerMessageId, metadata: email ? { subject: email.subject } : undefined });
      await deps.store.audit({
        clientId: item.clientId, agentId: item.agentId, conversationId: item.conversationId, action: 'send_message',
        detail: { reason: item.reason, channel: channel.type, to: item.to, provider_message_id: sent.providerMessageId, outbox_id: item.id },
      });
    } catch (err) {
      const retry = item.attempts < 3;
      log.error({ client_id: item.clientId, err, outbox_id: item.id, retry }, 'outbox send failed');
      await deps.store.markOutboxFailed(item.id, (err as Error).message, retry);
    }
  }
  return items.length;
}

/**
 * Contacts a staff member (owner, approver) for an agent: by text on the agent's SMS
 * number when both exist, otherwise by email from the agent's email address. Staff
 * alerts never go through the channel the customer happened to use.
 */
export async function contactStaff(
  deps: DeliveryDeps,
  agent: { clientId: string; agentId: string; timezone: string },
  person: { phone: string | null; email?: string | null },
  body: string,
  opts: { reason: string; debugLabel?: string; subject?: string; respectQuietHours?: boolean; auditDetail?: Record<string, unknown> },
): Promise<boolean> {
  const sms = person.phone ? await deps.store.findAgentChannel(agent.clientId, agent.agentId, 'sms') : null;
  const emailCh = !sms && person.email ? await deps.store.findAgentChannel(agent.clientId, agent.agentId, 'email') : null;
  const channel = sms ?? emailCh;
  const to = sms ? person.phone! : person.email;
  if (!channel || !to) return false;
  const conversationId = await deps.store.ensureConversation(channel, to);
  await deliver(deps, {
    channel, conversationId, to, body, reason: opts.reason, timezone: agent.timezone,
    quietHoursGraceMinutes: opts.respectQuietHours ? 0 : undefined, debugLabel: opts.debugLabel, subject: opts.subject, auditDetail: opts.auditDetail,
  });
  return true;
}

import type { FastifyBaseLogger } from 'fastify';
import type { SendMessage } from './channels/index.js';
import type { ChannelRecord, Store } from './store/types.js';
import { formatLocalTime, isQuietHours, nextSendTime } from './quiet-hours.js';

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
}

export type DeliveryResult = { sent: true } | { sent: false; deferredUntil: Date; local: string };

/** Sends a message now, or holds it in the outbox until quiet hours end. Either way it is audited. */
export async function deliver(deps: DeliveryDeps, d: Delivery): Promise<DeliveryResult> {
  const now = (deps.now ?? (() => new Date()))();
  if (d.quietHoursGraceMinutes !== undefined && isQuietHours(d.timezone, now)) {
    const last = await deps.store.lastInboundAt(d.channel.clientId, d.conversationId);
    const recentlyActive = last && now.getTime() - last.getTime() < d.quietHoursGraceMinutes * 60_000;
    if (!recentlyActive) {
      const sendAfter = nextSendTime(d.timezone, now);
      await deps.store.enqueueOutbox({
        clientId: d.channel.clientId, agentId: d.channel.agentId, channelId: d.channel.id,
        conversationId: d.conversationId, to: d.to, body: d.body, reason: d.reason, sendAfter,
      });
      await deps.store.audit({
        clientId: d.channel.clientId, agentId: d.channel.agentId, action: 'message_deferred',
        detail: { reason: d.reason, to: d.to, send_after: sendAfter.toISOString(), why: 'quiet hours' },
      });
      return { sent: false, deferredUntil: sendAfter, local: formatLocalTime(d.timezone, sendAfter) };
    }
  }
  const sent = await deps.sendMessage({ channel: d.channel.type, from: d.channel.address, to: d.to, body: d.body, providerRef: d.channel.providerRef, debugLabel: d.debugLabel });
  await deps.store.recordOutbound({ clientId: d.channel.clientId, conversationId: d.conversationId, body: d.body, providerMessageId: sent.providerMessageId });
  await deps.store.audit({
    clientId: d.channel.clientId, agentId: d.channel.agentId, action: 'send_message',
    detail: { reason: d.reason, channel: d.channel.type, to: d.to, provider_message_id: sent.providerMessageId, in_reply_to: d.inReplyTo ?? null },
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
      const sent = await deps.sendMessage({ channel: channel.type, from: channel.address, to: item.to, body: item.body, providerRef: channel.providerRef, debugLabel: `held until morning: ${item.reason}` });
      await deps.store.markOutboxSent(item.id, sent.providerMessageId);
      await deps.store.recordOutbound({ clientId: item.clientId, conversationId: item.conversationId, body: item.body, providerMessageId: sent.providerMessageId });
      await deps.store.audit({
        clientId: item.clientId, agentId: item.agentId, action: 'send_message',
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

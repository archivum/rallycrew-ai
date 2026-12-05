import type { ChannelType, SendMessage } from './types.js';

export type { ChannelType, OutboundMessage, SendMessage, SendResult } from './types.js';

/** Routes sendMessage({ channel, ... }) to the adapter registered for that channel. */
export function createSendMessage(adapters: Partial<Record<ChannelType, SendMessage>>): SendMessage {
  return async (msg) => {
    const adapter = adapters[msg.channel];
    if (!adapter) throw new Error(`No adapter for channel ${msg.channel}`);
    return adapter(msg);
  };
}

/**
 * When enabled, prefixes each outgoing message with its debug label, e.g. "[Kira → guest] ...".
 * With `only`, labels go just to those addresses (the Rally Crew team testing), so clients
 * never see them.
 */
export function withDebugLabels(send: SendMessage, enabled: boolean, only: string[] = []): SendMessage {
  if (!enabled && only.length === 0) return send;
  const allow = new Set(only.map((a) => a.trim().toLowerCase()).filter(Boolean));
  return (msg) => {
    const labelled = msg.debugLabel && (allow.size === 0 || allow.has(msg.to.toLowerCase()));
    return send(labelled ? { ...msg, body: `[${msg.debugLabel}] ${msg.body}` } : msg);
  };
}

/** The role to show for a person in debug labels. */
export function roleLabel(roles: string[]): string {
  for (const r of ['owner', 'guest', 'tenant', 'customer', 'worker', 'staff', 'approver']) if (roles.includes(r)) return r;
  return 'unknown number';
}

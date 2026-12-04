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

/** When enabled, prefixes each outgoing text with its debug label, e.g. "[Kira → guest] ...". */
export function withDebugLabels(send: SendMessage, enabled: boolean): SendMessage {
  if (!enabled) return send;
  return (msg) => send(msg.debugLabel ? { ...msg, body: `[${msg.debugLabel}] ${msg.body}` } : msg);
}

/** The role to show for a person in debug labels. */
export function roleLabel(roles: string[]): string {
  for (const r of ['owner', 'guest', 'tenant', 'customer', 'worker', 'staff', 'approver']) if (roles.includes(r)) return r;
  return 'unknown number';
}

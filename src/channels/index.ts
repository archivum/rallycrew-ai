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

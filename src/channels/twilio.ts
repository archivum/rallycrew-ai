import twilio from 'twilio';
import type { OutboundMessage, SendResult } from './types.js';

/** Sends SMS through the parent account, or through the subaccount named in providerRef. */
export function createTwilioSender(accountSid: string, authToken: string) {
  const clients = new Map<string, twilio.Twilio>();
  const clientFor = (subaccountSid?: string | null) => {
    const key = subaccountSid || accountSid;
    let c = clients.get(key);
    if (!c) {
      c = twilio(accountSid, authToken, { accountSid: key });
      clients.set(key, c);
    }
    return c;
  };

  return async (msg: OutboundMessage): Promise<SendResult> => {
    if (msg.channel !== 'sms') throw new Error(`Twilio adapter does not handle channel ${msg.channel} yet`);
    const sent = await clientFor(msg.providerRef).messages.create({ from: msg.from, to: msg.to, body: msg.body, ...(msg.mediaUrls?.length ? { mediaUrl: msg.mediaUrls } : {}) });
    return { providerMessageId: sent.sid };
  };
}

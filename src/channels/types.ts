export type ChannelType = 'sms' | 'whatsapp' | 'email';

export interface OutboundMessage {
  channel: ChannelType;
  /** Our address on that channel (E.164 number or email). */
  from: string;
  /** Recipient address. */
  to: string;
  body: string;
  /** Provider-specific routing, e.g. the Twilio subaccount SID that owns `from`. */
  providerRef?: string | null;
  /** Testing aid: "[Kira → guest]" prefix, added at send time when DEBUG_LABELS=true. Never stored. */
  debugLabel?: string;
  /** Email only: subject and threading headers. */
  email?: { subject: string; inReplyTo?: string; references?: string[]; fromName?: string; html?: string; bcc?: string[] };
  /** MMS media (e.g. a contact card), fetched by the provider. */
  mediaUrls?: string[];
}

export interface SendResult {
  providerMessageId: string;
}

/** The one interface every channel sits behind. Swapping a provider means swapping an adapter. */
export type SendMessage = (msg: OutboundMessage) => Promise<SendResult>;

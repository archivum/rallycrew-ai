// Pure: turns a parsed email into the JSON the platform's /webhooks/email expects.
// Kept free of Worker and postal-mime imports so the platform's tests can run it.

export interface ParsedEmail {
  from?: { address?: string; name?: string };
  to?: { address?: string; name?: string; group?: { address?: string }[] }[];
  cc?: { address?: string; name?: string; group?: { address?: string }[] }[];
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  text?: string;
  html?: string;
  headers?: { key: string; value: string }[];
  attachments?: { filename?: string | null; mimeType?: string; content: ArrayBuffer | Uint8Array | string }[];
}

export interface Envelope { from: string; to: string }

/** Room left for attachments in one POST (the platform accepts 25 MB of JSON; base64 adds a third). */
export const MAX_ATTACHMENT_TOTAL = 15 * 1024 * 1024;

function header(email: ParsedEmail, key: string): string | undefined {
  return email.headers?.find((h) => h.key.toLowerCase() === key)?.value;
}

/** Vacation replies, bounces and bulk mail: answering them starts mail loops. */
export function isAutomatic(email: ParsedEmail): boolean {
  const auto = header(email, 'auto-submitted');
  if (auto && auto.trim().toLowerCase() !== 'no') return true;
  const precedence = header(email, 'precedence')?.trim().toLowerCase();
  if (precedence && ['bulk', 'junk', 'list', 'auto_reply'].includes(precedence)) return true;
  return !!(header(email, 'x-autoreply') || header(email, 'x-autorespond') || header(email, 'x-auto-response-suppress')?.match(/all|oof|autoreply/i));
}

function toBase64(content: ArrayBuffer | Uint8Array | string): { b64: string; size: number } {
  if (typeof content === 'string') return { b64: btoa(unescape(encodeURIComponent(content))), size: content.length };
  const bytes = content instanceof Uint8Array ? content : new Uint8Array(content);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { b64: btoa(bin), size: bytes.length };
}

/** Addresses from a To/Cc header (groups flattened), lowercased. */
function addresses(list: ParsedEmail['to']): string[] {
  return (list ?? []).flatMap((a) => (a.group ? a.group.map((g) => g.address) : [a.address])).filter((x): x is string => !!x).map((x) => x.toLowerCase());
}

export function buildPayload(envelope: Envelope, email: ParsedEmail) {
  let budget = MAX_ATTACHMENT_TOTAL;
  const attachments: { filename: string; content_type: string; content: string }[] = [];
  const skipped: string[] = [];
  for (const a of email.attachments ?? []) {
    const { b64, size } = toBase64(a.content);
    const name = a.filename || 'attachment';
    if (size > budget) { skipped.push(name); continue; }
    budget -= size;
    attachments.push({ filename: name, content_type: a.mimeType || 'application/octet-stream', content: b64 });
  }
  return {
    to: envelope.to.toLowerCase(),
    from: envelope.from.toLowerCase(),
    from_name: email.from?.name || null,
    subject: email.subject ?? null,
    message_id: email.messageId ?? null,
    in_reply_to: email.inReplyTo ?? null,
    references: (email.references ?? '').split(/\s+/).filter(Boolean),
    text: email.text ?? null,
    html: email.html ?? null,
    auto_submitted: isAutomatic(email),
    // Who the mail was written to: Kira only replies when she's in To, and reads along when CC'd or BCC'd.
    header_to: addresses(email.to),
    header_cc: addresses(email.cc),
    attachments,
    skipped_attachments: skipped,
  };
}

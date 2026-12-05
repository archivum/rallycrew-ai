// Turning an inbound email into the text the agent reads.

/** Rough HTML to text for emails that have no text part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Drops the quoted history under a reply ("On ... wrote:", "> ..." lines, Outlook's
 * "-----Original Message-----" / "From: ... Sent: ..." block). The conversation history
 * already has those messages, so leaving them in would repeat everything.
 */
const FORWARD_MARKER = /^\s*(-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message:)\s*$/i;
export const isForwardSubject = (subject?: string) => /^\s*(fwd?|fw)\s*:/i.test(subject ?? '');

/**
 * Forwarded mail is the opposite of a quoted reply: the forwarded part is the news.
 * Everything from a forward marker on is kept as is; an Outlook forward (FW: subject,
 * no marker) is kept whole.
 */
export function stripQuotedReply(text: string, subject?: string): string {
  const clean = text.replace(/\r\n/g, '\n');
  if (isForwardSubject(subject) && !clean.split('\n').some((l) => FORWARD_MARKER.test(l))) return clean.replace(/\n{3,}/g, '\n\n').trim();
  const lines = clean.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1] ?? '';
    if (FORWARD_MARKER.test(line)) { out.push(...lines.slice(i)); break; }
    if (/^\s*On .+wrote:\s*$/i.test(line) || /^\s*On .+$/i.test(line) && /wrote:\s*$/i.test(next)) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line)) break;
    if (/^\s*From:\s.+/i.test(line) && /^\s*(Sent|Date):\s.+/i.test(next)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function replySubject(subject: string | undefined): string {
  const s = (subject ?? '').trim();
  if (!s) return 'Re: your message';
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

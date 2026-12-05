// Pictures, PDFs and contact cards sent by MMS. Twilio hosts them behind the account's
// credentials; we fetch them while handling the webhook.
import type { NewAttachment } from '../store/types.js';

export const VCARD_TYPES = ['text/vcard', 'text/x-vcard', 'text/directory'];
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

/** "Dave Plumber, +19055550199, dave@example.com" from a vCard (one or several cards). */
export function describeVCards(text: string): string[] {
  const unfolded = text.replace(/\r\n|\r/g, '\n').replace(/\n[ \t]/g, '');
  const cards = unfolded.split(/BEGIN:VCARD/i).slice(1);
  return cards.map((card) => {
    const lines = card.split('\n');
    const values = (prop: string) => lines
      .filter((l) => new RegExp(`^(item\\d+\\.)?${prop}[;:]`, 'i').test(l))
      .map((l) => l.slice(l.indexOf(':') + 1).replace(/\\([,;\\n])/gi, (_, c: string) => (c.toLowerCase() === 'n' ? ' ' : c)).trim())
      .filter(Boolean);
    let name = values('FN')[0];
    if (!name) {
      const [last = '', first = ''] = (values('N')[0] ?? '').split(';');
      name = `${first} ${last}`.trim();
    }
    const org = values('ORG')[0]?.replace(/;+$/, '').replace(/;/g, ', ');
    const parts = [name || 'Unnamed contact', ...(org && org !== name ? [org] : []), ...values('TEL'), ...values('EMAIL'), ...values('NOTE').map((n) => `note: ${n}`)];
    return parts.join(', ');
  }).filter(Boolean);
}

export interface MmsResult {
  /** Lines appended to the message text, e.g. "[Shared contact: ...]". */
  notes: string[];
  /** Files kept for the agent to read (photos, PDFs). */
  files: NewAttachment[];
}

/** Fetches every MediaUrlN of a webhook. Never throws: unreadable media becomes a note. */
export async function fetchMms(
  params: Record<string, string>,
  auth: { accountSid: string; authToken: string },
  fetchImpl: typeof fetch = fetch,
): Promise<MmsResult> {
  const out: MmsResult = { notes: [], files: [] };
  const n = Math.min(Number(params.NumMedia ?? 0) || 0, 10);
  for (let i = 0; i < n; i++) {
    const url = params[`MediaUrl${i}`];
    const type = (params[`MediaContentType${i}`] ?? 'application/octet-stream').split(';')[0].trim().toLowerCase();
    if (!url) continue;
    try {
      const res = await fetchImpl(url, {
        headers: { authorization: `Basic ${Buffer.from(`${auth.accountSid}:${auth.authToken}`).toString('base64')}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`media fetch ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_MEDIA_BYTES) throw new Error('media too large');
      if (VCARD_TYPES.includes(type) || /^BEGIN:VCARD/i.test(bytes.subarray(0, 20).toString())) {
        const cards = describeVCards(bytes.toString('utf8'));
        out.notes.push(...(cards.length ? cards.map((c) => `[Shared contact: ${c}]`) : ['[Shared a contact card that was empty]']));
      } else {
        const ext = type.split('/')[1]?.replace('jpeg', 'jpg') ?? 'bin';
        const filename = `${type.startsWith('image/') ? 'photo' : 'file'}-${i + 1}.${ext}`;
        out.files.push({ filename, contentType: type, content: bytes });
        out.notes.push(`[Attached: ${filename}]`);
      }
    } catch {
      out.notes.push(`[Sent ${VCARD_TYPES.includes(type) ? 'a contact card' : 'a file'} that couldn't be opened]`);
    }
  }
  return out;
}

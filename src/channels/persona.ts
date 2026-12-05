// The persona's face on every channel: a photo signature on emails, and a contact card
// (name, number, email, photo) with the first text to each number, so phones show her
// photo once saved. Sits in front of the adapters, like debug labels.
import type { Persona, Store } from '../store/types.js';
import type { SendMessage } from './types.js';

export const avatarUrl = (baseUrl: string, p: Persona) => `${baseUrl}/p/${p.agentId}/avatar.jpg?v=${p.avatarVersion}`;
export const contactCardUrl = (baseUrl: string, p: Persona) => `${baseUrl}/p/${p.agentId}/contact.vcf?v=${p.avatarVersion}`;

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The email as HTML: the text, then a signature with her photo in place of the plain sign-off. */
export function emailHtml(body: string, p: Persona, photoUrl: string): string {
  const lines = body.replace(/\r\n/g, '\n').trimEnd().split('\n');
  const same = (a: string | undefined, b: string) => (a ?? '').trim().replace(/[,.]$/, '').toLowerCase() === b.trim().toLowerCase();
  // Drop the model's "Kira / Le Chi" sign-off: the signature says it, with her face.
  if (same(lines.at(-1), p.business) && same(lines.at(-2), p.name)) lines.splice(-2);
  else if (same(lines.at(-1), p.name)) lines.splice(-1);
  const text = lines.join('\n').trim();
  const paragraphs = text.split(/\n{2,}/).map((para) => `<p style="margin:0 0 14px">${esc(para).replace(/\n/g, '<br>')}</p>`).join('\n');
  return `<!DOCTYPE html><html><body style="margin:0;padding:0">
<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1f2328;max-width:600px">
${paragraphs}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px"><tr>
<td style="padding-right:12px;vertical-align:middle"><img src="${esc(photoUrl)}" width="56" height="56" alt="${esc(p.name)}" style="display:block;width:56px;height:56px;border-radius:28px;object-fit:cover"></td>
<td style="vertical-align:middle;font-size:14px;line-height:1.4"><strong style="font-size:15px">${esc(p.name)}</strong><br><span style="color:#59636e">${esc(p.business)}</span></td>
</tr></table>
</div></body></html>`;
}

/** vCard 3.0 with an embedded photo, folded at 75 characters. */
export function contactCard(p: Persona, photo: { contentType: string; bytes: Buffer } | null): string {
  const v = (s: string) => s.replace(/\\/g, '\\\\').replace(/[,;]/g, (m) => `\\${m}`).replace(/\n/g, '\\n');
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `N:;${v(p.name)};;;`, `FN:${v(p.name)}`, `ORG:${v(p.business)}`];
  if (p.phone) lines.push(`TEL;TYPE=CELL:${p.phone}`);
  if (p.email) lines.push(`EMAIL;TYPE=INTERNET:${p.email}`);
  if (photo) lines.push(`PHOTO;ENCODING=b;TYPE=${photo.contentType.includes('png') ? 'PNG' : 'JPEG'}:${photo.bytes.toString('base64')}`);
  lines.push('END:VCARD');
  const fold = (l: string) => (l.length <= 75 ? l : [l.slice(0, 75), ...(l.slice(75).match(/.{1,74}/g) ?? []).map((x) => ` ${x}`)].join('\r\n'));
  return lines.map(fold).join('\r\n') + '\r\n';
}

type Log = { warn: (obj: object, msg: string) => void };

export function withPersona(send: SendMessage, deps: { store: Store; baseUrl: string; log?: Log }): SendMessage {
  const { store, baseUrl, log } = deps;
  const find = async (type: 'email' | 'sms', from: string) => {
    try {
      const ch = await store.findChannel(type, from);
      const p = ch ? await store.persona(ch.agentId) : null;
      return p?.avatarVersion ? p : null;
    } catch (err) {
      log?.warn({ client_id: null, err }, 'persona lookup failed; sending without photo');
      return null;
    }
  };
  return async (msg) => {
    if (msg.channel === 'email' && msg.email && !msg.email.html) {
      const p = await find('email', msg.from);
      return send(p ? { ...msg, email: { ...msg.email, html: emailHtml(msg.body, p, avatarUrl(baseUrl, p)) } } : msg);
    }
    if (msg.channel === 'sms' && !msg.mediaUrls?.length) {
      const p = await find('sms', msg.from);
      if (p && await store.claimContactCard(p.clientId, p.agentId, msg.to)) {
        try {
          return await send({ ...msg, mediaUrls: [contactCardUrl(baseUrl, p)] });
        } catch (err) {
          await store.releaseContactCard(p.agentId, msg.to).catch(() => {});
          throw err;
        }
      }
    }
    return send(msg);
  };
}

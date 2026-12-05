import type { OutboundMessage, SendResult } from './types.js';

type Fetch = typeof fetch;

interface CloudflareResponse {
  success: boolean;
  errors?: { code: number; message: string }[];
  result?: { message_id?: string; permanent_bounces?: string[]; suppressed_recipients?: string[] } | null;
}

/**
 * Outbound email through Cloudflare Email Service's REST API.
 * https://developers.cloudflare.com/email-service/api/send-emails/rest-api/
 * The token needs the "Email Sending: Edit" permission, and the From domain must be onboarded.
 */
export function createCloudflareEmailSender(accountId: string, apiToken: string, fetchImpl: Fetch = fetch) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/email/sending/send`;
  return async (msg: OutboundMessage): Promise<SendResult> => {
    if (msg.channel !== 'email') throw new Error(`Cloudflare email adapter cannot send ${msg.channel}`);
    const headers: Record<string, string> = {};
    if (msg.email?.inReplyTo) headers['In-Reply-To'] = msg.email.inReplyTo;
    if (msg.email?.references?.length) headers['References'] = msg.email.references.join(' ');
    const body = {
      from: msg.from,
      to: msg.to,
      subject: msg.email?.subject ?? '(no subject)',
      text: msg.body,
      ...(msg.email?.html ? { html: msg.email.html } : {}),
      ...(msg.email?.bcc?.length ? { bcc: msg.email.bcc } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    };
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as CloudflareResponse | null;
    if (!res.ok || !json?.success) {
      const err = json?.errors?.[0];
      throw new Error(`Cloudflare email send failed (${res.status}): ${err ? `${err.code} ${err.message}` : 'no error body'}`);
    }
    const bounced = [...(json.result?.permanent_bounces ?? []), ...(json.result?.suppressed_recipients ?? [])];
    if (bounced.includes(msg.to)) throw new Error(`Cloudflare email not delivered: ${msg.to} bounced or is suppressed`);
    return { providerMessageId: json.result?.message_id ?? `cf-${Date.now()}` };
  };
}

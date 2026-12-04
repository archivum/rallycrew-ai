// Cloudflare Email Worker: Email Routing hands every message for *@agents.rallycrew.ai
// to this Worker, which parses it and POSTs it to the platform.
import PostalMime from 'postal-mime';
import { buildPayload } from './payload';

interface Env {
  /** e.g. https://rallycrew-ai-production.up.railway.app */
  PLATFORM_URL: string;
  /** Same value as the platform's EMAIL_WEBHOOK_SECRET (set with `wrangler secret put`). */
  EMAIL_WEBHOOK_SECRET: string;
}

export default {
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    // message.raw can only be read once.
    const parsed = await PostalMime.parse(message.raw);
    const payload = buildPayload({ from: message.from, to: message.to }, parsed);

    const res = await fetch(`${env.PLATFORM_URL.replace(/\/+$/, '')}/webhooks/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.EMAIL_WEBHOOK_SECRET}` },
      body: JSON.stringify(payload),
    });

    if (res.status === 404) {
      // No agent at this address: bounce, so the sender knows.
      message.setReject('No such recipient');
      return;
    }
    if (!res.ok) {
      // Throwing fails delivery; the platform dedupes by Message-ID if it is retried.
      throw new Error(`platform returned ${res.status}: ${await res.text().catch(() => '')}`);
    }
  },
} satisfies ExportedHandler<Env>;

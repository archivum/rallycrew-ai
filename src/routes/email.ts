import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../store/types.js';
import type { InboundJob } from '../agent/handle-inbound.js';
import { htmlToText, stripQuotedReply } from '../email-text.js';

/** What the Cloudflare Worker (workers/email) POSTs for each inbound email. */
export interface InboundEmailPayload {
  /** Envelope recipient: the agent's address. */
  to: string;
  /** Envelope sender. */
  from: string;
  from_name?: string | null;
  subject?: string | null;
  message_id?: string | null;
  in_reply_to?: string | null;
  references?: string[];
  text?: string | null;
  html?: string | null;
  /** True for vacation replies, bounces and list mail (Auto-Submitted / Precedence headers). */
  auto_submitted?: boolean;
  /** Addresses in the To and Cc headers (not the envelope). Missing from older Workers. */
  header_to?: string[];
  header_cc?: string[];
  attachments?: { filename: string; content_type: string; content: string /* base64 */ }[];
}

export interface EmailRouteDeps {
  store: Store;
  emailWebhookSecret: string | null;
  onInbound: (job: InboundJob, log: FastifyInstance['log']) => Promise<void>;
  runInBackground?: (work: () => Promise<void>) => void;
}

/** Attachments are kept for later milestones (utility bills); the agent only sees their names. */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_BODY_CHARS = 12_000;
const OWN_DOMAIN = /@agents\.rallycrew\.ai$/i;

function secretMatches(header: string | undefined, secret: string): boolean {
  const given = header?.startsWith('Bearer ') ? header.slice(7) : '';
  // Hash both so the comparison is constant-time regardless of length.
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(secret).digest();
  return given.length > 0 && timingSafeEqual(a, b);
}

const kb = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export async function emailRoutes(app: FastifyInstance, deps: EmailRouteDeps) {
  const runInBackground = deps.runInBackground ?? ((work) => void work());

  app.post('/webhooks/email', { bodyLimit: 25 * 1024 * 1024 }, async (req, reply) => {
    if (!deps.emailWebhookSecret || !secretMatches(req.headers.authorization, deps.emailWebhookSecret)) {
      req.log.warn({ client_id: null }, 'rejected email webhook: bad secret');
      return reply.code(401).send({ ok: false, error: 'unauthorized' });
    }
    const p = req.body as InboundEmailPayload | undefined;
    if (!p || typeof p.to !== 'string' || typeof p.from !== 'string') {
      return reply.code(400).send({ ok: false, error: 'missing to/from' });
    }
    const to = p.to.trim().toLowerCase();
    const from = p.from.trim().toLowerCase();

    const channel = await deps.store.findChannel('email', to);
    if (!channel) {
      req.log.warn({ client_id: null, to }, 'inbound email to unknown address');
      // The Worker rejects the message, so the sender gets a bounce instead of silence.
      return reply.code(404).send({ ok: false, error: 'unknown address' });
    }
    const log = req.log.child({ client_id: channel.clientId, agent: `${channel.clientSlug}.${channel.agentSlug}` });

    // Never answer robots or ourselves: that's how mail loops start.
    if (p.auto_submitted || OWN_DOMAIN.test(from) || /^(mailer-daemon|postmaster|no-?reply)@/i.test(from)) {
      log.info({ from, subject: p.subject }, 'ignored automatic email');
      // Keep the text: account sign-ups (Google, Gravatar) send verification codes and links here.
      const text = (p.text?.trim() || (p.html ? htmlToText(p.html) : '')).slice(0, 4000);
      await deps.store.audit({ clientId: channel.clientId, agentId: channel.agentId, action: 'email_ignored', detail: { from, subject: p.subject ?? null, why: 'automatic', text } });
      return { ok: true, ignored: true };
    }

    const fullText = (p.text?.trim() || (p.html ? htmlToText(p.html) : '')).trim();
    const stripped = stripQuotedReply(fullText, p.subject ?? undefined) || fullText;
    // Forwarded newsletters and bills can be long: keep the agent's context bounded.
    const replyText = stripped.length > MAX_BODY_CHARS ? `${stripped.slice(0, MAX_BODY_CHARS)}\n[...trimmed, ${kb(stripped.length)} of text in total]` : stripped;
    const files = (p.attachments ?? []).map((a) => ({ filename: a.filename || 'attachment', contentType: a.content_type || 'application/octet-stream', content: Buffer.from(a.content ?? '', 'base64') }));
    const kept = files.filter((f) => f.content.length > 0 && f.content.length <= MAX_ATTACHMENT_BYTES);

    const subject = p.subject?.trim() ?? '';
    const isReply = !!p.in_reply_to || /^re:/i.test(subject);
    // CC'd or BCC'd: Kira reads along (the email joins the history) but never replies.
    const headerTo = (p.header_to ?? []).map((a) => a.toLowerCase());
    const observed = headerTo.length > 0 && !headerTo.includes(to.toLowerCase());
    const others = headerTo.filter((a) => a !== from.toLowerCase());
    const parts = [
      observed ? `[CC'd for your information: this email was written to ${others.join(', ') || 'someone else'}, not to you. Don't reply to it; use it as context.]` : '',
      subject && !isReply ? `Subject: ${subject}` : '',
      replyText || '(no text)',
      files.length ? `[Attached: ${files.map((f) => `${f.filename} (${kb(f.content.length)})`).join(', ')}]` : '',
    ].filter(Boolean);
    const body = parts.join('\n\n');

    // Message-ID makes Worker retries idempotent; fall back to a content hash.
    const providerMessageId = p.message_id?.trim()
      || `sha256:${createHash('sha256').update(`${from}\n${to}\n${subject}\n${fullText}`).digest('hex')}`;

    const inbound = await deps.store.recordInbound({
      channel, from, body, providerMessageId,
      metadata: {
        subject, message_id: p.message_id ?? null, in_reply_to: p.in_reply_to ?? null,
        references: p.references ?? [], from_name: p.from_name ?? null,
      },
    });
    if (!inbound) {
      log.info({ providerMessageId }, 'duplicate inbound email ignored');
      return { ok: true, duplicate: true };
    }
    if (kept.length) await deps.store.saveAttachments(channel.clientId, inbound.messageId, kept);
    if (kept.length < files.length) log.warn({ dropped: files.length - kept.length }, 'dropped empty or oversized attachments');
    log.info({ providerMessageId, attachments: kept.length }, 'inbound email');

    if (observed) {
      await deps.store.audit({ clientId: channel.clientId, agentId: channel.agentId, conversationId: inbound.conversationId, action: 'email_observed', detail: { from, to: headerTo, subject: subject || null, message_id: providerMessageId } });
      log.info({ providerMessageId }, 'cc\'d email stored as context, no reply');
      return { ok: true, observed: true };
    }

    const job: InboundJob = { channel, conversationId: inbound.conversationId, from, body, messageSid: providerMessageId };
    runInBackground(() =>
      deps.onInbound(job, log).catch((err) => log.error({ err, providerMessageId }, 'inbound processing failed')),
    );
    return { ok: true };
  });
}

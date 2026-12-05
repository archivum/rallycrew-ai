import { fetchMms } from '../twilio/media.js';
import type { FastifyInstance } from 'fastify';
import type { Store } from '../store/types.js';
import type { InboundJob } from '../agent/handle-inbound.js';
import { isValidTwilioSignature, type AuthTokenResolver } from '../twilio/signature.js';

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

export interface TwilioRouteDeps {
  store: Store;
  /** For fetching MMS media (tests swap it). */
  fetchImpl?: typeof fetch;
  resolveAuthToken: AuthTokenResolver;
  publicBaseUrl: string;
  /** Runs the agent for a stored inbound message. */
  onInbound: (job: InboundJob, log: FastifyInstance['log']) => Promise<void>;
  /**
   * Twilio gives a webhook ~15s; an agent turn can take longer. So we acknowledge
   * immediately and run the agent after. Tests swap this to await the work.
   */
  runInBackground?: (work: () => Promise<void>) => void;
}

export async function twilioRoutes(app: FastifyInstance, deps: TwilioRouteDeps) {
  const runInBackground = deps.runInBackground ?? ((work) => void work());

  app.post('/webhooks/twilio/sms', async (req, reply) => {
    const params = (req.body ?? {}) as Record<string, string>;
    const signature = req.headers['x-twilio-signature'] as string | undefined;
    const url = deps.publicBaseUrl + req.url;

    const authToken = params.AccountSid ? await deps.resolveAuthToken(params.AccountSid) : null;
    if (!authToken || !isValidTwilioSignature(authToken, signature, url, params)) {
      req.log.warn({ client_id: null, accountSid: params.AccountSid }, 'rejected twilio webhook: bad signature');
      return reply.code(403).send('Invalid signature');
    }

    const { From: from, To: to, Body: text = '', MessageSid: messageSid } = params;
    if (!from || !to || !messageSid) return reply.code(400).send('Missing From, To or MessageSid');

    reply.type('text/xml');
    const channel = await deps.store.findChannel('sms', to);
    if (!channel) {
      req.log.warn({ client_id: null, to }, 'inbound sms to unknown number');
      return EMPTY_TWIML;
    }

    const log = req.log.child({ client_id: channel.clientId, agent: `${channel.clientSlug}.${channel.agentSlug}` });
    // Shared contacts become text the agent reads; photos and PDFs are kept as attachments.
    const mms = Number(params.NumMedia ?? 0) > 0
      ? await fetchMms(params, { accountSid: params.AccountSid, authToken }, deps.fetchImpl)
      : { notes: [], files: [] };
    const body = [text.trim(), ...mms.notes].filter(Boolean).join('\n') || '(empty message)';
    const inbound = await deps.store.recordInbound({ channel, from, body, providerMessageId: messageSid });
    if (!inbound) {
      log.info({ messageSid }, 'duplicate inbound sms ignored');
      return EMPTY_TWIML;
    }
    if (mms.files.length) await deps.store.saveAttachments(channel.clientId, inbound.messageId, mms.files);
    log.info({ messageSid, media: Number(params.NumMedia ?? 0) }, 'inbound sms');

    const job: InboundJob = { channel, conversationId: inbound.conversationId, from, body, messageSid };
    runInBackground(() =>
      deps.onInbound(job, log).catch((err) => log.error({ err, messageSid }, 'inbound processing failed')),
    );
    return EMPTY_TWIML;
  });
}

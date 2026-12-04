import type { FastifyInstance } from 'fastify';
import type { SendMessage } from '../channels/index.js';
import type { Store } from '../store/types.js';
import { isValidTwilioSignature, type AuthTokenResolver } from '../twilio/signature.js';

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

export interface TwilioRouteDeps {
  store: Store;
  sendMessage: SendMessage;
  resolveAuthToken: AuthTokenResolver;
  publicBaseUrl: string;
}

export async function twilioRoutes(app: FastifyInstance, deps: TwilioRouteDeps) {
  app.post('/webhooks/twilio/sms', async (req, reply) => {
    const params = (req.body ?? {}) as Record<string, string>;
    const signature = req.headers['x-twilio-signature'] as string | undefined;
    const url = deps.publicBaseUrl + req.url;

    const authToken = params.AccountSid ? await deps.resolveAuthToken(params.AccountSid) : null;
    if (!authToken || !isValidTwilioSignature(authToken, signature, url, params)) {
      req.log.warn({ client_id: null, accountSid: params.AccountSid }, 'rejected twilio webhook: bad signature');
      return reply.code(403).send('Invalid signature');
    }

    const { From: from, To: to, Body: body = '', MessageSid: messageSid } = params;
    if (!from || !to || !messageSid) return reply.code(400).send('Missing From, To or MessageSid');

    reply.type('text/xml');
    const channel = await deps.store.findChannel('sms', to);
    if (!channel) {
      req.log.warn({ client_id: null, to }, 'inbound sms to unknown number');
      return EMPTY_TWIML;
    }

    const tag = `${channel.clientSlug}.${channel.agentSlug}`;
    const log = req.log.child({ client_id: channel.clientId, agent: tag });

    const inbound = await deps.store.recordInbound({ channel, from, body, providerMessageId: messageSid });
    if (!inbound) {
      log.info({ messageSid }, 'duplicate inbound sms ignored');
      return EMPTY_TWIML;
    }
    log.info({ messageSid }, 'inbound sms');

    // Milestone 1: echo. Milestone 2 replaces this with the agent loop.
    const echo = `Echo: ${body}`;
    const sent = await deps.sendMessage({
      channel: 'sms',
      from: channel.address,
      to: from,
      body: echo,
      providerRef: channel.providerRef,
    });
    await deps.store.recordOutbound({
      clientId: channel.clientId,
      conversationId: inbound.conversationId,
      body: echo,
      providerMessageId: sent.providerMessageId,
    });
    await deps.store.audit({
      clientId: channel.clientId,
      agentId: channel.agentId,
      action: 'send_message',
      detail: { channel: 'sms', to: from, provider_message_id: sent.providerMessageId, reason: 'echo', in_reply_to: messageSid },
    });
    log.info({ sid: sent.providerMessageId }, 'echo sent');

    return EMPTY_TWIML;
  });
}

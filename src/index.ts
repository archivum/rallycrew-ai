import pg from 'pg';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createPgStore } from './store/pg.js';
import { createSendMessage, withDebugLabels } from './channels/index.js';
import { createTwilioSender } from './channels/twilio.js';
import { createCloudflareEmailSender } from './channels/cloudflare-email.js';
import { createAuthTokenResolver } from './twilio/signature.js';
import Anthropic from '@anthropic-ai/sdk';
import { handleInbound } from './agent/handle-inbound.js';
import { ConversationScheduler } from './agent/scheduler.js';
import { expireApprovals, handleApprovalReply } from './approvals/service.js';
import { flushOutbox } from './delivery.js';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

const store = createPgStore(pool);
const sendMessage = withDebugLabels(
  createSendMessage({
    sms: createTwilioSender(config.twilioAccountSid, config.twilioAuthToken),
    ...(config.cloudflareAccountId && config.cloudflareEmailToken
      ? { email: createCloudflareEmailSender(config.cloudflareAccountId, config.cloudflareEmailToken) }
      : {}),
  }),
  process.env.DEBUG_LABELS === 'true',
);
const anthropic = new Anthropic({ timeout: 60_000 });
const agentDeps = {
  store,
  sendMessage,
  model: config.anthropicModel,
  createMessage: (params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming) => anthropic.beta.messages.create(params),
};

// Agent runs happen after the webhook returns. Track them so a redeploy (SIGTERM) waits for them.
const inFlight = new Set<Promise<void>>();
const runInBackground = (work: () => Promise<void>) => {
  const p = work().finally(() => inFlight.delete(p));
  inFlight.add(p);
};

// Wait for a quiet period so staggered texts get one reply.
const scheduler = new ConversationScheduler({
  delayMs: config.replyDelayMs,
  maxWaitMs: config.replyMaxWaitMs,
  emailDelayMs: 2000,
  run: (job, log) => handleInbound(agentDeps, job, log),
});

const app = await buildServer({
  store,
  runInBackground,
  onInbound: async (job, log) => {
    // Approval replies (YES A7 / NO A7 / EDIT A7 ...) are handled at once and never reach the agent.
    if (await handleApprovalReply(agentDeps, job, log)) return;
    scheduler.schedule(job, log);
  },
  resolveAuthToken: createAuthTokenResolver(config.twilioAccountSid, config.twilioAuthToken),
  publicBaseUrl: config.publicBaseUrl,
  emailWebhookSecret: config.emailWebhookSecret,
  healthCheck: async () => {
    await pool.query('SELECT 1');
  },
});

// Background sweeper: expire approvals past 48h and send messages held for quiet hours.
let sweeping = false;
const sweeper = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    await expireApprovals(agentDeps, app.log);
    await flushOutbox(agentDeps, app.log);
  } catch (err) {
    app.log.error({ client_id: null, err }, 'sweeper failed');
  } finally {
    sweeping = false;
  }
}, 60_000);

const shutdown = async () => {
  clearInterval(sweeper);
  await app.close();
  await Promise.allSettled([...inFlight]);
  await scheduler.drain();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.port, host: '0.0.0.0' });

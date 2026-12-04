import pg from 'pg';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createPgStore } from './store/pg.js';
import { createSendMessage } from './channels/index.js';
import { createTwilioSender } from './channels/twilio.js';
import { createAuthTokenResolver } from './twilio/signature.js';
import Anthropic from '@anthropic-ai/sdk';
import { handleInbound } from './agent/handle-inbound.js';
import { ConversationScheduler } from './agent/scheduler.js';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

const store = createPgStore(pool);
const sendMessage = createSendMessage({ sms: createTwilioSender(config.twilioAccountSid, config.twilioAuthToken) });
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
  run: (job, log) => handleInbound(agentDeps, job, log),
});

const app = await buildServer({
  store,
  runInBackground,
  onInbound: async (job, log) => scheduler.schedule(job, log),
  resolveAuthToken: createAuthTokenResolver(config.twilioAccountSid, config.twilioAuthToken),
  publicBaseUrl: config.publicBaseUrl,
  healthCheck: async () => {
    await pool.query('SELECT 1');
  },
});

const shutdown = async () => {
  await app.close();
  await Promise.allSettled([...inFlight]);
  await scheduler.drain();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.port, host: '0.0.0.0' });

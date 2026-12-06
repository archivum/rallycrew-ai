import pg from 'pg';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createPgStore } from './store/pg.js';
import { buildSendMessage, buildSystemEmail } from './wiring.js';
import { createPgConsoleRepo } from './console/repo.js';
import { runDigest } from './console/digest.js';
import { createAuthTokenResolver } from './twilio/signature.js';
import Anthropic from '@anthropic-ai/sdk';
import { handleInbound } from './agent/handle-inbound.js';
import { ConversationScheduler } from './agent/scheduler.js';
import { expireApprovals, handleApprovalReply } from './approvals/service.js';
import { flushOutbox } from './delivery.js';
import { withUsageRecording } from './costs/record.js';
import { createCostsRepo } from './costs/repo.js';
import { createPlaybookRepo } from './console/playbook.js';
import { syncTwilioUsage, twilioUsageFetcher } from './costs/twilio-usage.js';
import { digestMoney } from './costs/summary.js';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

const store = createPgStore(pool);
const sendMessage = buildSendMessage(config, store);
const systemEmail = buildSystemEmail(config);
const consoleRepo = createPgConsoleRepo(pool);
const costsRepo = createCostsRepo(pool);
const fetchTwilioUsage = twilioUsageFetcher(config.twilioAccountSid, config.twilioAuthToken);
const anthropic = new Anthropic({ timeout: 60_000 });
const agentDeps = {
  store,
  sendMessage,
  model: config.anthropicModel,
  // Records what every call cost (usage_events) for the console's cost views.
  createMessage: withUsageRecording(
    (params) => anthropic.beta.messages.create(params),
    store,
    (err, ctx) => console.error(JSON.stringify({ level: 'error', client_id: ctx.clientId, msg: 'usage not recorded', err: String(err) })),
  ),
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
  console: config.consoleSecret
    ? { repo: consoleRepo, costs: costsRepo, playbook: createPlaybookRepo(pool), store, sendEmail: systemEmail, secret: config.consoleSecret, admins: config.consoleAdmins, baseUrl: config.publicBaseUrl }
    : null,
  healthCheck: async () => {
    await pool.query('SELECT 1');
  },
});

// Background sweeper: expire approvals past 48h, send messages held for quiet hours, the daily digest,
// and every 6 hours each client's actual Twilio bill.
let sweeping = false;
let lastTwilioSync = 0;
const sweeper = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    await expireApprovals(agentDeps, app.log);
    await flushOutbox(agentDeps, app.log);
    if (systemEmail && config.digestTo.length) {
      await runDigest({
        repo: consoleRepo, sendEmail: systemEmail, to: config.digestTo, baseUrl: config.publicBaseUrl, log: app.log,
        money: async (from, to) => digestMoney(costsRepo, await consoleRepo.clientList({ clientIds: null }), from, to, new Date()),
      });
    }
    if (Date.now() - lastTwilioSync > 6 * 3600_000) {
      lastTwilioSync = Date.now();
      const r = await syncTwilioUsage({ repo: costsRepo, fetch: fetchTwilioUsage }).catch((err) => { app.log.error({ client_id: null, err }, 'twilio usage sync failed'); return null; });
      if (r) app.log.info({ client_id: null, ...r }, 'twilio usage synced');
    }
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

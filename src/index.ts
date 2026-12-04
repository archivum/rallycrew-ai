import pg from 'pg';
import { loadConfig } from './config.js';
import { buildServer } from './server.js';
import { createPgStore } from './store/pg.js';
import { createSendMessage } from './channels/index.js';
import { createTwilioSender } from './channels/twilio.js';
import { createAuthTokenResolver } from './twilio/signature.js';

const config = loadConfig();
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

const app = await buildServer({
  store: createPgStore(pool),
  sendMessage: createSendMessage({ sms: createTwilioSender(config.twilioAccountSid, config.twilioAuthToken) }),
  resolveAuthToken: createAuthTokenResolver(config.twilioAccountSid, config.twilioAuthToken),
  publicBaseUrl: config.publicBaseUrl,
  healthCheck: async () => {
    await pool.query('SELECT 1');
  },
});

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.port, host: '0.0.0.0' });

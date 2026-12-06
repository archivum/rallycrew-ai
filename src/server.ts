import Fastify, { type FastifyServerOptions } from 'fastify';
import formbody from '@fastify/formbody';
import { twilioRoutes, type TwilioRouteDeps } from './routes/twilio.js';
import { emailRoutes } from './routes/email.js';
import { personaRoutes } from './routes/persona.js';
import { consoleRoutes, type ConsoleDeps } from './console/routes.js';

export interface ServerDeps extends TwilioRouteDeps {
  healthCheck: () => Promise<void>;
  /** Shared secret the email Worker sends as a Bearer token. Null disables inbound email. */
  emailWebhookSecret?: string | null;
  /** The /console web view. Left out (e.g. no CONSOLE_SECRET) means no console. */
  console?: ConsoleDeps | null;
}

export async function buildServer(deps: ServerDeps, opts: FastifyServerOptions = {}) {
  const app = Fastify({ logger: true, trustProxy: true, ...opts });
  await app.register(formbody);

  app.get('/health', async (_req, reply) => {
    try {
      await deps.healthCheck();
      return { ok: true };
    } catch (err) {
      app.log.error({ client_id: null, err }, 'health check failed');
      return reply.code(503).send({ ok: false });
    }
  });

  await app.register(twilioRoutes, deps);
  await app.register(emailRoutes, { ...deps, emailWebhookSecret: deps.emailWebhookSecret ?? null });
  await app.register(personaRoutes, { store: deps.store });
  if (deps.console) {
    await app.register(consoleRoutes, deps.console);
    app.get('/', async (_req, reply) => reply.redirect('/console'));
  }
  return app;
}

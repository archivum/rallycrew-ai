// /console: a phone-friendly view of every conversation, with feedback.
// Sign-in is a single-use emailed link; only allow-listed emails (CONSOLE_ADMINS) or
// console_users rows ever get one. Every query is scoped to what the user may see.
import { randomInt } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SendMessage } from '../channels/types.js';
import type { Store } from '../store/types.js';
import { applyUpdates } from '../learning/updates.js';
import { COOKIE, LINK_TTL_MS, RateLimiter, hashToken, newToken, readCookie, sessionCookie, signSession, verifySession } from './auth.js';
import type { ConsoleRepo, Scope } from './repo.js';
import { SERIF_ITALIC, SERIF_REGULAR } from './fonts.js';
import { MANIFEST, confirmPage, conversationPage, inboxPage, loginPage, todayPage, type Tab } from './views.js';

export interface ConsoleDeps {
  repo: Pick<ConsoleRepo, 'consoleUser' | 'ensureOperator' | 'createLogin' | 'consumeLogin' | 'inbox' | 'timeline' | 'messageForFeedback' | 'addFeedback' | 'attachment' | 'today'>;
  store: Store;
  /** Sends the sign-in email. No oversight BCC: a sign-in link must reach only its owner. */
  sendEmail: SendMessage | null;
  secret: string;
  /** Emails that are always operators (CONSOLE_ADMINS). */
  admins: string[];
  baseUrl: string;
  fromAddress?: string;
  now?: () => Date;
}

declare module 'fastify' {
  interface FastifyRequest { consoleUser?: { email: string; scope: Scope } }
}

const PUBLIC = new Set(['/console/login', '/console/auth', '/console/code', '/console/manifest.webmanifest', '/console/icon.png', '/console/fonts/newsreader.woff2', '/console/fonts/newsreader-italic.woff2']);
const html = (reply: FastifyReply, body: string, code = 200) =>
  reply.code(code).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store').header('x-frame-options', 'DENY').header('referrer-policy', 'same-origin').send(body);

export async function consoleRoutes(app: FastifyInstance, deps: ConsoleDeps) {
  const now = () => (deps.now ? deps.now() : new Date());
  const admins = new Set(deps.admins.map((a) => a.trim().toLowerCase()).filter(Boolean));
  const origin = new URL(deps.baseUrl).origin;
  const secure = deps.baseUrl.startsWith('https://');
  const perEmail = new RateLimiter(3, 15 * 60 * 1000);
  const perIp = new RateLimiter(10, 15 * 60 * 1000);
  // A 6-digit code has a million values: a few guesses per email per window keeps guessing hopeless.
  const codeTries = new RateLimiter(5, 15 * 60 * 1000);
  const codeHash = (email: string, code: string) => hashToken(`code:${email}:${code}`);
  const from = deps.fromAddress ?? 'console@agents.rallycrew.ai';

  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0]!;
    if (!path.startsWith('/console')) return;
    // Forms post only from our own pages (SameSite=Lax already keeps the cookie off cross-site posts).
    if (req.method === 'POST' && req.headers.origin && req.headers.origin !== origin) return reply.code(403).send('Forbidden');
    if (PUBLIC.has(path)) return;
    const email = verifySession(readCookie(req.headers.cookie, COOKIE), deps.secret, now().getTime());
    const user = email ? await access(email) : null;
    if (!email || !user) return reply.redirect('/console/login');
    req.consoleUser = { email, scope: user };
  });

  /** What this email may see, or null when it has no access. */
  async function access(email: string): Promise<Scope | null> {
    const row = await deps.repo.consoleUser(email);
    if (row?.role === 'client' && row.clientId) return { clientIds: [row.clientId] };
    if (row?.role === 'operator' || admins.has(email)) return { clientIds: null };
    return null;
  }

  app.get('/console/manifest.webmanifest', async (_req, reply) => reply.header('content-type', 'application/manifest+json').send(MANIFEST));
  app.get('/console/icon.png', async (_req, reply) => reply.header('content-type', 'image/png').header('cache-control', 'public, max-age=86400').send(ICON));

  for (const [name, bytes] of [['newsreader.woff2', SERIF_REGULAR], ['newsreader-italic.woff2', SERIF_ITALIC]] as const) {
    app.get(`/console/fonts/${name}`, async (_req, reply) => reply.header('content-type', 'font/woff2').header('cache-control', 'public, max-age=31536000, immutable').send(bytes));
  }

  app.get('/console/login', async (_req, reply) => html(reply, loginPage()));

  app.post('/console/login', async (req: FastifyRequest<{ Body: { email?: string } }>, reply) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase().slice(0, 200);
    const t = now().getTime();
    // Same answer whether or not the address has access, so the page reveals nothing.
    const done = () => html(reply, loginPage({ sent: true, email }));
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !perIp.allow(req.ip, t) || !perEmail.allow(email, t)) return done();
    if (admins.has(email)) await deps.repo.ensureOperator(email);
    if (!(await access(email))) {
      req.log.info({ client_id: null }, 'console sign-in requested by an address without access');
      return done();
    }
    if (!deps.sendEmail) {
      req.log.error({ client_id: null }, 'console sign-in: no email sender configured');
      return done();
    }
    const token = newToken();
    await deps.repo.createLogin(hashToken(token), email, new Date(t + LINK_TTL_MS));
    const link = `${deps.baseUrl}/console/auth?t=${encodeURIComponent(token)}`;
    // A code too: an app on the home screen can't receive a link opened in the browser.
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await deps.repo.createLogin(codeHash(email, code), email, new Date(t + LINK_TTL_MS));
    try {
      await deps.sendEmail({
        channel: 'email', from, to: email,
        body: `Your Rally Crew sign-in code: ${code.slice(0, 3)} ${code.slice(3)}\n\nOr open this link:\n${link}\n\nThe code and link work once, for 15 minutes. If you didn't ask for this, ignore this email.`,
        email: { subject: `Rally Crew sign-in code: ${code}`, fromName: 'Rally Crew' },
      });
    } catch (err) {
      req.log.error({ client_id: null, err }, 'console sign-in email failed');
    }
    return done();
  });

  // GET only shows a button: mail scanners that open links must not use up the token.
  app.get('/console/auth', async (req: FastifyRequest<{ Querystring: { t?: string } }>, reply) => html(reply, confirmPage(String(req.query.t ?? ''))));

  app.post('/console/auth', async (req: FastifyRequest<{ Body: { t?: string } }>, reply) => {
    const token = String(req.body?.t ?? '');
    const email = token ? await deps.repo.consumeLogin(hashToken(token), now()) : null;
    if (!email || !(await access(email))) return html(reply, loginPage({ error: 'That link has expired or was already used. Ask for a new one.' }), 400);
    await deps.store.audit({ clientId: null, agentId: null, action: 'console_login', detail: { email, ip: req.ip } });
    reply.header('set-cookie', sessionCookie(signSession(email, deps.secret, now().getTime()), secure));
    return reply.redirect('/console', 303);
  });

  app.post('/console/code', async (req: FastifyRequest<{ Body: { email?: string; code?: string } }>, reply) => {
    const email = String(req.body?.email ?? '').trim().toLowerCase().slice(0, 200);
    const code = String(req.body?.code ?? '').replace(/\D/g, '');
    const t = now().getTime();
    const retry = (error: string) => html(reply, loginPage({ sent: true, email, error }), 400);
    if (!perIp.allow(req.ip, t) || !codeTries.allow(email, t)) return retry('Too many tries. Wait a few minutes, or ask for a new code.');
    const ok = code.length === 6 ? await deps.repo.consumeLogin(codeHash(email, code), now()) : null;
    if (!ok || !(await access(ok))) return retry("That code didn't work. Check it, or ask for a new one.");
    await deps.store.audit({ clientId: null, agentId: null, action: 'console_login', detail: { email: ok, ip: req.ip, via: 'code' } });
    reply.header('set-cookie', sessionCookie(signSession(ok, deps.secret, now().getTime()), secure));
    return reply.redirect('/console', 303);
  });

  app.post('/console/logout', async (_req, reply) => {
    reply.header('set-cookie', sessionCookie('', secure, 0));
    return reply.redirect('/console/login', 303);
  });

  type ListQuery = { attention?: string; client?: string; tab?: string };
  const listOpts = async (req: FastifyRequest<{ Querystring: ListQuery }>) => {
    const rows = await deps.repo.inbox(req.consoleUser!.scope);
    const clients = [...new Set(rows.map((r) => r.clientSlug))].sort();
    return { rows, attention: req.query.attention === '1', client: req.query.client || undefined, clients, now: now(), user: req.consoleUser!.email };
  };

  app.get('/console', async (req: FastifyRequest<{ Querystring: ListQuery }>, reply) => {
    const o = await listOpts(req);
    return html(reply, inboxPage(o.rows, o));
  });

  app.get('/console/c/:id', async (req: FastifyRequest<{ Params: { id: string }; Querystring: ListQuery }>, reply) => {
    const t = /^[0-9a-f-]{36}$/i.test(req.params.id) ? await deps.repo.timeline(req.consoleUser!.scope, req.params.id) : null;
    if (!t) return reply.code(404).header('content-type', 'text/plain').send('Conversation not found');
    const tab = (['texts', 'email', 'activity'] as const).find((x) => x === req.query.tab) as Tab | undefined;
    return html(reply, conversationPage(t, { ...(await listOpts(req)), conversationId: req.params.id, tab }));
  });

  app.get('/console/a/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    const a = await deps.repo.attachment(req.consoleUser!.scope, req.params.id);
    if (!a) return reply.code(404).send('Not found');
    // Served as a download unless it's a type browsers show safely, so an attached HTML file can't run on our origin.
    const inline = /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/i.test(a.contentType);
    return reply
      .header('content-type', inline ? a.contentType : 'application/octet-stream')
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename="${a.filename.replace(/[^\w.\- ]/g, '_')}"`)
      .header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store')
      .send(a.content);
  });

  app.get('/console/today', async (req, reply) => html(reply, todayPage(await deps.repo.today(req.consoleUser!.scope), { user: req.consoleUser!.email, now: now() })));

  /** The agent's own message, if the user may see it. */
  async function outbound(req: FastifyRequest<{ Params: { id: string } }>) {
    const m = await deps.repo.messageForFeedback(req.consoleUser!.scope, req.params.id);
    return m && m.direction === 'out' ? m : null;
  }

  app.post('/console/m/:id/flag', async (req: FastifyRequest<{ Params: { id: string }; Body: { note?: string } }>, reply) => {
    const m = await outbound(req);
    const note = String(req.body?.note ?? '').trim().slice(0, 2000);
    if (!m || !note) return reply.code(400).send('Bad request');
    await deps.repo.addFeedback({ clientId: m.clientId, agentId: m.agentId, messageId: m.id, author: req.consoleUser!.email, kind: 'flag', note });
    await deps.store.audit({ clientId: m.clientId, agentId: m.agentId, conversationId: m.conversationId, action: 'feedback_flagged', detail: { message_id: m.id, by: req.consoleUser!.email, note } });
    return reply.redirect(`/console/c/${m.conversationId}#m-${m.id}`, 303);
  });

  app.post('/console/m/:id/teach', async (req: FastifyRequest<{ Params: { id: string }; Body: { fact?: string } }>, reply) => {
    const m = await outbound(req);
    const fact = String(req.body?.fact ?? '').trim().slice(0, 2000);
    if (!m || !fact) return reply.code(400).send('Bad request');
    const by = req.consoleUser!.email;
    // Saved straight to knowledge as a new version (so it can be rolled back), credited to the console user.
    const update = await deps.store.createUpdate({ clientId: m.clientId, agentId: m.agentId, sessionId: null, proposedBy: by, kind: 'fact', payload: { topic: '', fact }, status: 'pending' });
    await applyUpdates({ store: deps.store, now }, m.clientId, m.agentId, [update.id], by);
    await deps.repo.addFeedback({ clientId: m.clientId, agentId: m.agentId, messageId: m.id, author: by, kind: 'teach', note: fact });
    return reply.redirect(`/console/c/${m.conversationId}#m-${m.id}`, 303);
  });
}

/** 180x180 home-screen icon: a dark tile with a green dot. Built once, no image file to ship. */
const ICON = (() => {
  const size = 180;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - 90, y - 90);
      const [r, g, b] = d < 44 ? [34, 197, 94] : [17, 24, 39];
      raw.set([r, g, b], y * (size * 3 + 1) + 1 + x * 3);
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
})();

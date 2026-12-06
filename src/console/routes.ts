// /console: a phone-friendly view of every conversation, with feedback.
// Sign-in is a single-use emailed link; only allow-listed emails (CONSOLE_ADMINS) or
// console_users rows ever get one. Every query is scoped to what the user may see.
import { randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SendMessage } from '../channels/types.js';
import type { Store } from '../store/types.js';
import { applyUpdates } from '../learning/updates.js';
import { COOKIE, LINK_TTL_MS, RateLimiter, hashToken, newToken, readCookie, sessionCookie, signSession, verifySession } from './auth.js';
import type { ConsoleRepo, Scope } from './repo.js';
import { SERIF_ITALIC, SERIF_REGULAR } from './fonts.js';
import { ICON_180, ICON_512 } from './icons.js';
import { MANIFEST, clientConversationsPage, confirmPage, conversationPage, loginPage, type Tab, type Viewer } from './views.js';
import { CLIENT_SORTS, agentPage, clientAgentsPage, clientCostsPage, clientPeoplePage, clientsPage, overviewPage } from './views-org.js';
import type { CostsRepo } from '../costs/repo.js';
import { computeCosts } from '../costs/model.js';
import { loadFinance, monthlyHistory } from '../costs/summary.js';
import { PLAYBOOKS, stepFields, type PlaybookRepo } from './playbook.js';
import { playbookPage } from './views-playbook.js';

export interface ConsoleDeps {
  repo: Pick<ConsoleRepo, 'consoleUser' | 'ensureOperator' | 'createLogin' | 'consumeLogin' | 'inbox' | 'timeline' | 'messageForFeedback' | 'addFeedback' | 'attachment' | 'today'
    | 'clientList' | 'clientBySlug' | 'agentCards' | 'people' | 'agentDetail' | 'kpis'>;
  /** Cost rows, fees and the exchange rate, for the money views. */
  costs: Pick<CostsRepo, 'rows' | 'fees' | 'usdCad' | 'feeHistory' | 'claudeCalls'>;
  store: Store;
  /** Rally Crew's own processes, edited by operators. Left out: no Playbook pages. */
  playbook?: PlaybookRepo;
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
  interface FastifyRequest { consoleUser?: { email: string; scope: Scope; viewer: Viewer } }
}

const PUBLIC = new Set(['/console/login', '/console/auth', '/console/code', '/console/manifest.webmanifest', '/console/icon.png', '/console/icon-512.png', '/console/icon-rc2-180.png', '/console/icon-rc2-512.png', '/console/fonts/newsreader.woff2', '/console/fonts/newsreader-italic.woff2']);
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
    req.consoleUser = { email, scope: user.scope, viewer: { email, operator: user.scope.clientIds === null, org: user.org, home: user.home } };
  });

  /** What this email may see (and, for a client user, their company's name), or null when it has no access. */
  async function access(email: string): Promise<{ scope: Scope; org?: string; home?: string } | null> {
    const row = await deps.repo.consoleUser(email);
    if (row?.role === 'client' && row.clientId) {
      return { scope: { clientIds: [row.clientId] }, org: row.clientName ?? undefined, home: row.clientSlug ? `/console/clients/${encodeURIComponent(row.clientSlug)}` : undefined };
    }
    if (row?.role === 'operator' || admins.has(email)) return { scope: { clientIds: null } };
    return null;
  }

  app.get('/console/manifest.webmanifest', async (_req, reply) => reply.header('content-type', 'application/manifest+json').send(MANIFEST));
  // Icons get a new file name whenever they change: phones cache them hard.
  for (const [path, png] of [['/console/icon-rc2-180.png', ICON_180], ['/console/icon-rc2-512.png', ICON_512], ['/console/icon.png', ICON_180], ['/console/icon-512.png', ICON_512]] as const) {
    app.get(path, async (_req, reply) => reply.header('content-type', 'image/png').header('cache-control', 'public, max-age=3600').send(png));
  }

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

  // ---------- pages: platform overview → clients → one client → agent / conversation ----------
  const NOT_FOUND = (reply: FastifyReply, what: string) => reply.code(404).header('content-type', 'text/plain').send(`${what} not found`);
  const viewer = (req: FastifyRequest) => req.consoleUser!.viewer;
  const scopeOf = (req: FastifyRequest) => req.consoleUser!.scope;
  /** The money picture (CAD) for some clients. */
  const financeFor = (clients: { id: string; targetMargin: number }[]) => loadFinance(deps.costs, clients, now());

  app.get('/console', async (req: FastifyRequest<{ Querystring: { client?: string } }>, reply) => {
    const v = viewer(req);
    if (!v.operator) return reply.redirect(v.home ?? '/console/login');
    // Old filtered inbox links land on that client's page.
    if (req.query.client) return reply.redirect(`/console/clients/${encodeURIComponent(req.query.client)}`);
    const clients = await deps.repo.clientList(scopeOf(req));
    const [finance, kpis, open] = await Promise.all([financeFor(clients), deps.repo.kpis(scopeOf(req)), deps.repo.today(scopeOf(req))]);
    return html(reply, overviewPage({ clients, finance, kpis, open }, { user: v, now: now() }));
  });

  app.get('/console/today', async (_req, reply) => reply.redirect('/console'));

  app.get('/console/clients', async (req: FastifyRequest<{ Querystring: { q?: string; sort?: string; page?: string } }>, reply) => {
    const v = viewer(req);
    if (!v.operator) return reply.redirect(v.home ?? '/console/login');
    const clients = await deps.repo.clientList(scopeOf(req));
    const sort = CLIENT_SORTS.find((x) => x === req.query.sort) ?? 'activity';
    const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
    return html(reply, clientsPage(clients, await financeFor(clients), { user: v, q: String(req.query.q ?? '').slice(0, 100), sort, page, now: now() }));
  });

  type ClientParams = { Params: { slug: string } };
  const client = (req: FastifyRequest<ClientParams>) => deps.repo.clientBySlug(scopeOf(req), req.params.slug);

  app.get('/console/clients/:slug', async (req: FastifyRequest<ClientParams & { Querystring: { attention?: string; agent?: string } }>, reply) => {
    const c = await client(req);
    if (!c) return NOT_FOUND(reply, 'Client');
    const rows = await deps.repo.inbox({ clientIds: [c.id] });
    return html(reply, clientConversationsPage(rows, {
      client: { slug: c.slug, name: c.name }, agents: c.agents, attention: req.query.attention === '1', agent: req.query.agent || undefined, user: viewer(req), now: now(), tz: c.timezone,
    }));
  });

  app.get('/console/clients/:slug/agents', async (req: FastifyRequest<ClientParams>, reply) => {
    const c = await client(req);
    if (!c) return NOT_FOUND(reply, 'Client');
    const v = viewer(req);
    const [cards, open, finance] = await Promise.all([deps.repo.agentCards(c.id), deps.repo.today({ clientIds: [c.id] }), v.operator ? financeFor([c]) : null]);
    return html(reply, clientAgentsPage(c, cards, { user: v, costs: finance?.clients.get(c.id)?.mtd.agents, fx: finance?.fx, sessions: open.sessions, now: now() }));
  });

  app.get('/console/clients/:slug/costs', async (req: FastifyRequest<ClientParams>, reply) => {
    const c = await client(req);
    // Costs and margins are Rally Crew's business, never shown to a client user.
    if (!c || !viewer(req).operator) return NOT_FOUND(reply, 'Client');
    const [finance, agents, history, fees] = await Promise.all([financeFor([c]), deps.repo.agentCards(c.id), monthlyHistory(deps.costs, c.id, now()), deps.costs.feeHistory(c.slug)]);
    return html(reply, clientCostsPage(c, { finance: finance.clients.get(c.id)!, fx: finance.fx, agents, history, fees }, { user: viewer(req) }));
  });

  app.get('/console/clients/:slug/people', async (req: FastifyRequest<ClientParams>, reply) => {
    const c = await client(req);
    if (!c) return NOT_FOUND(reply, 'Client');
    return html(reply, clientPeoplePage(c, await deps.repo.people(c.id), { user: viewer(req) }));
  });

  app.get('/console/clients/:slug/agents/:agent', async (req: FastifyRequest<{ Params: { slug: string; agent: string } }>, reply) => {
    const c = await client(req);
    const a = c ? await deps.repo.agentDetail(c.id, req.params.agent) : null;
    if (!c || !a) return NOT_FOUND(reply, 'Agent');
    const v = viewer(req);
    const since = new Date(now().getTime() - 30 * 86_400_000);
    const [people, rows, finance, last30, calls] = await Promise.all([
      deps.repo.people(c.id), deps.repo.inbox({ clientIds: [c.id] }),
      v.operator ? financeFor([c]) : null,
      v.operator ? deps.costs.rows(since, now(), [c.id]).then((r) => computeCosts(r).get(c.id)) : null,
      v.operator ? deps.costs.claudeCalls(a.id, since) : null,
    ]);
    return html(reply, agentPage(c, a, {
      user: v, people, recent: rows.filter((r) => r.agentSlug === a.slug), now: now(),
      cost30: last30?.agents.get(a.id), costMonth: finance?.clients.get(c.id)?.mtd.agents.get(a.id), fx: finance?.fx, calls: calls ?? undefined,
    }));
  });

  app.get('/console/c/:id', async (req: FastifyRequest<{ Params: { id: string }; Querystring: { tab?: string } }>, reply) => {
    const t = /^[0-9a-f-]{36}$/i.test(req.params.id) ? await deps.repo.timeline(scopeOf(req), req.params.id) : null;
    const c = t ? await deps.repo.clientBySlug(scopeOf(req), t.clientSlug) : null;
    if (!t || !c) return NOT_FOUND(reply, 'Conversation');
    const tab = (['texts', 'email', 'activity'] as const).find((x) => x === req.query.tab) as Tab | undefined;
    // The list beside it holds this client's conversations only.
    const rows = await deps.repo.inbox({ clientIds: [t.clientId] });
    return html(reply, conversationPage(t, { rows, client: { slug: c.slug, name: c.name }, agents: c.agents, attention: false, user: viewer(req), now: now(), tz: c.timezone, conversationId: req.params.id, tab }));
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

  /** The agent's own message, if the user may see it. */
  async function outbound(req: FastifyRequest<{ Params: { id: string } }>) {
    const m = await deps.repo.messageForFeedback(req.consoleUser!.scope, req.params.id);
    return m && m.direction === 'out' ? m : null;
  }

  // ---------- playbook (operators only: it's how Rally Crew works, not client data) ----------
  type StepReq = FastifyRequest<{ Params: { id: string }; Body: Record<string, unknown> }>;
  const playbookOk = (req: FastifyRequest) => Boolean(deps.playbook && viewer(req).operator);
  const back = (reply: FastifyReply, playbook: string, stepId?: string) =>
    reply.redirect(`/console/playbook/${encodeURIComponent(playbook)}?edit=1${stepId ? `#step-${stepId}` : ''}`, 303);

  app.get('/console/playbook', async (req, reply) => (playbookOk(req) ? reply.redirect(`/console/playbook/${PLAYBOOKS[0].slug}`) : NOT_FOUND(reply, 'Page')));

  app.get('/console/playbook/:book', async (req: FastifyRequest<{ Params: { book: string }; Querystring: { edit?: string } }>, reply) => {
    const book = PLAYBOOKS.find((p) => p.slug === req.params.book);
    if (!book || !playbookOk(req)) return NOT_FOUND(reply, 'Playbook');
    const [steps, changes] = await Promise.all([deps.playbook!.steps(book.slug), deps.playbook!.changes(book.slug)]);
    return html(reply, playbookPage({ playbook: book.slug, steps, changes }, { user: viewer(req), edit: req.query.edit === '1', now: now() }));
  });

  app.post('/console/playbook/:book/steps', async (req: FastifyRequest<{ Params: { book: string }; Body: Record<string, unknown> }>, reply) => {
    const book = PLAYBOOKS.find((p) => p.slug === req.params.book);
    const f = stepFields(req.body ?? {});
    if (!book || !playbookOk(req)) return NOT_FOUND(reply, 'Playbook');
    if (!f) return reply.code(400).send('Phase, step and who are required');
    const id = await deps.playbook!.add(book.slug, String(req.body?.after ?? '') || null, f, req.consoleUser!.email);
    return back(reply, book.slug, id);
  });

  app.post('/console/playbook/steps/:id', async (req: StepReq, reply) => {
    if (!playbookOk(req)) return NOT_FOUND(reply, 'Step');
    const f = stepFields(req.body ?? {});
    if (!f) return reply.code(400).send('Phase, step and who are required');
    const step = await deps.playbook!.update(req.params.id, f, req.consoleUser!.email);
    return step ? back(reply, step.playbook, step.id) : NOT_FOUND(reply, 'Step');
  });

  app.post('/console/playbook/steps/:id/move', async (req: StepReq, reply) => {
    if (!playbookOk(req)) return NOT_FOUND(reply, 'Step');
    const step = await deps.playbook!.move(req.params.id, req.body?.dir === 'up' ? 'up' : 'down', req.consoleUser!.email);
    return step ? back(reply, step.playbook, step.id) : NOT_FOUND(reply, 'Step');
  });

  app.post('/console/playbook/steps/:id/delete', async (req: StepReq, reply) => {
    if (!playbookOk(req)) return NOT_FOUND(reply, 'Step');
    const step = await deps.playbook!.remove(req.params.id, req.consoleUser!.email);
    return step ? back(reply, step.playbook) : NOT_FOUND(reply, 'Step');
  });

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

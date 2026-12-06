// Platform → client → agent pages: the overview, the clients list, a client's agents,
// costs and people, and an agent's own page. Money is in CAD; every value is escaped.
import { esc } from '../channels/persona.js';
import { describeUpdate } from '../learning/updates.js';
import { allowedTools } from '../agent/templates.js';
import { approvalRoles, escalationRoles, parseAgentConfig } from '../agent/config.js';
import type { PlatformFinance } from '../costs/summary.js';
import type { AgentCost, ClientFinance } from '../costs/model.js';
import type { AgentCard, AgentDetail, ClientSummary, InboxRow, Kpis, PersonRow, TodayData } from './repo.js';
import { avatar, channelIcon, channelName, clientHead, displayAddr, fmtTime, ic, needsAttention, plural, prettyPhone, shell, type Viewer } from './views.js';

const TZ = 'America/Toronto';

// ---------- formatting ----------
export function fmtMoney(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const s = abs >= 1000 ? Math.round(abs).toLocaleString('en-CA') : abs >= 100 ? abs.toFixed(0) : abs.toFixed(2);
  return `${v < 0 ? '−' : ''}$${s}`;
}
const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const kpi = (label: string, value: string, hint = '', icon = '') =>
  `<div class="kpi"><div class="l">${icon ? ic(icon) : ''}${esc(label)}</div><div class="v">${value}</div>${hint ? `<div class="h">${hint}</div>` : ''}</div>`;
const card = (title: string, icon: string, body: string, extra = '') => `<section class="card"><h2>${ic(icon)}${esc(title)}${extra}</h2>${body}</section>`;
const clientUrl = (slug: string) => `/console/clients/${encodeURIComponent(slug)}`;
const agentUrl = (client: string, agent: string) => `${clientUrl(client)}/agents/${encodeURIComponent(agent)}`;
const TEMPLATE_LABEL: Record<string, string> = { property_manager: 'Property manager', intake: 'Client intake', invoicing: 'Back office' };
const templateLabel = (t: string) => TEMPLATE_LABEL[t] ?? t;
const statusPill = (s: string) => `<span class="pill ${s === 'active' ? 'ok' : s === 'onboarding' ? 'blue' : 'warn'}">${esc(s === 'active' ? 'live' : s)}</span>`;
const attentionOf = (c: ClientSummary) => c.pending + c.flags + c.escalations + c.problems;

/** A margin pill: green at or above target, amber below, grey with no fee. */
function marginPill(f: ClientFinance | undefined): string {
  if (!f || f.fee === null) return `<span class="pill">no fee</span>`;
  const ok = f.margin !== null && f.margin >= f.targetMargin;
  return `<span class="pill ${ok ? 'ok' : f.margin !== null && f.margin < 0 ? 'bad' : 'warn'}">${pct(f.margin)} margin</span>`;
}

function attentionPills(c: ClientSummary): string {
  return [
    c.escalations ? `<span class="pill bad">${ic('alert')}${plural(c.escalations, 'escalation')}</span>` : '',
    c.pending ? `<span class="pill warn">${ic('clock')}${plural(c.pending, 'approval')}</span>` : '',
    c.flags ? `<span class="pill warn">${ic('flag')}${plural(c.flags, 'flag')}</span>` : '',
    c.problems ? `<span class="pill bad">${ic('alert')}${plural(c.problems, 'problem')}</span>` : '',
    c.onboarding ? `<span class="pill blue">${ic('list')}onboarding</span>` : '',
  ].join('');
}

function clientRow(c: ClientSummary, f: ClientFinance | undefined, fx: number, now?: Date): string {
  const agents = c.agents.map((a) => a.persona ?? a.slug).join(', ');
  const sub = [plural(c.agents.length, 'agent') + (agents ? `: ${esc(agents)}` : ''), c.lastActivity ? `active ${esc(fmtTime(c.lastActivity, TZ, now))}` : 'no conversations yet'].join(' · ');
  const pills = attentionPills(c);
  return `<a class="item" href="${clientUrl(c.slug)}">${avatar(c.name, { small: true })}<div style="min-width:0"><div class="t">${esc(c.name)}</div><div class="s">${sub}</div>${pills ? `<div class="flags">${pills}</div>` : ''}</div>
<div class="r"><span class="money" style="color:var(--ink);font-size:13.5px">${fmtMoney(f ? f.mtd.total * fx : 0)}</span><br>this month<br>${marginPill(f)}</div></a>`;
}

// ---------- overview ----------
export interface OverviewData { clients: ClientSummary[]; finance: PlatformFinance; kpis: Kpis; open: TodayData }

export function overviewPage(d: OverviewData, o: { user: Viewer; now?: Date }): string {
  const f = d.finance;
  const needs = d.clients.filter((c) => attentionOf(c) > 0).sort((a, b) => attentionOf(b) - attentionOf(a));
  const attention = needs.map((c) => `<a class="item" href="${clientUrl(c.slug)}?attention=1">${avatar(c.name, { small: true })}<div><div class="t">${esc(c.name)}</div><div class="flags">${attentionPills(c)}</div></div><div class="r">${ic('back').replace('class="ic"', 'class="ic" style="transform:rotate(180deg)"')}</div></a>`).join('');
  const withFee = d.clients.map((c) => ({ c, fin: f.clients.get(c.id) })).filter((x) => x.fin && x.fin.fee !== null);
  const lowest = withFee.sort((a, b) => (a.fin!.margin ?? 0) - (b.fin!.margin ?? 0)).slice(0, 3);
  const noFee = d.clients.filter((c) => c.status === 'active' && f.clients.get(c.id)?.fee === null);
  const anyEstimate = d.clients.some((c) => { const x = f.clients.get(c.id); return x && x.mtd.messaging > 0 && !x.mtd.messagingActual; });
  const finance = `<div class="kpis" style="padding:16px 16px 0;margin-bottom:12px">
${kpi('Fees per month', fmtMoney(f.revenueMonthly), `${withFee.length} of ${d.clients.length} clients have a fee`)}
${kpi('Spent this month', fmtMoney(f.mtd.total), `day ${Math.max(1, Math.ceil(f.elapsedDays))} of ${f.monthDays}`)}
${kpi('Projected month', fmtMoney(f.projectedMonth), 'at this month\'s pace')}
${kpi('Projected margin', pct(f.projectedMargin), f.revenueMonthly ? `${fmtMoney(f.revenueMonthly - f.projectedMonth)} left` : 'set fees to see it')}</div>
<div class="note" style="padding-bottom:14px">So far: Claude ${fmtMoney(f.mtd.claude)} · texts ${fmtMoney(f.mtd.messaging)}${anyEstimate ? ' (partly estimated until Twilio\'s bill syncs)' : ''} · phone numbers ${fmtMoney(f.mtd.numbers)} · fixed ${fmtMoney(f.mtd.fixed)} (${fmtMoney(f.fixedMonthly)}/mo)</div>
${lowest.length ? `<div class="item" style="border-top:1px solid var(--line2)"><div><div class="t">Lowest margins</div><div class="s">${lowest.map((x) => `<a href="${clientUrl(x.c.slug)}/costs">${esc(x.c.name)}</a> ${pct(x.fin!.margin)}`).join(' · ')}</div></div></div>` : ''}
${noFee.length ? `<div class="item" style="border-top:1px solid var(--line2)"><span class="pill warn">${ic('alert')}No fee</span><div class="s">${noFee.map((c) => `<a href="${clientUrl(c.slug)}/costs">${esc(c.name)}</a>`).join(', ')}: set one with <code>npm run costs -- fee &lt;client&gt; &lt;amount&gt;</code></div></div>` : ''}
<div class="note">Amounts in CAD at ${f.fx} per USD. Fixed costs are split evenly between active clients.</div>`;
  const top = [...d.clients].sort((a, b) => attentionOf(b) - attentionOf(a) || (b.lastActivity?.getTime() ?? 0) - (a.lastActivity?.getTime() ?? 0)).slice(0, 8);
  const clients = `<form class="search" method="get" action="/console/clients" style="padding:12px 16px 0;margin:0 0 4px"><input type="search" name="q" placeholder="Find a client" aria-label="Find a client"><button class="btn">Search</button></form>
${top.map((c) => clientRow(c, f.clients.get(c.id), f.fx, o.now)).join('') || '<div class="none">No clients yet.</div>'}
${d.clients.length > top.length ? `<a class="item" href="/console/clients"><div class="t">All ${d.clients.length} clients</div></a>` : ''}`;
  const k = d.kpis;
  const content = `<div class="page"><div class="wrap wide"><h1>Overview</h1>
${card('Needs attention', 'alert', attention || '<div class="none">Nothing needs you right now.</div>', needs.length ? `<span class="pill" style="margin-left:auto">${needs.length}</span>` : '')}
<div class="kpis">${kpi('Active clients', String(k.clients))}${kpi('Agents', String(k.agents), k.liveAgents === k.agents ? 'all live' : `${k.liveAgents} live · ${k.agents - k.liveAgents} onboarding`)}${kpi('Conversations', String(k.conversations), 'last 7 days')}${kpi('Messages', String(k.messages), 'last 7 days')}${kpi('Escalations', String(k.escalations), 'last 7 days')}</div>
${card('Money', 'activity', finance)}
${card('Clients', 'list', clients)}</div></div>`;
  const total = needs.reduce((s, c) => s + attentionOf(c), 0);
  return shell('Overview', content, { nav: 'overview', user: o.user, attention: total, poll: 30000, version: `${total}:${k.messages}:${f.mtd.total.toFixed(2)}` });
}

// ---------- all clients ----------
export type ClientSort = 'activity' | 'attention' | 'cost' | 'margin' | 'name';
export const CLIENT_SORTS: ClientSort[] = ['activity', 'attention', 'cost', 'margin', 'name'];
export const PAGE_SIZE = 25;

/** Search, sort and page the clients (in memory: hundreds of rows at most). */
export function pickClients(clients: ClientSummary[], fin: PlatformFinance, q: string, sort: ClientSort, page: number) {
  const needle = q.trim().toLowerCase();
  const found = needle ? clients.filter((c) => c.name.toLowerCase().includes(needle) || c.slug.toLowerCase().includes(needle) || c.agents.some((a) => (a.persona ?? '').toLowerCase().includes(needle))) : clients;
  const cost = (c: ClientSummary) => fin.clients.get(c.id)?.mtd.total ?? 0;
  const margin = (c: ClientSummary) => fin.clients.get(c.id)?.margin ?? Infinity;
  const by: Record<ClientSort, (a: ClientSummary, b: ClientSummary) => number> = {
    activity: (a, b) => (b.lastActivity?.getTime() ?? 0) - (a.lastActivity?.getTime() ?? 0),
    attention: (a, b) => attentionOf(b) - attentionOf(a),
    cost: (a, b) => cost(b) - cost(a),
    margin: (a, b) => margin(a) - margin(b),
    name: (a, b) => a.name.localeCompare(b.name),
  };
  const sorted = [...found].sort((a, b) => by[sort](a, b) || a.name.localeCompare(b.name));
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const p = Math.min(Math.max(1, page), pages);
  return { rows: sorted.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE), total: sorted.length, page: p, pages };
}

export function clientsPage(clients: ClientSummary[], fin: PlatformFinance, o: { user: Viewer; q: string; sort: ClientSort; page: number; now?: Date }): string {
  const r = pickClients(clients, fin, o.q, o.sort, o.page);
  const link = (p: Partial<{ q: string; sort: ClientSort; page: number }>) => {
    const s = new URLSearchParams({ ...(o.q ? { q: o.q } : {}), sort: o.sort, ...Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])) });
    if (s.get('sort') === 'activity') s.delete('sort');
    if (s.get('page') === '1') s.delete('page');
    return `/console/clients${s.toString() ? `?${s}` : ''}`;
  };
  const sorts = `<div class="seg" style="margin-bottom:14px;flex-wrap:wrap">${CLIENT_SORTS.map((k) => `<a href="${link({ sort: k, page: 1 })}" class="${o.sort === k ? 'on' : ''}">${k[0]!.toUpperCase()}${k.slice(1)}</a>`).join('')}</div>`;
  const pager = r.pages > 1
    ? `<div class="item" style="justify-content:space-between">${r.page > 1 ? `<a href="${link({ page: r.page - 1 })}">‹ Previous</a>` : '<span></span>'}<span class="s">Page ${r.page} of ${r.pages}</span>${r.page < r.pages ? `<a href="${link({ page: r.page + 1 })}">Next ›</a>` : '<span></span>'}</div>` : '';
  const content = `<div class="page"><div class="wrap wide"><h1>Clients</h1>
<form class="search" method="get" action="/console/clients"><input type="search" name="q" value="${esc(o.q)}" placeholder="Name, slug or agent" aria-label="Find a client">${o.sort !== 'activity' ? `<input type="hidden" name="sort" value="${esc(o.sort)}">` : ''}<button class="btn">Search</button></form>
${sorts}
<section class="card">${r.rows.map((c) => clientRow(c, fin.clients.get(c.id), fin.fx, o.now)).join('') || `<div class="none">${o.q ? `No client matches “${esc(o.q)}”.` : 'No clients yet.'}</div>`}${pager}</section>
<div class="note" style="padding:0">${plural(r.total, 'client')}${o.q ? ` matching “${esc(o.q)}”` : ''}. Cost is this month so far; margin is the projected month against the fee.</div></div></div>`;
  return shell('Clients', content, { nav: 'clients', user: o.user, version: `${r.total}:${r.page}`, poll: 60000 });
}

// ---------- one client: agents, costs, people ----------
function clientShell(c: ClientSummary, tab: 'agents' | 'costs' | 'people', body: string, user: Viewer, version: string) {
  const content = `<div class="page"><div class="wrap wide">${clientHead({ slug: c.slug, name: c.name }, tab, user)}
<p class="sub-h" style="margin:-4px 0 18px">${statusPill(c.status)} · ${esc(c.timezone)}${user.operator ? ` · <code>${esc(c.slug)}</code>` : ''}</p>${body}</div></div>`;
  return shell(`${c.name} · ${tab[0]!.toUpperCase()}${tab.slice(1)}`, content, { nav: 'clients', user, version, poll: 60000 });
}

export function clientAgentsPage(c: ClientSummary, agents: AgentCard[], o: { user: Viewer; costs?: Map<string, AgentCost>; fx?: number; sessions?: TodayData['sessions']; now?: Date }): string {
  const cards = agents.map((a) => {
    const cost = o.costs?.get(a.id);
    const channels = a.channels.map((ch) => `<span>${ic(channelIcon(ch.type))}${esc(channelName(ch.type))} ${esc(displayAddr(ch.address))}</span>`).join('');
    return `<a class="item" href="${agentUrl(c.slug, a.slug)}">${avatar(a.persona ?? a.slug, { photo: a.hasPhoto ? `/p/${a.id}/avatar.jpg` : undefined })}
<div style="min-width:0"><div class="t serif" style="font-size:19px">${esc(a.persona ?? a.slug)} ${statusPill(a.status)}</div><div class="s">${esc(templateLabel(a.template))}${o.user.operator ? ` · <code>${esc(c.slug)}.${esc(a.slug)}</code>` : ''}</div>
<div class="contact" style="margin-top:4px">${channels}</div></div>
<div class="r">${a.conversations30d} conversations<br>last 30 days${o.user.operator && cost ? `<br><span class="money" style="color:var(--ink)">${fmtMoney(cost.total * (o.fx ?? 1))}</span> this month` : ''}</div></a>`;
  }).join('');
  const sessions = (o.sessions ?? []).map((s) => `<div class="item">${avatar(s.address, { small: true })}<div><div class="t">${esc(s.address)}</div><div class="s">started ${esc(fmtTime(s.startedAt, TZ, o.now))} · ${s.staged} noted for review</div><div class="bar"><i style="width:${s.total ? Math.round((s.covered / s.total) * 100) : 0}%"></i></div></div><div class="r"><span class="pill ${s.status === 'active' ? 'blue' : 'ok'}">${esc(s.status)}</span><br>${s.covered}/${s.total} answered</div></div>`).join('');
  const body = `${card('Agents', 'chat', cards || '<div class="none">No agents yet.</div>')}${o.user.operator && sessions ? card('Onboarding', 'list', sessions) : ''}`;
  return clientShell(c, 'agents', body, o.user, `${agents.length}:${agents.map((a) => a.conversations30d).join(',')}`);
}

export interface ClientCostsData {
  finance: ClientFinance;
  fx: number;
  agents: AgentCard[];
  history: { label: string; claude: number; messaging: number; recurring: number; total: number }[];
  fees: { amount: number; currency: string; startsOn: string }[];
}

export function clientCostsPage(c: ClientSummary, d: ClientCostsData, o: { user: Viewer }): string {
  const f = d.finance, fx = d.fx;
  const agentRows = d.agents.map((a) => {
    const x = f.mtd.agents.get(a.id) ?? { claude: 0, messaging: 0, numbers: 0, total: 0 };
    return `<tr><td><a href="${agentUrl(c.slug, a.slug)}">${esc(a.persona ?? a.slug)}</a></td><td class="num">${fmtMoney(x.claude * fx)}</td><td class="num">${fmtMoney(x.messaging * fx)}</td><td class="num">${fmtMoney(x.numbers * fx)}</td><td class="num"><b>${fmtMoney(x.total * fx)}</b></td></tr>`;
  }).join('');
  const table = `<table class="tbl"><thead><tr><th>Agent</th><th class="num">Claude</th><th class="num">Texts</th><th class="num">Numbers</th><th class="num">Total</th></tr></thead><tbody>${agentRows}
<tr><td>Share of fixed platform costs</td><td></td><td></td><td></td><td class="num">${fmtMoney(f.mtd.fixed * fx)}</td></tr>
<tr><td><b>This month so far</b></td><td class="num">${fmtMoney(f.mtd.claude * fx)}</td><td class="num">${fmtMoney(f.mtd.messaging * fx)}</td><td class="num">${fmtMoney(f.mtd.numbers * fx)}</td><td class="num"><b>${fmtMoney(f.mtd.total * fx)}</b></td></tr></tbody></table>
<div class="note">${f.mtd.messagingActual ? "Texts use Twilio's actual bill where it has synced, and an estimate for the latest days." : 'Texts are estimated from message length until Twilio\'s bill syncs (every 6 hours).'}</div>`;
  const max = Math.max(0.01, ...d.history.map((h) => h.total));
  const hist = `<div class="hist">${d.history.map((h) => `<div><span class="money">${fmtMoney(h.total)}</span><i style="height:${Math.round((h.total / max) * 80)}px" title="Claude ${fmtMoney(h.claude)} · texts ${fmtMoney(h.messaging)} · numbers and fixed ${fmtMoney(h.recurring)}"></i>${esc(h.label.split(' ')[0]!)}</div>`).join('')}</div>`;
  const suggested = `<div class="prose"><p>To earn <b>${pct(f.targetMargin)}</b> at the last 30 days' pace (${fmtMoney(f.runRateMonth)} a month in costs), charge <b class="money">${fmtMoney(f.suggestedFee)}</b> a month.</p>
<p style="color:var(--mute);font-size:12.5px;margin:0">Covers platform costs only, not your own time. Change the target with <code>npm run costs -- margin ${esc(c.slug)} 0.75</code>.</p></div>`;
  const fees = d.fees.length
    ? d.fees.map((x) => `<div class="item"><div class="t money">${fmtMoney(x.amount)} ${esc(x.currency)}/month</div><div class="r">from ${esc(x.startsOn)}</div></div>`).join('')
    : `<div class="none">No fee yet. Set one with <code>npm run costs -- fee ${esc(c.slug)} 450</code> (CAD a month; add <code>--usd</code> for USD).</div>`;
  const body = `<div class="kpis">${kpi('Spent this month', fmtMoney(f.mtd.total * fx))}${kpi('Projected month', fmtMoney(f.projectedMonth))}${kpi('Fee per month', fmtMoney(f.fee))}${kpi('Projected margin', pct(f.margin), `target ${pct(f.targetMargin)}`)}</div>
${card('Suggested fee', 'check', suggested)}
${card('By agent', 'chat', table)}
<div class="grid2">${card('Last 6 months', 'activity', hist)}${card('Fee history', 'list', fees)}</div>`;
  return clientShell(c, 'costs', body, o.user, `${f.mtd.total.toFixed(3)}:${f.fee ?? ''}`);
}

export function clientPeoplePage(c: ClientSummary, people: PersonRow[], o: { user: Viewer }): string {
  const TEAM = new Set(['owner', 'approver', 'staff']);
  const row = (p: PersonRow) => {
    const name = p.name ?? displayAddr(p.phone ?? p.email ?? 'Unknown');
    const contact = [p.phone ? `<span>${ic('phone')}${esc(prettyPhone(p.phone))}</span>` : '', p.email ? `<span>${ic('mail')}${esc(p.email)}</span>` : ''].join('');
    return `<div class="item">${avatar(name, { small: true })}<div style="min-width:0"><div class="t">${esc(name)} ${p.roles.map((r) => `<span class="pill blue">${esc(r)}</span>`).join(' ')}</div><div class="contact">${contact}</div></div></div>`;
  };
  const team = people.filter((p) => p.roles.some((r) => TEAM.has(r)));
  const contacts = people.filter((p) => !p.roles.some((r) => TEAM.has(r)));
  const body = `${card('Team', 'check', team.map(row).join('') || '<div class="none">No team members yet.</div>', `<span class="pill" style="margin-left:auto">${team.length}</span>`)}
${card('Contacts', 'list', contacts.map(row).join('') || '<div class="none">No contacts yet.</div>', `<span class="pill" style="margin-left:auto">${contacts.length}</span>`)}`;
  return clientShell(c, 'people', body, o.user, `${people.length}`);
}

// ---------- agent ----------
/** The knowledge as titled sections of facts. Headings are short lines that aren't bullets. */
export function knowledgeSections(text: string): { title: string; facts: string[] }[] {
  const out: { title: string; facts: string[] }[] = [];
  let cur: { title: string; facts: string[] } | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const bullet = /^([-•*]|\d+[.)])\s+/.exec(line);
    const heading = !bullet && (/^#{1,6}\s/.test(line) || (line.length <= 80 && !/[.!?]$/.test(line)));
    if (heading) { cur = { title: line.replace(/^#{1,6}\s*/, '').replace(/:$/, ''), facts: [] }; out.push(cur); continue; }
    if (!cur) { cur = { title: 'General', facts: [] }; out.push(cur); }
    cur.facts.push(bullet ? line.slice(bullet[0].length) : line);
  }
  return out.filter((s) => s.facts.length);
}
export const factCount = (text: string) => knowledgeSections(text).reduce((s, x) => s + x.facts.length, 0);

/** What the agent can do, in plain words, from its template's tools and its config. */
export function skillsOf(a: Pick<AgentDetail, 'template' | 'config' | 'channels'>, people: PersonRow[]): { icon: string; text: string }[] {
  const config = parseAgentConfig(a.config);
  const tools = allowedTools(a.template, config.tools);
  const names = (roles: string[]) => {
    const who = people.filter((p) => p.roles.some((r) => roles.includes(r))).map((p) => p.name ?? displayAddr(p.phone ?? p.email ?? '')).filter(Boolean);
    return who.length ? who.join(', ') : `the ${roles.join(' or ')}`;
  };
  const via = [...new Set(a.channels.map((c) => channelName(c.type).toLowerCase()))];
  const skills: { icon: string; text: string }[] = [];
  const job: Record<string, string> = {
    property_manager: 'Handles tenant and guest questions, maintenance requests and house rules',
    intake: "Books consultations, collects documents and tells clients what's still outstanding",
    invoicing: 'Tracks the invoicing backlog with the team, drafts invoices and reminders, and helps with listing prices',
  };
  if (job[a.template]) skills.push({ icon: 'list', text: job[a.template]! });
  if (tools.includes('reply')) skills.push({ icon: 'chat', text: `Answers people${via.length ? ` by ${via.join(' and ')}` : ''}` });
  if (tools.includes('escalate_to_owner')) skills.push({ icon: 'alert', text: `Hands anything about money, complaints, advice or legal matters to ${names(escalationRoles(config))}` });
  if (tools.includes('request_approval')) skills.push({ icon: 'clock', text: `Asks ${names(approvalRoles(config))} before acting (they reply YES, NO or EDIT by text)` });
  if (tools.includes('remember')) skills.push({ icon: 'book', text: `Learns new facts and contacts: saved at once from ${names(['owner', 'approver'])}, from anyone else after a YES` });
  skills.push({ icon: 'moon', text: 'Keeps quiet hours: no texts between 9pm and 8am unless someone is waiting on a reply' });
  return skills;
}

export function agentPage(c: ClientSummary, a: AgentDetail, o: {
  user: Viewer; people: PersonRow[]; recent: InboxRow[]; cost30?: AgentCost; costMonth?: AgentCost; fx?: number; calls?: { calls: number; inputTokens: number; outputTokens: number }; now?: Date;
}): string {
  const config = parseAgentConfig(a.config);
  const persona = a.persona ?? a.slug;
  const fx = o.fx ?? 1;
  const sections = knowledgeSections(a.knowledge);
  const facts = sections.reduce((s, x) => s + x.facts.length, 0);
  const applied = a.updates.filter((u) => u.status === 'applied').length;
  const pending = a.updates.filter((u) => u.status === 'pending' || u.status === 'staged').length;

  const profile = `<div class="prose">${config.personality ? `<p>${esc(config.personality)}</p>` : ''}${config.tone ? `<p><b>Tone:</b> ${esc(config.tone)}</p>` : ''}
<div class="contact">${a.channels.map((ch) => `<span>${ic(channelIcon(ch.type))}${esc(channelName(ch.type))} ${esc(displayAddr(ch.address))}</span>`).join('')}</div></div>`;
  const skills = skillsOf(a, o.people).map((s) => `<div class="item"><span style="color:var(--accent)">${ic(s.icon)}</span><div class="t" style="font-weight:400">${esc(s.text)}</div></div>`).join('');
  const rules = (config.rules ?? []).length ? `<div class="prose" style="border-top:1px solid var(--line2)"><b>House rules for ${esc(persona)}</b><ul class="facts" style="padding:4px 0 0 18px">${config.rules!.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>` : '';
  const knows = sections.map((s) => `<details class="sec"><summary>${ic('book')}${esc(s.title)}<span class="n">${plural(s.facts.length, 'fact')}</span></summary><ul class="facts">${s.facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></details>`).join('')
    || '<div class="none">No knowledge yet.</div>';

  // Growth: version history (with facts added or removed) and what was learned.
  const versions = a.versions.map((v, i) => {
    const prev = a.versions[i + 1];
    const delta = prev ? factCount(v.knowledge) - factCount(prev.knowledge) : null;
    const change = delta === null ? 'first version' : delta > 0 ? `+${plural(delta, 'fact')}` : delta < 0 ? `−${plural(-delta, 'fact')}` : 'wording or settings';
    return { at: v.at, html: `<div class="ev"><span class="dot">${ic('edit')}</span><div class="t">Version ${v.version}: ${esc(change)}${v.note ? ` · ${esc(v.note)}` : ''}</div><div class="s">${esc(fmtTime(v.at, TZ, o.now))}${v.changedBy ? ` · by ${esc(v.changedBy)}` : ''}</div></div>` };
  });
  const STATUS: Record<string, [string, string]> = { applied: ['saved', 'violet'], pending: ['waiting for YES', 'warn'], staged: ['noted for review', 'warn'], rejected: ['discarded', ''], expired: ['expired', ''] };
  const learned = a.updates.map((u) => {
    const [label, tone] = STATUS[u.status] ?? [u.status, ''];
    return { at: u.at, html: `<div class="ev ${tone}"><span class="dot">${ic('book')}</span><div class="t">Learned: ${esc(describeUpdate({ kind: u.kind as 'fact', payload: u.payload as never }))}</div><div class="s">${esc(fmtTime(u.at, TZ, o.now))} · ${esc(label)} · from ${esc(displayAddr(u.proposedBy))}</div></div>` };
  });
  const timeline = [...versions, ...learned].sort((x, y) => y.at.getTime() - x.at.getTime()).slice(0, 25).map((x) => x.html).join('');
  const maxWeek = Math.max(1, ...a.learnedByWeek.map((w) => w.n));
  const weeks = a.learnedByWeek.length
    ? `<div class="hist" style="height:90px">${a.learnedByWeek.map((w) => `<div>${w.n}<i style="height:${Math.round((w.n / maxWeek) * 50)}px;background:var(--violet)"></i>${esc(new Date(`${w.week}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</div>`).join('')}</div>` : '';
  const growth = `<div class="kpis" style="padding:16px 16px 0;margin-bottom:8px">${kpi('Knowledge version', String(a.version))}${kpi('Facts known', String(facts))}${kpi('Learned', String(applied), 'saved from conversations and teaching')}${kpi('Waiting', String(pending), 'need a YES')}</div>
${weeks ? `<div class="note" style="padding-bottom:0">Facts learned per week</div>${weeks}` : ''}
<div style="padding:8px 16px 4px"><div class="tl">${timeline || '<div class="none" style="padding:0">No changes yet.</div>'}</div></div>`;

  const st = a.stats;
  const perConv = o.cost30 && st.conversations ? (o.cost30.total * fx) / st.conversations : null;
  const activity = `<div class="kpis" style="padding:16px 16px 0;margin-bottom:8px">${kpi('Conversations', String(st.conversations))}${kpi('Messages', `${st.inbound} in · ${st.outbound} out`)}${kpi('Escalations', String(st.escalations))}${kpi('Approvals asked', String(st.approvals))}${kpi('Flags', String(st.flags))}
${o.user.operator && o.cost30 ? kpi('Cost', fmtMoney(o.cost30.total * fx), perConv !== null ? `${fmtMoney(perConv)} per conversation` : '') : ''}</div>
${o.user.operator && o.calls ? `<div class="note">${plural(o.calls.calls, 'Claude call')} · ${(o.calls.inputTokens / 1000).toFixed(0)}k tokens in, ${(o.calls.outputTokens / 1000).toFixed(0)}k out${o.costMonth ? ` · this month ${fmtMoney(o.costMonth.total * fx)} (Claude ${fmtMoney(o.costMonth.claude * fx)}, texts ${fmtMoney(o.costMonth.messaging * fx)}, number ${fmtMoney(o.costMonth.numbers * fx)})` : ''}</div>` : ''}
${o.recent.slice(0, 6).map((r) => `<a class="item" href="/console/c/${esc(r.firstConversationId)}">${avatar(r.personName ?? displayAddr(r.counterpart), { small: true })}<div style="min-width:0"><div class="t">${esc(r.personName ?? displayAddr(r.counterpart))}${needsAttention(r) ? ` <span class="pill warn">needs attention</span>` : ''}</div><div class="s" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc((r.lastBody ?? '').replace(/\s+/g, ' ').slice(0, 100))}</div></div><div class="r">${esc(fmtTime(r.lastAt, TZ, o.now))}</div></a>`).join('')}`;

  const content = `<div class="page"><div class="wrap wide">
<a class="crumb" href="${clientUrl(c.slug)}/agents">${ic('back')}${esc(c.name)}</a>
<div class="agent-hero">${avatar(persona, { photo: a.hasPhoto ? `/p/${a.id}/avatar.jpg` : undefined }).replace('class="av"', 'class="av lg"')}<div><h1 class="serif" style="font-size:34px;line-height:1.1">${esc(persona)}</h1>
<div class="s" style="color:var(--mute)">${esc(templateLabel(a.template))} for ${esc(c.name)} · ${statusPill(a.status)}${o.user.operator ? ` · <code>${esc(c.slug)}.${esc(a.slug)}</code>` : ''}</div></div></div>
<div class="grid2">${card('Profile', 'chat', profile)}${card('Skills', 'check', skills + rules)}</div>
${card(`What ${persona} knows`, 'book', knows, `<span class="pill" style="margin-left:auto">${plural(facts, 'fact')}</span>`)}
${card('Growth', 'activity', growth)}
${card('Last 30 days', 'clock', activity)}</div></div>`;
  return shell(persona, content, { nav: 'clients', user: o.user, poll: 60000, version: `${a.version}:${a.updates.length}:${st.inbound + st.outbound}` });
}


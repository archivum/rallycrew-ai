// Console pages: plain server-rendered HTML, built for a phone. Every value is escaped.
import { esc } from '../channels/persona.js';
import { describeUpdate } from '../learning/updates.js';
import type { InboxRow, Timeline, TimelineItem, TodayData } from './repo.js';

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--ink:#1f2328;--mute:#656d76;--line:#e3e6ea;--in:#fff;--out:#dff3e4;--acc:#0b6bcb;--warn:#b35900}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;background:var(--bg);color:var(--ink)}
a{color:var(--acc);text-decoration:none}header{position:sticky;top:0;z-index:2;background:#111827;color:#fff;padding:12px 14px;display:flex;gap:14px;align-items:center}
header a{color:#cbd5e1;font-size:14px}header a.on{color:#fff;font-weight:600}header .t{font-weight:700;color:#fff;margin-right:auto}
main{max-width:760px;margin:0 auto;padding:12px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:10px}
.row{display:block;color:inherit}.row .top{display:flex;justify-content:space-between;gap:8px}.who{font-weight:600}.mute{color:var(--mute);font-size:13px}
.snip{color:var(--mute);font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}.badges{margin-top:6px;display:flex;gap:6px;flex-wrap:wrap}
.b{font-size:12px;border-radius:999px;padding:2px 8px;background:#eef1f4}.b.w{background:#fff1e0;color:var(--warn)}
.filters{display:flex;gap:8px;margin:0 0 10px;flex-wrap:wrap}.filters a{background:#fff;border:1px solid var(--line);border-radius:999px;padding:4px 10px;font-size:13px;color:var(--ink)}.filters a.on{background:#111827;color:#fff}
.msg{max-width:86%;margin:8px 0;padding:9px 11px;border-radius:14px;border:1px solid var(--line);white-space:pre-wrap;word-wrap:break-word}
.msg.in{background:var(--in);margin-right:auto;border-top-left-radius:4px}.msg.out{background:var(--out);margin-left:auto;border-top-right-radius:4px}
.meta{font-size:12px;color:var(--mute);margin-top:4px}.ev{font-size:13px;color:var(--mute);text-align:center;margin:10px 4px}
.ev span{background:#eceff3;border-radius:8px;padding:4px 8px;display:inline-block}.fb{font-size:13px;margin-top:6px;padding:6px 8px;border-radius:8px;background:#fff6e5}
details{margin-top:6px}summary{cursor:pointer;font-size:13px;color:var(--acc)}textarea,input[type=email]{width:100%;font:inherit;padding:8px;border:1px solid var(--line);border-radius:8px;margin:6px 0}
button{font:inherit;background:#111827;color:#fff;border:0;border-radius:8px;padding:8px 12px}button.ghost{background:#eef1f4;color:var(--ink)}
h2{font-size:16px;margin:16px 0 8px}.att{display:block;font-size:13px;margin-top:4px}
`;

const CHANNEL_ICON: Record<string, string> = { sms: '💬', email: '✉️', whatsapp: '🟢' };

export function layout(title: string, body: string, nav?: 'inbox' | 'today', opts: { refresh?: number } = {}): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><meta name="robots" content="noindex"><meta name="theme-color" content="#111827">
<link rel="manifest" href="/console/manifest.webmanifest"><link rel="apple-touch-icon" href="/console/icon.png"><meta name="apple-mobile-web-app-capable" content="yes">
${opts.refresh ? `<meta http-equiv="refresh" content="${opts.refresh}">` : ''}<style>${CSS}</style></head><body>
${nav ? `<header><span class="t">Rally Crew</span><a href="/console" class="${nav === 'inbox' ? 'on' : ''}">Inbox</a><a href="/console/today" class="${nav === 'today' ? 'on' : ''}">Today</a><form method="post" action="/console/logout" style="margin:0"><button class="ghost" style="padding:4px 8px;font-size:13px">Sign out</button></form></header>` : ''}
<main>${body}</main></body></html>`;
}

export function fmtTime(d: Date, tz: string, now = new Date()): string {
  const sameDay = d.toLocaleDateString('en-CA', { timeZone: tz }) === now.toLocaleDateString('en-CA', { timeZone: tz });
  return d.toLocaleString('en-US', { timeZone: tz, ...(sameDay ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}

export function loginPage(opts: { sent?: boolean; error?: string } = {}): string {
  const body = opts.sent
    ? `<div class="card"><h2>Check your email</h2><p>If that address has access, a sign-in link is on its way. It works once, for 15 minutes.</p></div>`
    : `<div class="card"><h2>Rally Crew console</h2>${opts.error ? `<p class="mute">${esc(opts.error)}</p>` : ''}
<form method="post" action="/console/login"><input type="email" name="email" required placeholder="you@example.com" autocomplete="email"><button>Email me a sign-in link</button></form></div>`;
  return layout('Sign in', body);
}

/** The emailed link opens this; the POST (not the GET) signs in, so mail scanners can't burn the link. */
export function confirmPage(token: string): string {
  return layout('Sign in', `<div class="card"><h2>Sign in to Rally Crew</h2><form method="post" action="/console/auth"><input type="hidden" name="t" value="${esc(token)}"><button>Continue</button></form></div>`);
}

const needsAttention = (r: InboxRow) => r.pending > 0 || r.flags > 0 || r.escalations > 0 || r.held > 0;

export function inboxPage(rows: InboxRow[], opts: { attention: boolean; client?: string; clients: string[]; now?: Date; tz?: string }): string {
  const tz = opts.tz ?? 'America/Toronto';
  const shown = rows.filter((r) => (!opts.attention || needsAttention(r)) && (!opts.client || r.clientSlug === opts.client));
  const q = (attention: boolean, client?: string) => `/console?${new URLSearchParams({ ...(attention ? { attention: '1' } : {}), ...(client ? { client } : {}) })}`;
  const filters = [
    `<a href="${q(false, opts.client)}" class="${opts.attention ? '' : 'on'}">All</a>`,
    `<a href="${q(true, opts.client)}" class="${opts.attention ? 'on' : ''}">Needs attention</a>`,
    ...(opts.clients.length > 1 ? opts.clients.map((c) => `<a href="${q(opts.attention, opts.client === c ? undefined : c)}" class="${opts.client === c ? 'on' : ''}">${esc(c)}</a>`) : []),
  ].join('');
  const list = shown.map((r) => {
    const who = r.personName ?? r.counterpart;
    const badges = [
      r.escalations ? `<span class="b w">⚠️ escalated</span>` : '', r.pending ? `<span class="b w">⏳ ${r.pending} pending</span>` : '',
      r.flags ? `<span class="b w">🚩 ${r.flags}</span>` : '', r.held ? `<span class="b">💤 held</span>` : '',
      r.learned ? `<span class="b">🧠 ${r.learned}</span>` : '', r.observed ? `<span class="b">👁 CC</span>` : '',
    ].join('');
    const last = r.lastBody ? `${r.lastDirection === 'out' ? `${esc(r.persona ?? 'Agent')}: ` : ''}${esc(r.lastBody.replace(/\s+/g, ' ').slice(0, 140))}` : '';
    return `<a class="card row" href="/console/c/${esc(r.firstConversationId)}"><div class="top"><span class="who">${esc(who)}</span><span class="mute">${esc(fmtTime(r.lastAt, tz, opts.now))}</span></div>
<div class="mute">${r.channels.map((c) => CHANNEL_ICON[c] ?? c).join(' ')} ${esc(r.roles ?? 'unknown')} · ${esc(`${r.clientSlug}.${r.agentSlug}`)}</div>
<div class="snip">${last}</div>${badges ? `<div class="badges">${badges}</div>` : ''}</a>`;
  }).join('\n');
  return layout('Inbox', `<div class="filters">${filters}</div>${list || '<p class="mute">Nothing here.</p>'}`, 'inbox', { refresh: 60 });
}

/** One grey line for something the agent did behind the scenes. */
export function eventText(action: string, d: Record<string, unknown>, tz: string): string {
  const s = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
  switch (action) {
    case 'escalate_to_owner': return `${d.urgent ? '🚨 Urgent escalation' : '⚠️ Escalated'} to the owner: ${s('summary')}`;
    case 'escalation_undelivered': return `⚠️ Escalation couldn't be delivered (no reachable owner): ${s('summary')}`;
    case 'request_approval': return `⏳ Asked for approval${s('code') ? ` ${s('code')}` : ''}: ${s('summary')}`;
    case 'approval_decided': return `${s('status') === 'approved' ? '✅' : '❌'} Approval ${s('code')} ${s('status')}${s('note') ? `: ${s('note')}` : ''}`;
    case 'approval_edited': return `✏️ Approval ${s('code')} edited (now ${s('new_code')}): ${s('instruction')}`;
    case 'approval_expired': return `⌛ Approval ${s('code')} expired without an answer`;
    case 'inbound_held': return `💤 Not answered: agent is in ${s('status') || 'setup'} mode`;
    case 'message_deferred': return `🌙 Held for quiet hours${s('send_after') ? ` until ${fmtTime(new Date(s('send_after')), tz)}` : ''}`;
    case 'email_observed': return `👁 CC'd: read along, no reply`;
    case 'draft_superseded': return `↻ Reply dropped: a newer message arrived first`;
    case 'onboarding_submitted': return `📋 Onboarding finished: ${String(d.updates ?? 0)} item(s) sent for approval`;
    default: return action;
  }
}

function itemHtml(t: Timeline, it: TimelineItem, now?: Date): string {
  if (it.kind === 'event') return `<div class="ev"><span>${esc(eventText(it.action, it.detail, t.timezone))} · ${esc(fmtTime(it.at, t.timezone, now))}</span></div>`;
  if (it.kind === 'update') {
    const status = { staged: 'noted for the onboarding review', pending: 'waiting for YES', applied: 'saved', rejected: 'discarded', expired: 'expired' }[it.status] ?? it.status;
    return `<div class="ev"><span>🧠 ${esc(describeUpdate({ kind: it.updateKind as 'fact', payload: it.payload as never }))} (${esc(status)}) · ${esc(fmtTime(it.at, t.timezone, now))}</span></div>`;
  }
  const who = it.direction === 'out' ? (t.persona ?? 'Agent') : (t.personName ?? 'Them');
  const atts = it.attachments.map((a) => `<a class="att" href="/console/a/${esc(a.id)}">📎 ${esc(a.filename)} (${Math.max(1, Math.round(a.size / 1024))} KB)</a>`).join('');
  const fb = it.feedback.map((f) => `<div class="fb">${f.kind === 'flag' ? '🚩' : '🧠 Taught:'} ${esc(f.note)} <span class="mute">(${esc(f.author)}${f.status === 'resolved' ? ', resolved' : ''})</span></div>`).join('');
  const actions = it.direction === 'out'
    ? `<details><summary>Feedback</summary>
<form method="post" action="/console/m/${esc(it.id)}/flag"><textarea name="note" rows="2" required placeholder="What should be better? (e.g. too long, should have escalated)"></textarea><button>🚩 Flag for review</button></form>
<form method="post" action="/console/m/${esc(it.id)}/teach"><textarea name="fact" rows="2" required placeholder="Teach ${esc(t.persona ?? 'the agent')} the right fact (saved to knowledge now)"></textarea><button class="ghost">🧠 Teach</button></form></details>`
    : '';
  return `<div class="msg ${it.direction}" id="m-${esc(it.id)}">${esc(it.body)}${atts}<div class="meta">${esc(who)} · ${CHANNEL_ICON[it.channel] ?? esc(it.channel)} · ${esc(fmtTime(it.at, t.timezone, now))}</div>${fb}${actions}</div>`;
}

export function conversationPage(t: Timeline, now?: Date): string {
  const head = `<div class="card"><div class="who">${esc(t.personName ?? t.counterparts[0] ?? 'Unknown')}</div>
<div class="mute">${esc(t.roles ?? 'not a known person')} · ${esc(t.counterparts.join(', '))} · ${esc(`${t.clientSlug}.${t.agentSlug}`)}</div></div>`;
  const items = t.items.map((it) => itemHtml(t, it, now)).join('\n');
  return layout(t.personName ?? 'Conversation', `${head}${items || '<p class="mute">No messages yet.</p>'}<script>scrollTo(0,document.body.scrollHeight)</script>`, 'inbox', { refresh: 15 });
}

export function todayPage(d: TodayData, tz = 'America/Toronto', now?: Date): string {
  const link = (id: string | null, text: string) => (id ? `<a href="/console/c/${esc(id)}">${text}</a>` : text);
  const section = (title: string, rows: string[], empty: string) => `<h2>${esc(title)}</h2>${rows.length ? rows.join('') : `<p class="mute">${esc(empty)}</p>`}`;
  return layout('Today', [
    section('Waiting for approval', d.approvals.map((a) => `<div class="card">${link(a.conversationId, `<b>${esc(a.code)}</b> ${esc(a.summary)}`)}<div class="mute">${esc(a.clientSlug)} · asked ${esc(fmtTime(a.createdAt, tz, now))} · expires ${esc(fmtTime(a.expiresAt, tz, now))}</div></div>`), 'Nothing pending.'),
    section('Onboarding', d.sessions.map((s) => `<div class="card"><b>${esc(s.address)}</b> <span class="mute">${esc(s.clientSlug)} · ${esc(s.status)}</span><div class="mute">Answered ${s.covered}/${s.total} (required ${s.requiredCovered}/${s.required}) · ${s.staged} noted for review · started ${esc(fmtTime(s.startedAt, tz, now))}</div></div>`), 'No onboarding in the last week.'),
    section('Open flags', d.flags.map((f) => `<div class="card">${link(f.conversationId, `🚩 ${esc(f.note)}`)}<div class="mute">${esc(f.clientSlug)} · ${esc(f.author)} · ${esc(fmtTime(f.createdAt, tz, now))}</div>${f.messageBody ? `<div class="snip">${esc(f.messageBody.slice(0, 160))}</div>` : ''}</div>`), 'No open flags.'),
    section('Problems (last 3 days)', d.problems.map((p) => `<div class="card">${link(p.conversationId, esc(eventText(p.action, p.detail, tz)))}<div class="mute">${esc(p.clientSlug)} · ${esc(fmtTime(p.createdAt, tz, now))}</div></div>`), 'No problems.'),
  ].join(''), 'today', { refresh: 60 });
}

export const MANIFEST = JSON.stringify({
  name: 'Rally Crew console', short_name: 'Rally Crew', start_url: '/console', scope: '/console', display: 'standalone',
  background_color: '#111827', theme_color: '#111827', icons: [{ src: '/console/icon.png', sizes: '180x180', type: 'image/png' }],
});

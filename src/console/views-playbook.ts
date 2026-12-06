// The playbook page: a process as a timeline, top to bottom, grouped by phase. Read mode is
// clean; edit mode (?edit=1) adds a form per step, move and delete buttons, and "add a step here".
import { esc } from '../channels/persona.js';
import { ACTORS, PLAYBOOKS, type Actor, type PlaybookChange, type PlaybookStep } from './playbook.js';
import { fmtTime, ic, plural, shell, type Viewer } from './views.js';

const TZ = 'America/Toronto';
const ACTOR_CLASS: Record<Actor, string> = { rally_crew: 'blue', client: 'warn', agent: 'violet', platform: 'ok' };
const ACTOR_HINT: Record<Actor, string> = { rally_crew: 'Jan or the team does it', client: 'The client does it', agent: 'The agent does it by itself', platform: 'A command or the platform sends it' };
const actorPill = (a: Actor) => `<span class="pill ${ACTOR_CLASS[a]}">${esc(ACTORS[a])}</span>`;

/** Step text: paragraphs, "- " bullets, **bold** and `code`. Escaped first, so nothing in it runs. */
export function renderBody(text: string): string {
  const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const out: string[] = [];
  let list: string[] = [];
  const flush = () => { if (list.length) out.push(`<ul>${list.join('')}</ul>`); list = []; };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (/^[-•]\s+/.test(line)) { list.push(`<li>${inline(line.replace(/^[-•]\s+/, ''))}</li>`); continue; }
    flush();
    if (line) out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join('');
}

const actorSelect = (selected: Actor) =>
  `<select name="actor">${(Object.keys(ACTORS) as Actor[]).map((a) => `<option value="${a}"${a === selected ? ' selected' : ''}>${esc(ACTORS[a])}: ${esc(ACTOR_HINT[a])}</option>`).join('')}</select>`;

function stepForm(action: string, s: Partial<PlaybookStep>, submit: string, extra = ''): string {
  return `<form method="post" action="${action}" class="pbform">${extra}
<div class="pbgrid"><label>Phase<input name="phase" required maxlength="80" value="${esc(s.phase ?? '')}"></label>
<label>When<input name="timing" maxlength="40" placeholder="e.g. Day 2" value="${esc(s.timing ?? '')}"></label></div>
<label>Step<input name="title" required maxlength="120" value="${esc(s.title ?? '')}"></label>
<label>Who<span class="sel">${actorSelect(s.actor ?? 'rally_crew')}</span></label>
<label>Details<textarea name="body" rows="6" maxlength="4000" placeholder="One line per point. Start a line with - for a bullet; **bold**, \`command\`">${esc(s.body ?? '')}</textarea></label>
<button class="btn primary">${esc(submit)}</button></form>`;
}

export interface PlaybookPageData { playbook: string; steps: PlaybookStep[]; changes: PlaybookChange[] }

export function playbookPage(d: PlaybookPageData, o: { user: Viewer; edit: boolean; now: Date }): string {
  const book = PLAYBOOKS.find((p) => p.slug === d.playbook) ?? PLAYBOOKS[0];
  const base = `/console/playbook/${encodeURIComponent(book.slug)}`;
  const phases = [...new Set(d.steps.map((s) => s.phase))];
  const timings = d.steps.map((s) => s.timing).filter(Boolean);
  const span = timings.length > 1 ? `${timings[0]!.split(' ')[0]} ${timings[0]!.split(' ')[1] ?? ''} → ${timings.at(-1)}` : '';
  const counts = (Object.keys(ACTORS) as Actor[]).map((a) => [a, d.steps.filter((s) => s.actor === a).length] as const).filter(([, n]) => n);

  const addHere = (afterId: string, phase: string) => o.edit
    ? `<details class="pbadd"><summary>${ic('plus')}Add a step here</summary>${stepForm(`${base}/steps`, { phase, actor: 'rally_crew' }, 'Add step', `<input type="hidden" name="after" value="${esc(afterId)}">`)}</details>`
    : '';

  let lastPhase = '';
  const items = d.steps.map((s, i) => {
    const phaseHead = s.phase !== lastPhase ? `<li class="pbphase"><span>${esc(s.phase)}</span></li>` : '';
    lastPhase = s.phase;
    const tools = o.edit ? `<div class="pbtools">
<details class="pbedit"><summary class="btn">${ic('edit')}Edit</summary>${stepForm(`/console/playbook/steps/${esc(s.id)}`, s, 'Save')}</details>
<form method="post" action="/console/playbook/steps/${esc(s.id)}/move"><input type="hidden" name="dir" value="up"><button class="btn" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button></form>
<form method="post" action="/console/playbook/steps/${esc(s.id)}/move"><input type="hidden" name="dir" value="down"><button class="btn" ${i === d.steps.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button></form>
<form method="post" action="/console/playbook/steps/${esc(s.id)}/delete" onsubmit="return confirm('Delete this step? It stays in the change log.')"><button class="btn" aria-label="Delete">${ic('x')}</button></form>
</div>` : '';
    const edited = s.updatedBy && s.updatedBy !== 'seed' ? `<div class="pbby">Edited by ${esc(s.updatedBy)}, ${esc(fmtTime(s.updatedAt, TZ, o.now))}</div>` : '';
    return `${phaseHead}<li class="pbstep" id="step-${esc(s.id)}"><span class="pbn">${i + 1}</span>
<div class="pbcard"><div class="pbtop"><h3>${esc(s.title)}</h3>${s.timing ? `<span class="pbwhen">${esc(s.timing)}</span>` : ''}</div>
<div class="pbmeta">${actorPill(s.actor)}</div>
<div class="pbbody">${renderBody(s.body)}</div>${edited}${tools}</div></li>
${addHere(s.id, s.phase) ? `<li class="pbgap">${addHere(s.id, s.phase)}</li>` : ''}`;
  }).join('');

  const first = o.edit ? `<li class="pbgap">${addHere('', d.steps[0]?.phase ?? 'Before the call').replace('Add a step here', 'Add a step at the top')}</li>` : '';
  const empty = d.steps.length ? '' : `<div class="empty">${ic('list')}No steps yet.${o.edit ? '' : ` <a href="${base}?edit=1">Add the first one</a>.`}</div>`;
  const changes = d.changes.length
    ? `<section class="card"><h2>${ic('clock')}Recent changes</h2>${d.changes.map((c) => `<div class="item"><div style="min-width:0"><div class="t">${esc(c.by)} ${esc(c.action)} <b>${esc(c.title)}</b></div><div class="s">${esc(fmtTime(c.at, TZ, o.now))}</div></div></div>`).join('')}</section>`
    : '';

  const body = `<div class="page"><div class="pbwrap">
<div class="pbhead"><div><h1 class="serif" style="margin-bottom:6px">Playbook</h1>
<nav class="ctabs">${PLAYBOOKS.map((p) => `<a href="/console/playbook/${p.slug}" class="${p.slug === book.slug ? 'on' : ''}">${esc(p.title)}</a>`).join('')}</nav></div>
<a class="btn${o.edit ? ' primary' : ''}" href="${o.edit ? base : `${base}?edit=1`}">${o.edit ? `${ic('check')}Done` : `${ic('edit')}Edit`}</a></div>
<p class="pbblurb">${esc(book.blurb)}${o.edit ? ' Every change is logged with who made it.' : ''}</p>
<div class="pbsum"><span>${plural(d.steps.length, 'step')} · ${plural(phases.length, 'phase')}${span ? ` · ${esc(span)}` : ''}</span>
<span class="pblegend">${counts.map(([a, n]) => `${actorPill(a)}<small>${n}</small>`).join('')}</span></div>
${empty}<ol class="pb">${first}${items}</ol>
${changes}</div></div>`;
  return shell(`${book.title} playbook`, body, { nav: 'playbook', user: o.user, version: `${d.steps.length}:${d.changes[0]?.id ?? ''}` });
}

// How agents learn. Facts and contacts an agent is told become agent_updates:
//   - during onboarding they are staged, then sent for approval as one batch;
//   - from an approver they are saved straight away (they are the authority);
//   - from other staff they go for approval one at a time.
// Nothing reaches the agent's knowledge or contact list until a person says YES,
// and every knowledge change is a profile version that can be rolled back.
import type { ChannelRecord, ContactPayload, FactPayload, OnboardingSession, AgentUpdate } from '../store/types.js';
import { requestApproval, displayName, type ApprovalDeps } from '../approvals/service.js';

/** Roles an agent may give someone. Owner and approver are only ever granted by a person (onboard golive / people script). */
export const PROPOSABLE_ROLES = ['tenant', 'guest', 'worker', 'customer', 'staff'] as const;
/** Who may teach an agent outside onboarding. Guests and strangers can't change what it knows. */
export const TEACHER_ROLES = ['owner', 'approver', 'staff'];

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface RememberInput {
  kind: 'fact' | 'contact';
  topic: string;
  fact: string;
  contact_name: string;
  contact_role: string;
  contact_phone: string;
  contact_email: string;
  covers: string[];
}

export interface LearnContext {
  channel: ChannelRecord;
  conversationId: string;
  from: string;
  senderName: string | null;
  senderRoles: string[];
  approvalRoles: string[];
  session: OnboardingSession | null;
  persona: string;
}

export function describeUpdate(u: Pick<AgentUpdate, 'kind' | 'payload'>): string {
  if (u.kind === 'fact') {
    const p = u.payload as FactPayload;
    return `${p.topic ? `${p.topic}: ` : ''}${p.fact}`;
  }
  const p = u.payload as ContactPayload;
  const how = [p.phone, p.email].filter(Boolean).join(', ');
  return `New ${p.role}: ${p.name}${how ? ` (${how})` : ''}${p.notes ? `, ${p.notes}` : ''}`;
}

/** North American numbers as people type them: "647 555 1234" → +16475551234. */
function normalizePhone(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const digits = t.replace(/[^\d+]/g, '');
  if (E164.test(digits)) return digits;
  const d = digits.replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}

function validate(input: RememberInput): { kind: 'fact'; payload: FactPayload } | { kind: 'contact'; payload: ContactPayload } | string {
  if (input.kind === 'fact') {
    const fact = input.fact.trim();
    if (!fact) return 'Not saved: the fact is empty.';
    return { kind: 'fact', payload: { topic: input.topic.trim().slice(0, 60), fact: fact.slice(0, 600) } };
  }
  const name = input.contact_name.trim();
  if (!name) return 'Not saved: a contact needs a name.';
  if (!(PROPOSABLE_ROLES as readonly string[]).includes(input.contact_role)) {
    return `Not saved: you can only add contacts as ${PROPOSABLE_ROLES.join(', ')}. Owner and approver roles are set by the Rally Crew team.`;
  }
  const phone = input.contact_phone.trim() ? normalizePhone(input.contact_phone) : null;
  if (input.contact_phone.trim() && !phone) return `Not saved: "${input.contact_phone}" doesn't look like a phone number. Ask for it again or leave it empty.`;
  const email = input.contact_email.trim().toLowerCase() || null;
  if (email && !EMAIL.test(email)) return `Not saved: "${input.contact_email}" doesn't look like an email address.`;
  return { kind: 'contact', payload: { name: name.slice(0, 80), role: input.contact_role, phone, email, notes: input.fact.trim().slice(0, 300) || null } };
}

/** The `remember` tool. Returns the tool result for the model. */
export async function remember(deps: ApprovalDeps, ctx: LearnContext, input: RememberInput): Promise<string> {
  const { channel } = ctx;
  const isTeacher = ctx.senderRoles.some((r) => TEACHER_ROLES.includes(r));
  if (!ctx.session && !isTeacher) {
    return 'Not saved: only the business\'s own team can teach you new facts. Answer from your knowledge, or escalate.';
  }
  const v = validate(input);
  if (typeof v === 'string') return v;

  const base = { clientId: channel.clientId, agentId: channel.agentId, proposedBy: ctx.from, kind: v.kind, payload: v.payload };
  if (ctx.session) {
    await deps.store.createUpdate({ ...base, sessionId: ctx.session.id, status: 'staged' });
    const known = new Set(ctx.session.questions.map((x) => x.id));
    await deps.store.markCovered(ctx.session.id, input.covers.filter((c) => known.has(c)));
    const n = (await deps.store.listUpdates(channel.clientId, { sessionId: ctx.session.id, status: 'staged' })).length;
    return `Noted (${n} so far, all reviewed together at the end). Carry on with the conversation; this did not send anything.`;
  }

  const update = await deps.store.createUpdate({ ...base, sessionId: null, status: 'pending' });
  if (ctx.senderRoles.some((r) => ctx.approvalRoles.includes(r))) {
    await applyUpdates(deps, channel.clientId, channel.agentId, [update.id], ctx.from);
    return 'Saved to your knowledge. Confirm briefly with reply.';
  }
  const who = displayName(ctx.senderName, ctx.from);
  const approval = await requestApproval(deps, {
    channel, conversationId: ctx.conversationId, requester: ctx.from, actionType: 'agent_update',
    summary: `${who} told ${ctx.persona} something new. Save it? ${describeUpdate(update)}`,
    payload: { on_approve: { body: '' }, on_reject: { body: '' }, apply: { update_ids: [update.id] } },
  });
  if (!approval) return 'Not saved: there is no approver set up to confirm it. Thank them and say you\'ve passed it on.';
  await deps.store.setUpdates(channel.clientId, [update.id], { status: 'pending', approvalId: approval.id });
  return 'Sent for a quick check before it\'s saved. Thank them with reply; don\'t say it\'s saved yet.';
}

/** The `complete_onboarding` tool: everything staged in the session goes for approval as one batch. */
export async function completeOnboarding(deps: ApprovalDeps, ctx: LearnContext): Promise<string> {
  const { channel, session } = ctx;
  if (!session) return 'There is no onboarding in progress.';
  const staged = await deps.store.listUpdates(channel.clientId, { sessionId: session.id, status: 'staged' });
  const ids = staged.map((u) => u.id);
  const who = displayName(ctx.senderName, ctx.from);
  const first = who.startsWith('+') || who.includes('@') ? '' : ` ${who.split(' ')[0]}`;

  if (ids.length && ctx.senderRoles.some((r) => ctx.approvalRoles.includes(r))) {
    await applyUpdates(deps, channel.clientId, channel.agentId, ids, ctx.from);
  } else if (ids.length) {
    const lines = staged.map((u, i) => `${i + 1}. ${describeUpdate(u)}`);
    let list = lines.join('\n');
    if (list.length > 1200) {
      const kept: string[] = [];
      for (const l of lines) { if ((kept.join('\n') + l).length > 1100) break; kept.push(l); }
      list = `${kept.join('\n')}\n...and ${lines.length - kept.length} more (npm run onboard -- status ${channel.clientSlug})`;
    }
    const approval = await requestApproval(deps, {
      channel, conversationId: ctx.conversationId, requester: ctx.from, actionType: 'agent_update',
      summary: `${who} finished onboarding with ${ctx.persona}. Save these ${ids.length}?\n${list}`,
      payload: {
        on_approve: { body: `All set${first}, everything you told me is saved. I'm ready to help.` },
        on_reject: { body: '' },
        apply: { update_ids: ids },
      },
    });
    if (!approval) return 'Could not send for review: no approver is set up. Tell them thanks and that the team will be in touch.';
    await deps.store.setUpdates(channel.clientId, ids, { status: 'pending', approvalId: approval.id });
  }
  await deps.store.setSessionStatus(session.id, 'submitted');
  await deps.store.audit({
    clientId: channel.clientId, agentId: channel.agentId, conversationId: ctx.conversationId, action: 'onboarding_submitted',
    detail: { session_id: session.id, address: ctx.from, updates: ids.length },
  });
  return ids.length
    ? 'Onboarding is complete and everything went for a final check. Thank them with reply and say you\'ll confirm once it\'s all saved.'
    : 'Onboarding is complete (nothing new to save). Thank them with reply.';
}

/** Applies approved updates: facts become one knowledge version, contacts are added to the client. */
export async function applyUpdates(deps: Pick<ApprovalDeps, 'store' | 'now'>, clientId: string, agentId: string, ids: string[], decidedBy: string): Promise<number> {
  const updates = (await deps.store.listUpdates(clientId, { ids })).filter((u) => u.status === 'staged' || u.status === 'pending');
  if (!updates.length) return 0;
  const facts = updates.filter((u) => u.kind === 'fact');
  if (facts.length) {
    const proposers = [...new Set(facts.map((u) => u.proposedBy))];
    const names = await Promise.all(proposers.map(async (a) => displayName((await deps.store.findSender(clientId, a))?.name, a)));
    const date = (deps.now ?? (() => new Date()))().toISOString().slice(0, 10);
    const text = [`## Learned ${date} (from ${names.join(', ')})`, ...facts.map((u) => `- ${describeUpdate(u)}`)].join('\n');
    await deps.store.appendKnowledge(clientId, agentId, text, decidedBy, `learned ${facts.length} fact(s)`);
  }
  for (const u of updates.filter((x) => x.kind === 'contact')) {
    const p = u.payload as ContactPayload;
    await deps.store.addClientPerson(clientId, { name: p.name, phone: p.phone, email: p.email, role: p.role, notes: p.notes });
  }
  await deps.store.setUpdates(clientId, updates.map((u) => u.id), { status: 'applied', decidedBy });
  await deps.store.audit({
    clientId, agentId, action: 'agent_updates_applied',
    detail: { ids: updates.map((u) => u.id), facts: facts.length, contacts: updates.length - facts.length, decided_by: decidedBy },
  });
  return updates.length;
}

export async function rejectUpdates(deps: Pick<ApprovalDeps, 'store'>, clientId: string, agentId: string, ids: string[], status: 'rejected' | 'expired', decidedBy?: string) {
  if (!ids.length) return;
  await deps.store.setUpdates(clientId, ids, { status, decidedBy });
  await deps.store.audit({ clientId, agentId, action: `agent_updates_${status}`, detail: { ids, decided_by: decidedBy ?? null } });
}

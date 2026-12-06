import type { FastifyBaseLogger } from 'fastify';
import type { CreateMessage, InboundJob } from '../agent/handle-inbound.js';
import { approvalRoles, parseAgentConfig, type AgentConfig } from '../agent/config.js';
import { contactStaff, deliver, type DeliveryDeps } from '../delivery.js';
import type { ApprovalPayload, ApprovalRecord, ChannelRecord, PersonRecord } from '../store/types.js';
import { parseApprovalReply, pickCode } from './codes.js';
import { roleLabel } from '../channels/index.js';
import { reviseApproval } from './revise.js';
import { applyUpdates, rejectUpdates } from '../learning/updates.js';

export const APPROVAL_TTL_HOURS = 48;
/** Results reach a requester during quiet hours only if they texted within this window. */
const QUIET_GRACE_MIN = 60;

export interface ApprovalDeps extends DeliveryDeps {
  createMessage: CreateMessage;
  model: string;
}

interface AgentInfo {
  config: AgentConfig;
  clientName: string;
  timezone: string;
  persona: string;
}

async function agentInfo(deps: ApprovalDeps, clientId: string, agentId: string): Promise<AgentInfo> {
  const row = await deps.store.loadAgent(clientId, agentId);
  if (!row) throw new Error(`agent ${agentId} not found for client ${clientId}`);
  const config = parseAgentConfig(row.config);
  return { config, clientName: row.clientName, timezone: row.timezone, persona: config.persona_name ?? 'the assistant' };
}

const labelFor = (info: AgentInfo, to: string) => `${info.config.persona_name ?? 'agent'} → ${to}`;

async function requesterLabel(deps: ApprovalDeps, info: AgentInfo, clientId: string, address: string) {
  return labelFor(info, roleLabel((await deps.store.findSender(clientId, address))?.roles ?? []));
}

/** Name for texts: drops internal labels like "(demo owner)". Falls back to the address. */
export function displayName(name: string | null | undefined, address: string): string {
  const clean = name?.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return clean || address;
}

async function nameOf(deps: ApprovalDeps, clientId: string, address: string): Promise<string> {
  return displayName((await deps.store.findSender(clientId, address))?.name, address);
}

/**
 * The approver's text. With one request waiting there is no code: plain YES / NO / EDIT
 * works. With several, each carries a ref so the approver can say which.
 */
function requestText(a: ApprovalRecord, requesterName: string, opts: { showRef: boolean; revised?: boolean }): string {
  const ref = opts.showRef ? ` (ref ${a.code})` : '';
  const head = opts.revised ? `Revised${ref}: ${a.summary}` : `Approval needed${ref}: ${a.summary}`;
  const code = opts.showRef ? ` ${a.code}` : '';
  // Learning approvals can't be edited in place: corrections come back through the conversation.
  const how = a.payload.apply
    ? `Reply YES${code} to save or NO${code} to discard.`
    : `Reply YES${code} or NO${code}, or EDIT${code} with your changes.`;
  const body = a.payload.on_approve.body;
  const preview = body ? `If you approve, I'll send ${requesterName}: "${body}"` : null;
  return [head, preview, how].filter(Boolean).join('\n\n');
}

/** Codes are only worth showing when more than one request is waiting. */
async function needsRef(deps: ApprovalDeps, clientId: string): Promise<boolean> {
  return (await deps.store.pendingApprovals(clientId)).length > 1;
}

/**
 * Texts staff (approvers) from the agent's SMS number and records it in their conversation
 * with the agent. Approvals always run over text, even when the request came in by email,
 * because YES/NO replies are only accepted from an approver's phone.
 */
async function textStaff(
  deps: ApprovalDeps, channel: ChannelRecord, people: PersonRecord[], body: string, reason: string, info: AgentInfo,
  opts: { respectQuietHours?: boolean } = {},
) {
  const agent = { clientId: channel.clientId, agentId: channel.agentId, timezone: info.timezone };
  for (const p of people) {
    if (!p.phone) continue;
    const ok = await contactStaff(deps, agent, { phone: p.phone }, body, {
      reason, debugLabel: labelFor(info, 'approver'), respectQuietHours: opts.respectQuietHours,
    });
    if (!ok) throw new Error(`agent ${channel.agentId} has no SMS number to text approvers from`);
  }
}

async function createWithCode(deps: ApprovalDeps, fields: Omit<Parameters<ApprovalDeps['store']['createApproval']>[0], 'code' | 'ttlHours'>) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = pickCode(await deps.store.pendingCodes(fields.clientId));
    const created = await deps.store.createApproval({ ...fields, code, ttlHours: APPROVAL_TTL_HOURS });
    if (created) return created;
  }
  throw new Error('could not allocate an approval code');
}

export interface ApprovalRequest {
  channel: ChannelRecord;
  conversationId: string;
  requester: string;
  actionType: string;
  summary: string;
  payload: ApprovalPayload;
}

/** Creates an approval and texts every approver. Returns null when the client has no approver with a phone. */
export async function requestApproval(deps: ApprovalDeps, req: ApprovalRequest): Promise<ApprovalRecord | null> {
  const { channel } = req;
  const info = await agentInfo(deps, channel.clientId, channel.agentId);
  const approvers = (await deps.store.listPeople(channel.clientId, approvalRoles(info.config))).filter((p) => p.phone);
  if (approvers.length === 0) return null;

  const approval = await createWithCode(deps, {
    clientId: channel.clientId, agentId: channel.agentId, conversationId: req.conversationId,
    requester: req.requester, actionType: req.actionType, summary: req.summary, payload: req.payload,
  });
  await deps.store.audit({
    clientId: channel.clientId, agentId: channel.agentId, conversationId: req.conversationId, action: 'request_approval',
    detail: { approval_id: approval.id, code: approval.code, action_type: req.actionType, summary: req.summary, requester: req.requester },
  });
  const requesterName = await nameOf(deps, channel.clientId, req.requester);
  const showRef = await needsRef(deps, channel.clientId);
  await textStaff(deps, channel, approvers, requestText(approval, requesterName, { showRef }), 'approval_request', info);
  return approval;
}

/**
 * Handles YES/NO/EDIT from an approver. Returns false when the message isn't an approval
 * reply (or the sender isn't an approver), so it goes to the agent as usual.
 */
export async function handleApprovalReply(deps: ApprovalDeps, job: InboundJob, log: FastifyBaseLogger): Promise<boolean> {
  const parsed = parseApprovalReply(job.body);
  if (!parsed) return false;
  const { channel } = job;
  const info = await agentInfo(deps, channel.clientId, channel.agentId);
  const roles = approvalRoles(info.config);
  const approvers = await deps.store.listPeople(channel.clientId, roles);
  const approver = approvers.find((p) => p.phone === job.from);
  if (!approver) return false;

  const answer = async (body: string) =>
    deliver(deps, { channel, conversationId: job.conversationId, to: job.from, body, reason: 'approval_reply', timezone: info.timezone, inReplyTo: job.messageSid, debugLabel: labelFor(info, 'approver') });

  const pending = await deps.store.pendingApprovals(channel.clientId);
  const list = () => pending.map((a) => `${a.code}: ${a.summary}`).join('\n\n');
  let target: ApprovalRecord | undefined;
  if (parsed.code) {
    target = pending.find((a) => a.code === parsed.code);
    if (!target) {
      const known = await deps.store.findApprovalByCode(channel.clientId, parsed.code);
      const status = !known ? `I couldn't find a request with ref ${parsed.code}.`
        : known.status === 'pending' || known.status === 'expired' ? `That request (${parsed.code}) expired, so nothing was sent.`
        : known.status === 'edited' ? `That request (${parsed.code}) was replaced by a revised version.`
        : `That request (${parsed.code}) was already ${known.status}${known.decidedByName ? ` by ${displayName(known.decidedByName, '')}` : ''}, so nothing more was sent.`;
      await answer(pending.length ? `${status}\n\nStill waiting on you:\n\n${list()}` : status);
      return true;
    }
  } else if (pending.length === 1) {
    target = pending[0];
  } else if (pending.length === 0) {
    return false; // a bare "yes" with nothing pending is just conversation
  } else {
    await answer(`You have ${pending.length} requests waiting. Reply YES or NO with the ref, e.g. YES ${pending[0].code}:\n\n${list()}`);
    return true;
  }

  const requesterConv = await deps.store.loadConversation(channel.clientId, target.conversationId);
  if (!requesterConv) throw new Error(`conversation ${target.conversationId} for approval ${target.id} not found`);
  const requesterName = await nameOf(deps, channel.clientId, target.requester);
  const others = approvers.filter((p) => p.personId !== approver.personId && p.phone);

  if (parsed.decision === 'edit' && target.payload.apply) {
    await answer('To change what I learned, reply NO and tell me the corrections (or tell me directly). Reply YES to save it as is.');
    return true;
  }

  if (parsed.decision === 'edit') {
    const revision = await reviseApproval(
      deps.createMessage, deps.model,
      { business: info.clientName, persona: info.persona, requesterName },
      target, parsed.instruction,
      { clientId: channel.clientId, agentId: channel.agentId, conversationId: target.conversationId, purpose: 'revise_approval' },
    ).catch((err) => { log.error({ client_id: channel.clientId, err }, 'approval revision failed'); return null; });
    if (!revision) {
      await answer(`Sorry, I couldn't make that change. The request is still waiting: reply YES or NO, or EDIT with different wording.`);
      return true;
    }
    const old = await deps.store.decideApproval(target.id, 'edited', approver.personId, parsed.instruction);
    if (!old) {
      await answer(`That request was just decided or expired, so I didn't change it.`);
      return true;
    }
    const revised = await createWithCode(deps, {
      clientId: channel.clientId, agentId: channel.agentId, conversationId: target.conversationId,
      requester: target.requester, actionType: target.actionType, summary: revision.summary, payload: revision.payload,
    });
    await deps.store.setReplacedBy(target.id, revised.id);
    await deps.store.audit({
      clientId: channel.clientId, agentId: channel.agentId, conversationId: target.conversationId, action: 'approval_edited',
      detail: { approval_id: target.id, code: target.code, replaced_by: revised.id, new_code: revised.code, by: approver.personId, instruction: parsed.instruction },
    });
    const showRef = await needsRef(deps, channel.clientId);
    await textStaff(deps, channel, [approver, ...others], requestText(revised, requesterName, { showRef, revised: true }), 'approval_request', info);
    return true;
  }

  const status = parsed.decision === 'approve' ? 'approved' : 'rejected';
  const decided = await deps.store.decideApproval(target.id, status, approver.personId, parsed.note);
  if (!decided) {
    const now = await deps.store.findApprovalByCode(channel.clientId, target.code);
    const by = now?.decidedByName ? ` by ${displayName(now.decidedByName, '')}` : '';
    await answer(`That request was already ${now?.status ?? 'closed'}${by}, so nothing more was sent.`);
    return true;
  }
  await deps.store.audit({
    clientId: channel.clientId, agentId: channel.agentId, conversationId: target.conversationId, action: 'approval_decided',
    detail: { approval_id: target.id, code: target.code, status, by: approver.personId, note: parsed.note },
  });

  const updateIds = target.payload.apply?.update_ids ?? [];
  if (updateIds.length) {
    try {
      if (status === 'approved') await applyUpdates(deps, channel.clientId, channel.agentId, updateIds, approver.phone ?? approver.personId);
      else await rejectUpdates(deps, channel.clientId, channel.agentId, updateIds, 'rejected', approver.phone ?? approver.personId);
    } catch (err) {
      log.error({ client_id: channel.clientId, err, approval_id: target.id }, 'applying agent updates failed');
      await answer(`Something went wrong saving that, so nothing was changed. The team has been notified.`);
      return true;
    }
  }

  const body = status === 'approved' ? target.payload.on_approve.body : target.payload.on_reject.body;
  const verb = updateIds.length ? (status === 'approved' ? 'Saved' : 'Discarded') : status === 'approved' ? 'Approved' : 'Declined';
  const ref = pending.length > 1 ? ` (${target.code})` : '';
  if (!body) {
    // Nothing to tell the requester (e.g. a fact a staff member mentioned in passing).
    await answer(`${verb}${ref}.`);
  } else {
    const result = await deliver(deps, {
      channel: requesterConv.channel, conversationId: target.conversationId, to: target.requester, body,
      reason: `approval_${status}`, timezone: info.timezone, quietHoursGraceMinutes: QUIET_GRACE_MIN,
      debugLabel: await requesterLabel(deps, info, channel.clientId, target.requester),
    });
    await answer(result.sent
      ? `${verb}${ref}. I've let ${requesterName} know.`
      : `${verb}${ref}. It's quiet hours, so ${requesterName} will get the message ${result.local}.`);
  }
  if (others.length) {
    const who = displayName(approver.name, approver.phone ?? '');
    await textStaff(deps, channel, others, `${who} ${status} this: ${target.summary}`, 'approval_notice', info);
  }
  return true;
}

/** Expires approvals past their deadline and tells the requester. Called by the background sweeper. */
export async function expireApprovals(deps: ApprovalDeps, log: FastifyBaseLogger): Promise<number> {
  const expired = await deps.store.expireDueApprovals(50);
  for (const a of expired) {
    try {
      const info = await agentInfo(deps, a.clientId, a.agentId);
      const conv = await deps.store.loadConversation(a.clientId, a.conversationId);
      await deps.store.audit({ clientId: a.clientId, agentId: a.agentId, conversationId: a.conversationId, action: 'approval_expired', detail: { approval_id: a.id, code: a.code } });
      if (a.payload.apply?.update_ids.length) {
        // Unconfirmed learning just lapses; nobody needs a message about it.
        await rejectUpdates(deps, a.clientId, a.agentId, a.payload.apply.update_ids, 'expired');
        continue;
      }
      if (!conv) continue;
      const requesterName = await nameOf(deps, a.clientId, a.requester);
      const first = requesterName.startsWith('+') ? '' : ` ${requesterName.split(' ')[0]}`;
      await deliver(deps, {
        channel: conv.channel, conversationId: a.conversationId, to: a.requester,
        body: `Sorry${first}, I couldn't confirm your request in time, so the usual arrangement stands. Text me if you'd like me to try again.`,
        reason: 'approval_expired', timezone: info.timezone, quietHoursGraceMinutes: QUIET_GRACE_MIN,
        debugLabel: await requesterLabel(deps, info, a.clientId, a.requester),
      });
      const approvers = await deps.store.listPeople(a.clientId, approvalRoles(info.config));
      await textStaff(
        deps, conv.channel, approvers,
        `No answer after ${APPROVAL_TTL_HOURS} hours, so this request expired: ${a.summary}\n\nI told ${requesterName} the usual arrangement stands.`,
        'approval_notice', info, { respectQuietHours: true },
      );
    } catch (err) {
      log.error({ client_id: a.clientId, err, approval_id: a.id }, 'expiry notice failed');
    }
  }
  return expired.length;
}


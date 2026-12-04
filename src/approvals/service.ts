import type { FastifyBaseLogger } from 'fastify';
import type { CreateMessage, InboundJob } from '../agent/handle-inbound.js';
import { approvalRoles, parseAgentConfig, type AgentConfig } from '../agent/config.js';
import { deliver, type DeliveryDeps } from '../delivery.js';
import type { ApprovalPayload, ApprovalRecord, ChannelRecord, PersonRecord } from '../store/types.js';
import { parseApprovalReply, pickCode } from './codes.js';
import { reviseApproval } from './revise.js';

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

async function nameOf(deps: ApprovalDeps, clientId: string, address: string): Promise<string> {
  return (await deps.store.findSender(clientId, address))?.name ?? address;
}

function requestText(a: ApprovalRecord, requesterName: string, revisedFrom?: string): string {
  return [
    `${a.code}${revisedFrom ? ` (revised ${revisedFrom})` : ''}: ${a.summary}`,
    `If YES, ${requesterName} gets: "${a.payload.on_approve.body}"`,
    `Reply YES ${a.code} / NO ${a.code} / EDIT ${a.code} <changes>`,
  ].join('\n');
}

/** Texts staff (approvers) from the agent's number and records it in their conversation with the agent. */
async function textStaff(
  deps: ApprovalDeps, channel: ChannelRecord, people: PersonRecord[], body: string, reason: string, timezone: string,
  opts: { respectQuietHours?: boolean } = {},
) {
  for (const p of people) {
    if (!p.phone) continue;
    const conversationId = await deps.store.ensureConversation(channel, p.phone);
    await deliver(deps, { channel, conversationId, to: p.phone, body, reason, timezone, quietHoursGraceMinutes: opts.respectQuietHours ? 0 : undefined });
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
    clientId: channel.clientId, agentId: channel.agentId, action: 'request_approval',
    detail: { approval_id: approval.id, code: approval.code, action_type: req.actionType, summary: req.summary, requester: req.requester },
  });
  const requesterName = await nameOf(deps, channel.clientId, req.requester);
  await textStaff(deps, channel, approvers, requestText(approval, requesterName), 'approval_request', info.timezone);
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
    deliver(deps, { channel, conversationId: job.conversationId, to: job.from, body, reason: 'approval_reply', timezone: info.timezone, inReplyTo: job.messageSid });

  const pending = await deps.store.pendingApprovals(channel.clientId);
  const list = () => pending.map((a) => `${a.code}: ${a.summary}`).join('\n');
  let target: ApprovalRecord | undefined;
  if (parsed.code) {
    target = pending.find((a) => a.code === parsed.code);
    if (!target) {
      const known = await deps.store.findApprovalByCode(channel.clientId, parsed.code);
      const status = !known ? `I don't have an approval ${parsed.code}.`
        : known.status === 'pending' || known.status === 'expired' ? `${parsed.code} has expired, so nothing was sent.`
        : known.status === 'edited' ? `${parsed.code} was replaced by a revised version.`
        : `${parsed.code} was already ${known.status}${known.decidedByName ? ` by ${known.decidedByName}` : ''}.`;
      await answer(pending.length ? `${status}\nStill waiting on you:\n${list()}` : status);
      return true;
    }
  } else if (pending.length === 1) {
    target = pending[0];
  } else if (pending.length === 0) {
    return false; // a bare "yes" with nothing pending is just conversation
  } else {
    await answer(`Which one? Reply with the code, e.g. YES ${pending[0].code}.\n${list()}`);
    return true;
  }

  const requesterConv = await deps.store.loadConversation(channel.clientId, target.conversationId);
  if (!requesterConv) throw new Error(`conversation ${target.conversationId} for approval ${target.id} not found`);
  const requesterName = await nameOf(deps, channel.clientId, target.requester);
  const others = approvers.filter((p) => p.personId !== approver.personId && p.phone);

  if (parsed.decision === 'edit') {
    const revision = await reviseApproval(
      deps.createMessage, deps.model,
      { business: info.clientName, persona: info.persona, requesterName },
      target, parsed.instruction,
    ).catch((err) => { log.error({ client_id: channel.clientId, err }, 'approval revision failed'); return null; });
    if (!revision) {
      await answer(`Sorry, I couldn't revise ${target.code}. It's still waiting: reply YES ${target.code}, NO ${target.code}, or EDIT ${target.code} with different wording.`);
      return true;
    }
    const old = await deps.store.decideApproval(target.id, 'edited', approver.personId, parsed.instruction);
    if (!old) {
      await answer(`${target.code} was decided or expired just now, so I didn't change it.`);
      return true;
    }
    const revised = await createWithCode(deps, {
      clientId: channel.clientId, agentId: channel.agentId, conversationId: target.conversationId,
      requester: target.requester, actionType: target.actionType, summary: revision.summary, payload: revision.payload,
    });
    await deps.store.setReplacedBy(target.id, revised.id);
    await deps.store.audit({
      clientId: channel.clientId, agentId: channel.agentId, action: 'approval_edited',
      detail: { approval_id: target.id, code: target.code, replaced_by: revised.id, new_code: revised.code, by: approver.personId, instruction: parsed.instruction },
    });
    await textStaff(deps, channel, [approver, ...others], requestText(revised, requesterName, target.code), 'approval_request', info.timezone);
    return true;
  }

  const status = parsed.decision === 'approve' ? 'approved' : 'rejected';
  const decided = await deps.store.decideApproval(target.id, status, approver.personId, parsed.note);
  if (!decided) {
    const now = await deps.store.findApprovalByCode(channel.clientId, target.code);
    await answer(`${target.code} was already ${now?.status ?? 'closed'}${now?.decidedByName ? ` by ${now.decidedByName}` : ''}. Nothing more was sent.`);
    return true;
  }
  await deps.store.audit({
    clientId: channel.clientId, agentId: channel.agentId, action: 'approval_decided',
    detail: { approval_id: target.id, code: target.code, status, by: approver.personId, note: parsed.note },
  });

  const body = status === 'approved' ? target.payload.on_approve.body : target.payload.on_reject.body;
  const result = await deliver(deps, {
    channel: requesterConv.channel, conversationId: target.conversationId, to: target.requester, body,
    reason: `approval_${status}`, timezone: info.timezone, quietHoursGraceMinutes: QUIET_GRACE_MIN,
  });
  const verb = status === 'approved' ? 'Approved' : 'Declined';
  await answer(result.sent
    ? `${verb} ${target.code}. I told ${requesterName}: "${body}"`
    : `${verb} ${target.code}. It's quiet hours, so ${requesterName} will get the message ${result.local}.`);
  if (others.length) {
    await textStaff(deps, channel, others, `${target.code} ${status} by ${approver.name}.`, 'approval_notice', info.timezone);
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
      await deps.store.audit({ clientId: a.clientId, agentId: a.agentId, action: 'approval_expired', detail: { approval_id: a.id, code: a.code } });
      if (!conv) continue;
      const requesterName = await nameOf(deps, a.clientId, a.requester);
      const first = requesterName.startsWith('+') ? '' : ` ${requesterName.split(' ')[0]}`;
      await deliver(deps, {
        channel: conv.channel, conversationId: a.conversationId, to: a.requester,
        body: `Sorry${first}, I wasn't able to get a confirmation on your request in time, so the usual arrangement stands. Text me if you'd like me to try again.`,
        reason: 'approval_expired', timezone: info.timezone, quietHoursGraceMinutes: QUIET_GRACE_MIN,
      });
      const approvers = await deps.store.listPeople(a.clientId, approvalRoles(info.config));
      await textStaff(
        deps, conv.channel, approvers,
        `${a.code} expired after ${APPROVAL_TTL_HOURS}h with no answer (${a.summary}). I told ${requesterName} the usual arrangement stands.`,
        'approval_notice', info.timezone, { respectQuietHours: true },
      );
    } catch (err) {
      log.error({ client_id: a.clientId, err, approval_id: a.id }, 'expiry notice failed');
    }
  }
  return expired.length;
}


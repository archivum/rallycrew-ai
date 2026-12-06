import type Anthropic from '@anthropic-ai/sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { SendMessage } from '../channels/index.js';
import type { ChannelRecord, Store } from '../store/types.js';
import { approvalRoles, escalationRoles, parseAgentConfig } from './config.js';
import { completeOnboarding, describeUpdate, remember, type LearnContext } from '../learning/updates.js';
import { displayName, requestApproval } from '../approvals/service.js';
import { roleLabel } from '../channels/index.js';
import { buildSystem } from './prompt.js';
import { contactStaff, deliver } from '../delivery.js';
import { allowedTools } from './templates.js';
import { AGENT_TOOLS, parseToolCall, type ToolCall } from './tools.js';
import type { UsageContext } from '../costs/record.js';

export type CreateMessage = (
  params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming,
  /** Who the call is for, so its cost is recorded against that client and agent. */
  usage?: UsageContext,
) => Promise<Anthropic.Beta.BetaMessage>;

export interface AgentDeps {
  store: Store;
  sendMessage: SendMessage;
  createMessage: CreateMessage;
  model: string;
  now?: () => Date;
}

export interface InboundJob {
  channel: ChannelRecord;
  conversationId: string;
  from: string;
  body: string;
  messageSid: string;
  /**
   * When true (default), the agent drops its draft if a newer text arrives before it sends,
   * so the next run answers everything at once. The scheduler turns this off after a couple
   * of restarts so someone who keeps texting still gets an answer.
   */
  canSupersede?: boolean;
}

export type RunResult = 'done' | 'superseded';

const MAX_TURNS = 4;
const HISTORY_LIMIT = 20;
const NUDGE =
  '[Platform notice, not from the sender] Nothing was sent: plain text never reaches the sender. Respond now by calling reply (to answer or ask a question), escalate_to_owner, or no_reply if the message truly needs no answer.';
const GENERIC_HOLDING = 'Thanks for your message. Let me look into this and get back to you shortly.';

// Models that accept server-side refusal fallbacks (`fallbacks: "default"`).
const FALLBACK_CAPABLE = /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/;

export async function handleInbound(deps: AgentDeps, job: InboundJob, log: FastifyBaseLogger): Promise<RunResult> {
  const { store } = deps;
  const { channel } = job;
  const tag = `${channel.clientSlug}.${channel.agentSlug}`;

  const agentRow = await store.loadAgent(channel.clientId, channel.agentId);
  if (!agentRow) throw new Error(`agent ${channel.agentId} not found for client ${channel.clientId}`);
  const config = parseAgentConfig(agentRow.config);
  const sender = (await store.findSender(channel.clientId, job.from)) ?? { name: null, roles: [] };
  const personaName = config.persona_name ?? 'the assistant';
  const label = (to: string) => `${config.persona_name ?? tag} → ${to}`;
  const session = await store.activeSession(channel.clientId, channel.agentId, job.from);

  // An agent being set up (or paused) only talks to the person onboarding it and the business's owners.
  const status = agentRow.status ?? 'active';
  if (status !== 'active' && !session && !sender.roles.some((r) => r === 'owner' || r === 'approver')) {
    log.info({ client_id: channel.clientId, agent: tag, status }, 'inbound held: agent not live');
    await store.audit({ clientId: channel.clientId, agentId: channel.agentId, conversationId: job.conversationId, action: 'inbound_held', detail: { status, from: job.from, in_reply_to: job.messageSid } });
    return 'done';
  }
  const maxTurns = session ? MAX_TURNS + 2 : MAX_TURNS;

  let responded = false;
  let superseded = false;
  let quotedBody = job.body;
  let historyAsOf: Date | undefined;

  /** Send to the sender in this conversation (on its own channel), store it and audit it. */
  const sendToSender = async (text: string, tool: string) => {
    await deliver(deps, {
      channel, conversationId: job.conversationId, to: job.from, body: text, reason: tool,
      timezone: agentRow.timezone, inReplyTo: job.messageSid, at: historyAsOf,
      debugLabel: label(roleLabel(sender.roles)), auditDetail: { tool },
    });
  };

  /**
   * Alert every owner (except the sender). Staff hear from the agent's SMS number when they
   * have a phone, otherwise by email, whichever channel the customer used.
   */
  const notifyOwners = async (summary: string, urgent: boolean, reason: string) => {
    const owners = (await store.listPeople(channel.clientId, escalationRoles(config)))
      .filter((o) => (o.phone || o.email) && o.phone !== job.from && o.email?.toLowerCase() !== job.from.toLowerCase());
    const who = sender.name ? `${displayName(sender.name, job.from)} (${job.from})` : job.from;
    const quoted = quotedBody.length > 300 ? quotedBody.slice(0, 297) + '...' : quotedBody;
    const cleanSummary = summary.replace(/^\s*urgent[:!\s-]*/i, '');
    const via = channel.type === 'sms' ? '' : ` by ${channel.type}`;
    const text = `${urgent ? 'URGENT ' : ''}[${tag}] ${personaName} escalated a message${via} from ${who}: ${cleanSummary}\nThey wrote: "${quoted}"`;
    const agentRef = { clientId: channel.clientId, agentId: channel.agentId, timezone: agentRow.timezone };
    let delivered = 0;
    for (const owner of owners) {
      const ok = await contactStaff(deps, agentRef, owner, text, {
        reason: 'escalate_to_owner', debugLabel: label('owner'), subject: `${urgent ? 'URGENT: ' : ''}${personaName} needs you: ${cleanSummary.slice(0, 60)}`,
      });
      if (!ok) continue;
      delivered++;
      await store.audit({
        clientId: channel.clientId, agentId: channel.agentId, conversationId: job.conversationId, action: 'escalate_to_owner',
        detail: { reason, urgent, summary, owner_person_id: owner.personId, from: job.from, channel: channel.type, in_reply_to: job.messageSid },
      });
    }
    if (delivered === 0) {
      log.error({ client_id: channel.clientId }, 'escalation has no owner the agent can reach');
      await store.audit({ clientId: channel.clientId, agentId: channel.agentId, conversationId: job.conversationId, action: 'escalation_undelivered', detail: { reason: 'no reachable owner', summary } });
    }
  };

  /** Used whenever the model can't produce a response: the owner hears about it, the sender gets a holding text. */
  const fallbackEscalation = async (reason: string) => {
    log.warn({ client_id: channel.clientId, agent: tag, reason }, 'falling back to escalation');
    await notifyOwners(`(automatic: ${reason}) Please follow up.`, false, reason);
    await sendToSender(GENERIC_HOLDING, 'fallback');
  };

  /** A newer text arrived after the history was read: this draft would talk past it. */
  const newerTextArrived = async () => {
    if (job.canSupersede === false || !historyAsOf) return false;
    const last = await store.lastInboundAt(channel.clientId, job.conversationId);
    return !!last && last > historyAsOf;
  };

  const learnCtx = (): LearnContext => ({
    channel, conversationId: job.conversationId, from: job.from, senderName: sender.name, senderRoles: sender.roles,
    approvalRoles: approvalRoles(config), session, persona: personaName,
  });

  const execute = async (call: ToolCall): Promise<string> => {
    // Behind-the-scenes tools don't answer the sender, so they run even after a reply.
    if (call.name === 'remember') return remember(deps, learnCtx(), call.input);
    if (call.name === 'complete_onboarding') return completeOnboarding(deps, learnCtx());
    if (responded) return 'Not sent: this message already got a response. End your turn.';
    const urgent = call.name === 'escalate_to_owner' && call.input.urgent;
    if (!urgent && (await newerTextArrived())) {
      superseded = true;
      return 'Not sent: the sender texted again. End your turn.';
    }
    if (call.name === 'no_reply') {
      await store.audit({ clientId: channel.clientId, agentId: channel.agentId, conversationId: job.conversationId, action: 'no_reply', detail: { reason: call.input.reason, in_reply_to: job.messageSid } });
      responded = true;
      return 'Nothing sent. End your turn now.';
    }
    if (call.name === 'reply') {
      await sendToSender(call.input.text, 'reply');
    } else if (call.name === 'request_approval') {
      const open = await store.pendingApprovalsForConversation(channel.clientId, job.conversationId);
      if (open.some((a) => a.actionType === call.input.action_type)) {
        return 'Not sent: an approval for this is already pending. Tell the sender it is still with the owner, using reply.';
      }
      const approval = await requestApproval(deps, {
        channel, conversationId: job.conversationId, requester: job.from, actionType: call.input.action_type,
        summary: call.input.summary,
        payload: { on_approve: { body: call.input.message_if_approved }, on_reject: { body: call.input.message_if_rejected } },
      });
      if (!approval) {
        // No approver on file: a person still has to decide, so it becomes an escalation.
        await notifyOwners(`(needs a decision, no approver set up) ${call.input.summary}`, false, 'no_approver');
      }
      await sendToSender(call.input.message_to_sender_now, 'request_approval');
    } else {
      await notifyOwners(call.input.summary, call.input.urgent, 'agent');
      await sendToSender(call.input.message_to_sender, 'escalate_to_owner');
    }
    responded = true;
    return 'Sent. End your turn now.';
  };

  try {
    const { messages: history, asOf } = await store.recentMessages(channel.clientId, job.conversationId, session ? HISTORY_LIMIT * 2 : HISTORY_LIMIT);
    historyAsOf = asOf;
    const messages: Anthropic.Beta.BetaMessageParam[] = toMessageParams(history, channel.type);
    const unanswered: string[] = [];
    for (let i = history.length - 1; i >= 0 && history[i].direction === 'in'; i--) unanswered.unshift(history[i].body);
    if (unanswered.length) quotedBody = unanswered.join(' / ');
    if (messages.length === 0) messages.push({ role: 'user', content: job.body });
    // PDFs and photos on the messages being answered now are read directly; older ones stay as names.
    const files = readableAttachments(await store.unansweredAttachments(channel.clientId, job.conversationId));
    if (files.length) {
      const last = messages[messages.length - 1];
      const text = typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : (last.content ?? []);
      last.content = [...files, ...text];
      log.info({ client_id: channel.clientId, attachments: files.length }, 'attachments sent to the model');
    }

    const permitted = [...allowedTools(agentRow.template, config.tools)];
    // Every agent may stay quiet when a message needs no answer (a bare "thanks" or "hi" after its intro).
    permitted.push('no_reply');
    if (session) permitted.push('remember', 'complete_onboarding');
    const tools = AGENT_TOOLS.filter((t) => permitted.includes(t.name));
    const pending = (await store.pendingApprovalsForConversation(channel.clientId, job.conversationId))
      .filter((a) => a.actionType !== 'agent_update');
    const onboarding = session
      ? {
          questions: session.questions,
          covered: session.covered,
          channel: channel.type,
          startedBy: session.channelType,
          saved: (await store.listUpdates(channel.clientId, { sessionId: session.id, status: 'staged' })).map(describeUpdate),
        }
      : undefined;
    const system = buildSystem(
      { clientName: agentRow.clientName, timezone: agentRow.timezone, template: agentRow.template, config, knowledge: agentRow.knowledge },
      { address: job.from, name: sender.name, roles: sender.roles, notes: sender.notes, channel: channel.type },
      (deps.now ?? (() => new Date()))(),
      pending,
      onboarding,
    );

    let nudged = false;
    for (let turn = 0; turn < maxTurns && !responded && !superseded; turn++) {
      const params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming = {
        model: deps.model,
        max_tokens: 4096,
        system,
        tools,
        tool_choice: { type: 'auto' },
        output_config: { effort: 'medium' },
        messages,
        metadata: { user_id: tag },
      };
      if (FALLBACK_CAPABLE.test(deps.model)) {
        params.betas = ['server-side-fallback-2026-07-01'];
        params.fallbacks = 'default';
      }
      const response = await deps.createMessage(params, {
        clientId: channel.clientId, agentId: channel.agentId, conversationId: job.conversationId, purpose: session ? 'onboarding' : 'reply',
      });
      log.info({ client_id: channel.clientId, agent: tag, stop_reason: response.stop_reason, usage: response.usage }, 'model turn');

      if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
        // A refusal or truncation can cut a tool call off mid-input: never run that turn's tools.
        await fallbackEscalation(`model stopped with ${response.stop_reason}`);
        return 'done';
      }

      const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      if (toolUses.length === 0) {
        // Plain text never reaches the sender. Remind the model once; the loop cap bounds retries.
        if (nudged) break;
        nudged = true;
        messages.push({ role: 'assistant', content: response.content });
        messages.push({ role: 'user', content: NUDGE });
        continue;
      }

      messages.push({ role: 'assistant', content: response.content });
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const block of toolUses) {
        const call = parseToolCall(block);
        if (!call || !permitted.includes(call.name)) {
          results.push({ type: 'tool_result', tool_use_id: block.id, is_error: true, content: `Invalid or unavailable tool call: ${block.name}` });
          continue;
        }
        results.push({ type: 'tool_result', tool_use_id: block.id, content: await execute(call) });
      }
      messages.push({ role: 'user', content: results });
    }

    if (superseded) {
      log.info({ client_id: channel.clientId, agent: tag }, 'draft dropped: sender texted again');
      await store.audit({ clientId: channel.clientId, agentId: channel.agentId, conversationId: job.conversationId, action: 'draft_superseded', detail: { in_reply_to: job.messageSid } });
      return 'superseded';
    }
    if (!responded) await fallbackEscalation('agent produced no response');
  } catch (err) {
    log.error({ client_id: channel.clientId, agent: tag, err }, 'agent run failed');
    if (!responded) {
      try {
        await fallbackEscalation('agent error');
      } catch (inner) {
        log.error({ client_id: channel.clientId, agent: tag, err: inner }, 'fallback escalation failed');
      }
    }
  }
  return 'done';
}

/** Stored messages become alternating turns: inbound = user, outbound = assistant. Must start with a user turn. */
const CHANNEL_TAG: Record<string, string> = { sms: '[by text]', whatsapp: '[on WhatsApp]', email: '[by email]' };

/**
 * History as alternating turns. Messages from the person's other channels are tagged
 * (e.g. "[by email]") so the agent knows where they were said.
 */
const READABLE_IMAGES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
/** Most the model reads per turn: a few bills or photos, not a whole archive. */
const MAX_FILES = 5, MAX_FILE_BYTES = 10 * 1024 * 1024, MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export function readableAttachments(files: { filename: string; contentType: string; content: Buffer }[]): Anthropic.Beta.BetaContentBlockParam[] {
  const out: Anthropic.Beta.BetaContentBlockParam[] = [];
  let total = 0;
  for (const f of files) {
    const type = f.contentType.split(';')[0].trim().toLowerCase();
    const pdf = type === 'application/pdf' || (type === 'application/octet-stream' && /\.pdf$/i.test(f.filename));
    const image = READABLE_IMAGES.includes(type);
    if ((!pdf && !image) || f.content.length > MAX_FILE_BYTES || total + f.content.length > MAX_TOTAL_BYTES || out.length >= MAX_FILES) continue;
    total += f.content.length;
    const data = f.content.toString('base64');
    out.push(pdf
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data }, title: f.filename }
      : { type: 'image', source: { type: 'base64', media_type: type as 'image/jpeg', data } });
  }
  return out;
}

export function toMessageParams(
  history: { direction: 'in' | 'out'; body: string; channel?: string }[], current?: string,
): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of history) {
    const role = m.direction === 'in' ? 'user' : 'assistant';
    if (out.length === 0 && role === 'assistant') continue;
    const body = m.channel && current && m.channel !== current ? `${CHANNEL_TAG[m.channel] ?? `[${m.channel}]`} ${m.body}` : m.body;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content = `${last.content as string}\n\n${body}`;
    else out.push({ role, content: body });
  }
  // The latest turn must be the sender's.
  while (out.length && out[out.length - 1].role === 'assistant') out.pop();
  return out;
}

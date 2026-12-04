import type Anthropic from '@anthropic-ai/sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { SendMessage } from '../channels/index.js';
import type { ChannelRecord, Store } from '../store/types.js';
import { escalationRoles, parseAgentConfig } from './config.js';
import { displayName, requestApproval } from '../approvals/service.js';
import { roleLabel } from '../channels/index.js';
import { buildSystem } from './prompt.js';
import { allowedTools } from './templates.js';
import { AGENT_TOOLS, parseToolCall, type ToolCall } from './tools.js';

export type CreateMessage = (
  params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming,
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
  '[Platform notice, not from the sender] Nothing was sent: plain text never reaches the sender. Respond now by calling reply (to answer or ask a question) or escalate_to_owner.';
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

  let responded = false;
  let superseded = false;
  let quotedBody = job.body;
  let historyAsOf: Date | undefined;

  /** Send to the sender in this conversation, store it and audit it. */
  const sendToSender = async (text: string, tool: string) => {
    const sent = await deps.sendMessage({ channel: channel.type, from: channel.address, to: job.from, body: text, providerRef: channel.providerRef, debugLabel: label(roleLabel(sender.roles)) });
    await store.recordOutbound({ clientId: channel.clientId, conversationId: job.conversationId, body: text, providerMessageId: sent.providerMessageId, at: historyAsOf });
    await store.audit({
      clientId: channel.clientId, agentId: channel.agentId, action: 'send_message',
      detail: { tool, channel: channel.type, to: job.from, provider_message_id: sent.providerMessageId, in_reply_to: job.messageSid },
    });
  };

  /** Text every owner (except the sender) and record it in their own conversation with the agent. */
  const notifyOwners = async (summary: string, urgent: boolean, reason: string) => {
    const owners = (await store.listPeople(channel.clientId, escalationRoles(config))).filter((o) => o.phone && o.phone !== job.from);
    const who = sender.name ? `${displayName(sender.name, job.from)} (${job.from})` : job.from;
    const quoted = quotedBody.length > 300 ? quotedBody.slice(0, 297) + '...' : quotedBody;
    const cleanSummary = summary.replace(/^\s*urgent[:!\s-]*/i, '');
    const text = `${urgent ? 'URGENT ' : ''}[${tag}] ${personaName} escalated a message from ${who}: ${cleanSummary}\nThey wrote: "${quoted}"`;
    if (owners.length === 0) {
      log.error({ client_id: channel.clientId }, 'escalation has no owner with a phone to notify');
      await store.audit({ clientId: channel.clientId, agentId: channel.agentId, action: 'escalation_undelivered', detail: { reason: 'no owner phone', summary } });
      return;
    }
    for (const owner of owners) {
      const sent = await deps.sendMessage({ channel: 'sms', from: channel.address, to: owner.phone!, body: text, providerRef: channel.providerRef, debugLabel: label('owner') });
      const convId = await store.ensureConversation(channel, owner.phone!);
      await store.recordOutbound({ clientId: channel.clientId, conversationId: convId, body: text, providerMessageId: sent.providerMessageId });
      await store.audit({
        clientId: channel.clientId, agentId: channel.agentId, action: 'escalate_to_owner',
        detail: { reason, urgent, summary, owner_person_id: owner.personId, from: job.from, provider_message_id: sent.providerMessageId, in_reply_to: job.messageSid },
      });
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

  const execute = async (call: ToolCall): Promise<string> => {
    if (responded) return 'Not sent: this message already got a response. End your turn.';
    const urgent = call.name === 'escalate_to_owner' && call.input.urgent;
    if (!urgent && (await newerTextArrived())) {
      superseded = true;
      return 'Not sent: the sender texted again. End your turn.';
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
    const { messages: history, asOf } = await store.recentMessages(channel.clientId, job.conversationId, HISTORY_LIMIT);
    historyAsOf = asOf;
    const messages: Anthropic.Beta.BetaMessageParam[] = toMessageParams(history);
    const unanswered: string[] = [];
    for (let i = history.length - 1; i >= 0 && history[i].direction === 'in'; i--) unanswered.unshift(history[i].body);
    if (unanswered.length) quotedBody = unanswered.join(' / ');
    if (messages.length === 0) messages.push({ role: 'user', content: job.body });

    const permitted = allowedTools(agentRow.template, config.tools);
    const tools = AGENT_TOOLS.filter((t) => permitted.includes(t.name));
    const pending = await store.pendingApprovalsForConversation(channel.clientId, job.conversationId);
    const system = buildSystem(
      { clientName: agentRow.clientName, timezone: agentRow.timezone, template: agentRow.template, config, knowledge: agentRow.knowledge },
      { address: job.from, name: sender.name, roles: sender.roles },
      (deps.now ?? (() => new Date()))(),
      pending,
    );

    let nudged = false;
    for (let turn = 0; turn < MAX_TURNS && !responded && !superseded; turn++) {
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
      const response = await deps.createMessage(params);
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
      await store.audit({ clientId: channel.clientId, agentId: channel.agentId, action: 'draft_superseded', detail: { in_reply_to: job.messageSid } });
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
export function toMessageParams(history: { direction: 'in' | 'out'; body: string }[]): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of history) {
    const role = m.direction === 'in' ? 'user' : 'assistant';
    if (out.length === 0 && role === 'assistant') continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content = `${last.content as string}\n\n${m.body}`;
    else out.push({ role, content: m.body });
  }
  // The latest turn must be the sender's.
  while (out.length && out[out.length - 1].role === 'assistant') out.pop();
  return out;
}

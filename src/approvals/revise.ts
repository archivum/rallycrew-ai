import type Anthropic from '@anthropic-ai/sdk';
import type { CreateMessage } from '../agent/handle-inbound.js';
import type { ApprovalPayload } from '../store/types.js';
import type { UsageContext } from '../costs/record.js';

export interface Revision {
  summary: string;
  payload: ApprovalPayload;
}

const REVISE_TOOL: Anthropic.Beta.BetaTool = {
  name: 'revised_approval',
  description: 'Submit the revised approval request.',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Updated one-line summary for the approver.' },
      message_if_approved: { type: 'string', description: 'Exact text the requester gets if the approver says YES. Plain text, complete, no placeholders.' },
      message_if_rejected: { type: 'string', description: 'Exact text the requester gets if the approver says NO.' },
    },
    required: ['summary', 'message_if_approved', 'message_if_rejected'],
    additionalProperties: false,
  },
  strict: true,
};

/** Applies an approver's EDIT instruction to a pending approval's messages. Null if the model didn't produce one. */
export async function reviseApproval(
  createMessage: CreateMessage,
  model: string,
  ctx: { business: string; persona: string; requesterName: string },
  current: { summary: string; payload: ApprovalPayload },
  instruction: string,
  usage?: UsageContext,
): Promise<Revision | null> {
  const response = await createMessage({
    model,
    max_tokens: 2048,
    output_config: { effort: 'low' },
    tool_choice: { type: 'auto' },
    tools: [REVISE_TOOL],
    system:
      `You revise approval requests for ${ctx.persona}, the texting assistant for ${ctx.business}. ` +
      `The approver (a trusted person at ${ctx.business}) has asked for changes. Apply exactly what they asked, keep everything else, ` +
      `and keep the messages short, plain text, in the assistant's own first-person voice, never mentioning an owner or approver. ` +
      `The message if approved must reflect the approver's change ` +
      `(for example a different time). Then call revised_approval.`,
    messages: [{
      role: 'user',
      content:
        `Requester: ${ctx.requesterName}\nCurrent summary: ${current.summary}\n` +
        `Current message if approved: ${current.payload.on_approve.body}\n` +
        `Current message if rejected: ${current.payload.on_reject.body}\n\n` +
        `Approver's change: ${instruction}`,
    }],
  }, usage);
  if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') return null;
  const block = response.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use' && b.name === 'revised_approval');
  const input = block?.input as Record<string, unknown> | undefined;
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const summary = s(input?.summary), yes = s(input?.message_if_approved), no = s(input?.message_if_rejected);
  if (!summary || !yes || !no) return null;
  return { summary, payload: { on_approve: { body: yes }, on_reject: { body: no } } };
}

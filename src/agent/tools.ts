import type Anthropic from '@anthropic-ai/sdk';

export const AGENT_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'reply',
    description:
      'Send a message back to the person you are talking with, on the same channel (text or email). Use this to answer questions you can answer from the knowledge, or to ask a clarifying question. Plain text, no markdown.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The message to send, plain text. For a text, ideally under 300 characters; for an email, the full body including greeting and sign-off.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'escalate_to_owner',
    description:
      'Hand the conversation to a person. Texts the owner a summary and sends the sender a short holding message. Use for anything involving money, damage, legal matters, complaints, emergencies, maintenance requests once you have the details, or anything you cannot answer from the knowledge. Do not also call reply for the same message.',
    input_schema: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: 'For the owner: who is asking, about what, and anything they need to act (property, unit, urgency). One to three sentences.',
        },
        message_to_sender: {
          type: 'string',
          description: 'For the sender, in your own voice: you\'ll look into it and get back to them, or that someone from the team will be in touch if a visit or call is needed. Don\'t mention the owner. Must not answer the escalated question or promise outcomes or times.',
        },
        urgent: { type: 'boolean', description: 'True for emergencies or anything time-critical.' },
      },
      required: ['summary', 'message_to_sender', 'urgent'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'request_approval',
    description:
      'Get a decision from the business on something you may not decide yourself, such as an exception to the normal arrangements (late checkout, early check-in, extra guests, pets). Behind the scenes it texts the approver a summary and the exact message the sender will get on YES or NO, and sends the sender your "let me check" message now. When the approver answers, the matching message goes to the sender automatically. Never use this for money, damage, legal matters or complaints: escalate those.',
    input_schema: {
      type: 'object',
      properties: {
        action_type: { type: 'string', description: 'Short snake_case label, e.g. late_checkout, early_checkin, extra_guest, pet.' },
        summary: { type: 'string', description: 'For the approver, one line: who is asking, for what, and the key details (dates, times, property).' },
        message_if_approved: { type: 'string', description: 'Exact text the sender gets on YES, in your own voice, stating the outcome ("Good news, 1pm checkout on Sunday works."). Complete, plain text, no placeholders, confirms the specifics. Never mention an owner or that someone approved it.' },
        message_if_rejected: { type: 'string', description: 'Exact text the sender gets on NO, in your own voice. Polite, restates the normal arrangement. Never mention an owner.' },
        message_to_sender_now: { type: 'string', description: 'Sent immediately, in your own voice, e.g. "Let me check on that and get back to you shortly." No promises about the outcome, no mention of an owner.' },
      },
      required: ['action_type', 'summary', 'message_if_approved', 'message_if_rejected', 'message_to_sender_now'],
      additionalProperties: false,
    },
    strict: true,
  },
];

export type ToolCall =
  | { name: 'reply'; input: { text: string } }
  | { name: 'escalate_to_owner'; input: { summary: string; message_to_sender: string; urgent: boolean } }
  | {
      name: 'request_approval';
      input: { action_type: string; summary: string; message_if_approved: string; message_if_rejected: string; message_to_sender_now: string };
    };

/** Validates a tool_use block's input. Returns null when it is unusable. */
export function parseToolCall(block: Anthropic.Beta.BetaToolUseBlock): ToolCall | null {
  const input = block.input as Record<string, unknown> | null;
  if (!input || typeof input !== 'object') return null;
  const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (block.name === 'reply') {
    const text = s(input.text);
    return text ? { name: 'reply', input: { text } } : null;
  }
  if (block.name === 'escalate_to_owner') {
    const summary = s(input.summary);
    const message = s(input.message_to_sender);
    if (!summary || !message) return null;
    return { name: 'escalate_to_owner', input: { summary, message_to_sender: message, urgent: input.urgent === true } };
  }
  if (block.name === 'request_approval') {
    const action = s(input.action_type), summary = s(input.summary), yes = s(input.message_if_approved);
    const no = s(input.message_if_rejected), now = s(input.message_to_sender_now);
    if (!action || !summary || !yes || !no || !now) return null;
    return {
      name: 'request_approval',
      input: { action_type: action.toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 40), summary, message_if_approved: yes, message_if_rejected: no, message_to_sender_now: now },
    };
  }
  return null;
}

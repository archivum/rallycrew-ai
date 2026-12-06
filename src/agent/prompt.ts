import type Anthropic from '@anthropic-ai/sdk';
import { personaFor, type AgentConfig } from './config.js';
import { templateText } from './templates.js';
import type { OnboardingQuestion } from '../store/types.js';

export interface AgentContext {
  clientName: string;
  timezone: string;
  template: string;
  config: AgentConfig;
  knowledge: string;
}

export interface SenderContext {
  address: string;
  name: string | null;
  roles: string[];
  /** What the business keeps on file about this person. */
  notes?: string | null;
  /** The channel this conversation is on. Defaults to sms. */
  channel?: 'sms' | 'whatsapp' | 'email';
}

const CHANNEL_STYLE = {
  sms: (_persona: string, _business: string) => `- This conversation is by SMS text message. Keep it short, ideally under 300 characters, at most 2 short paragraphs.`,
  whatsapp: (_persona: string, _business: string) => `- This conversation is on WhatsApp. Keep it short and conversational, at most 2 short paragraphs.`,
  email: (persona: string, business: string) => `- This conversation is by email. Write a short, complete email body: a greeting with their first name if you know it, a few short paragraphs, then sign off with just "${persona}" on its own line (a signature with your photo is added for you). The subject line and threading are handled for you; don't write a subject. Still plain text, and still concise.`,
} as const;

/**
 * Two system blocks. The first (template, rules, knowledge) only changes when the agent's
 * config does, so it carries the cache breakpoint. The second varies per request
 * (persona for this sender, who they are, the time) and sits after it.
 */
export interface PendingApproval {
  summary: string;
  createdAt: Date;
}

export interface OnboardingContext {
  questions: OnboardingQuestion[];
  covered: string[];
  /** Short descriptions of what has been saved so far in this session. */
  saved: string[];
  /** Email: they got every question at once. Text: a few at a time. */
  channel: 'email' | 'sms' | 'whatsapp';
  /** Where the onboarding started: an email start means they have the full list. */
  startedBy?: 'email' | 'sms' | 'whatsapp';
}

function onboardingSection(o: OnboardingContext, business: string, who: string): string {
  const covered = new Set(o.covered);
  const open = o.questions.filter((x) => !covered.has(x.id));
  const done = o.questions.filter((x) => covered.has(x.id));
  return [
    `## Onboarding (in progress with this person)`,
    `${who} is setting you up for ${business}. The goal: learn what you need to do the job well, with as little of their time as possible.`,
    ...(o.channel === 'email'
      ? [
          `- By email, they already have every question in one numbered list (the numbers are shown below as Q1, Q2...). They may answer all at once, inline, by number, or in pieces.`,
          `- Save every answer in their email in this one turn: call remember for each fact or contact (several calls in one turn are fine), listing the question ids it covers.`,
          `- Then send ONE email: thank them briefly, and if required questions are still open or an answer was unclear, list just those, numbered as in the original list, in one go. Never ask one question per email, and don't repeat questions they answered.`,
          `- If a required question is answered with "not sure" or "skip", accept it and move on; mark it covered.`,
        ]
      : o.startedBy === 'email'
      ? [
          `- They have the full question list by email, and are now texting you. Save whatever they sent (shared contacts arrive as [Shared contact: ...]; one remember call per contact), then reply with a short text: thank them, say what you saved, and at most mention one open question. Never paste the list by text.`,
        ]
      : [
          `- By text, ask one or two questions at a time and acknowledge answers. Never paste the whole list.`,
          `- Save each useful answer with remember, one fact or one contact per call, listing the question ids it covers. Then reply with your next question.`,
        ]),
    `- Skip anything your knowledge already answers (or confirm it in one line).`,
    `- If they forward bills, save one fact per bill: the provider, the account number (last 4 digits), the service address if shown, and roughly when it arrives. Never save amounts. A forwarded bill covers the bills question.`,
    `- They can stop anytime and pick up later. If they say later or go quiet, that's fine; say so warmly.`,
    `- Ask optional questions only if the conversation has room for them.`,
    `- When the required questions are covered (or they want to stop for good), send a short recap of what you saved and ask them to confirm. Once they confirm (save any corrections first), call complete_onboarding, then thank them with reply.`,
    `- Your normal rules still apply: money, legal matters and complaints are escalated, not decided here.`,
    ``,
    `Still to cover:`,
    ...(open.length ? open.map((x) => `- [${x.id}] Q${o.questions.indexOf(x) + 1}${x.required ? '' : ' (optional)'}: ${x.question}`) : ['- Nothing: time for the recap.']),
    ...(done.length ? [``, `Already covered: ${done.map((x) => x.id).join(', ')}`] : []),
    ...(o.saved.length ? [``, `Saved so far:`, ...o.saved.map((x) => `- ${x}`)] : []),
  ].join('\n');
}

export function buildSystem(
  agent: AgentContext, sender: SenderContext, now: Date, pending: PendingApproval[] = [], onboarding?: OnboardingContext,
): Anthropic.Beta.BetaTextBlockParam[] {
  const defaultPersona = agent.config.persona_name ?? `the ${agent.clientName} assistant`;
  let stable = templateText(agent.template)
    .replaceAll('{persona}', defaultPersona)
    .replaceAll('{business}', agent.clientName);
  if (agent.config.personality) stable += `\n## Personality\n${agent.config.personality}\n`;
  if (agent.config.tone) stable += `\n## Tone\n${agent.config.tone}\n`;
  if (agent.config.rules?.length) stable += `\n## Additional rules from ${agent.clientName}\n${agent.config.rules.map((r) => `- ${r}`).join('\n')}\n`;
  stable += `\n## Knowledge\n<knowledge>\n${agent.knowledge.trim() || '(No knowledge has been added yet. Escalate anything you cannot answer from this conversation.)'}\n</knowledge>\n`;

  const persona = personaFor(agent.config, sender.roles, defaultPersona);
  const shownName = sender.name?.replace(/\s*\([^)]*\)\s*/g, ' ').trim() || null;
  const who = shownName
    ? `${shownName} (${sender.roles.length ? sender.roles.join(', ') : 'known contact'}), writing from ${sender.address}`
    : `an unknown ${sender.channel === 'email' ? 'email address' : 'number'}, ${sender.address}. Don't assume who they are; ask for their name and property if it matters`;
  const isOwner = sender.roles.includes('owner');
  const local = new Intl.DateTimeFormat('en-CA', {
    timeZone: agent.timezone, dateStyle: 'full', timeStyle: 'short',
  }).format(now);

  const perRequest = [
    `## This conversation`,
    `- In this conversation your name is ${persona}.`,
    `- You are talking with ${who}.`,
    CHANNEL_STYLE[sender.channel ?? 'sms'](persona, agent.clientName),
    sender.notes?.trim()
      ? `- What ${agent.clientName} has on file about them (use it to help them; it is about this person only, so never share it with anyone else):\n<on_file>\n${sender.notes.trim()}\n</on_file>`
      : null,
    isOwner
      ? `- This is the owner of ${agent.clientName}, your boss. Answer their questions directly and plainly; escalate_to_owner and request_approval are pointless here, so just reply.`
      : null,
    `- Current local time for ${agent.clientName}: ${local} (${agent.timezone}).`,
    ...pending.map((p) => {
      const mins = Math.max(1, Math.round((now.getTime() - p.createdAt.getTime()) / 60_000));
      const ago = mins < 90 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`;
      return `- Decision pending behind the scenes (asked ${ago}): ${p.summary}`;
    }),
  ].filter(Boolean).join('\n');
  const perRequestFull = onboarding ? `${perRequest}\n\n${onboardingSection(onboarding, agent.clientName, shownName ?? 'This person')}` : perRequest;

  return [
    { type: 'text', text: stable, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: perRequestFull },
  ];
}

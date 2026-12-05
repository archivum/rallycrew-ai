// Onboarding questions in three layers:
//   1. core: every client, whatever the agent does
//   2. template: every client using this agent template
//   3. client: written for this business from its discovery call (questions.md)
// Layers 1 and 2 live in code so every client gets the same coverage, and improving
// them improves every future onboarding.
import type { OnboardingQuestion } from '../store/types.js';

const q = (id: string, topic: string, question: string, required = true): OnboardingQuestion => ({ id, topic, question, required });

export const CORE_QUESTIONS: OnboardingQuestion[] = [
  q('core.business_name', 'business', 'How should I refer to the business with customers (name, and anything to avoid)?'),
  q('core.hours', 'business', 'What are your business hours, and when should I say someone will get back to people?'),
  q('core.escalation', 'escalation', 'Who should I alert when something needs a person, and what counts as urgent enough to alert right away?'),
  q('core.approvals', 'approvals', 'What do you want to approve yourself before I tell anyone yes?'),
  q('core.quiet_hours', 'escalation', 'Is it ok if I only message you between 8am and 9pm unless it\'s an emergency?', false),
  q('core.tone', 'voice', 'How should I sound: more formal, or friendly and casual? Anything you never want me to say?', false),
  q('core.never', 'boundaries', 'Is there anything I should never do or promise, even if asked nicely?'),
];

export const TEMPLATE_QUESTIONS: Record<string, OnboardingQuestion[]> = {
  property_manager: [
    q('pm.properties', 'properties', 'Which properties and units do I look after, and which are long-term rentals vs short stays?'),
    q('pm.tenants', 'people', 'Who lives in each long-term unit? Names, and a phone or email for each if you have them.'),
    q('pm.contacts', 'people', 'Who else should I know about: cleaners, handyman, plumber, property manager? Name, what they do, and how to reach them.'),
    q('pm.utilities', 'bills', 'Which utility bills are in your name, roughly when does each arrive, and how is each split between units?'),
    q('pm.house_rules', 'properties', 'Any house rules I should share or enforce: parking, garbage days, noise, pets, smoking?', false),
    q('pm.access', 'properties', 'How do guests and tenants get in (codes, lockbox, keys), and what can I share vs keep private?', false),
  ],
  invoicing: [],
  intake: [],
};

/**
 * Client-specific questions from a markdown list, one per line:
 *   - What's the parking situation at 14 Bold?
 *   - (optional) Do you want monthly summaries?
 * Lines that aren't list items are ignored, so the brief's notes can stay in the file.
 */
export function parseClientQuestions(markdown: string): OnboardingQuestion[] {
  const out: OnboardingQuestion[] = [];
  for (const raw of markdown.split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:[-*]|\d+[.)])\s+(.*\S)\s*$/);
    if (!m) continue;
    let text = m[1];
    const optional = /^\(optional\)\s*/i.test(text);
    text = text.replace(/^\((optional|required)\)\s*/i, '');
    out.push(q(`client.${out.length + 1}`, 'client', text, !optional));
  }
  return out;
}

export function buildQuestionList(template: string, clientQuestions: OnboardingQuestion[] = []): OnboardingQuestion[] {
  return [...CORE_QUESTIONS, ...(TEMPLATE_QUESTIONS[template] ?? []), ...clientQuestions];
}

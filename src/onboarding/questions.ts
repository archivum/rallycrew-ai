// Onboarding questions in three layers:
//   1. core: every client, whatever the agent does
//   2. template: every client using this agent template
//   3. client: written for this business from its discovery call (questions.md)
// Layers 1 and 2 live in code so every client gets the same coverage, and improving
// them improves every future onboarding.
import type { OnboardingQuestion } from '../store/types.js';

const q = (id: string, topic: string, question: string, required = true, hint?: string): OnboardingQuestion => ({ id, topic, question, required, ...(hint ? { hint } : {}) });
const BY_TEXT = 'easiest by text: share their contacts straight from your phone';

/**
 * Core questions: none. The platform already knows the basics, and asking them only adds
 * friction: agents work 24/7, the point of contact gets alerts and approvals, the tone is
 * concise and friendly, and the hard rules cover what an agent must never do.
 * Things worth telling the client (quiet hours, CC habit) go in the welcome message.
 */
export const CORE_QUESTIONS: OnboardingQuestion[] = [];

/** `{email}` is replaced with the agent's own email address when the session starts. */
export const TEMPLATE_QUESTIONS: Record<string, OnboardingQuestion[]> = {
  property_manager: [
    q('pm.properties', 'properties', 'Which properties do I look after? For each: the address, the units, and whether it\'s rented long-term or to short-stay guests.'),
    q('pm.tenants', 'people', 'Who lives in each long-term unit? Name, and a phone or email for each.', true, BY_TEXT),
    q('pm.contacts', 'people', 'Who else should I know about, like cleaners, a handyman or a plumber? Share their names and contact details.', true, BY_TEXT),
    q('pm.bills', 'bills', 'Bills: just forward your recent utility and rental bills to me at {email} and I\'ll pick up the details myself. Going forward, forwarding new ones as they arrive is all I need.'),
    q('pm.house_rules', 'properties', 'Any house rules, welcome notes or templates you already send tenants or guests? Feel free to forward them.', false),
    q('pm.access', 'properties', 'How do guests and tenants get in (codes, lockbox, keys), and what can I share versus keep private?', false),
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

export function buildQuestionList(template: string, clientQuestions: OnboardingQuestion[] = [], vars: { email?: string | null; phone?: string | null } = {}): OnboardingQuestion[] {
  const fill = (x: OnboardingQuestion) => ({ ...x, question: x.question.replace('{email}', vars.email || 'my email address').replace('{phone}', vars.phone || 'my number') });
  return [...CORE_QUESTIONS, ...(TEMPLATE_QUESTIONS[template] ?? []), ...clientQuestions].map(fill);
}

const SECTIONS: [prefix: string, title: string][] = [['core.', 'The basics'], ['pm.', 'Your properties'], ['client.', 'Specific to you']];

/** Question numbers as the person sees them in the email questionnaire (1-based, list order). */
export const questionNumber = (questions: OnboardingQuestion[], id: string) => questions.findIndex((q) => q.id === id) + 1;

/** Every question in one email, numbered and grouped, so it can be answered in one go. */
export function questionnaireText(questions: OnboardingQuestion[]): string {
  const groups: string[] = [];
  for (const [prefix, title] of SECTIONS) {
    const qs = questions.filter((q) => q.id.startsWith(prefix));
    if (!qs.length) continue;
    groups.push([title.toUpperCase(), ...qs.map((q) => `${questionNumber(questions, q.id)}. ${q.question}${q.required ? '' : ' (optional)'}${q.hint ? ` (${q.hint})` : ''}`)].join('\n'));
  }
  const rest = questions.filter((q) => !SECTIONS.some(([p]) => q.id.startsWith(p)));
  if (rest.length) groups.push(['OTHER', ...rest.map((q) => `${questionNumber(questions, q.id)}. ${q.question}${q.required ? '' : ' (optional)'}`)].join('\n'));
  return groups.join('\n\n');
}

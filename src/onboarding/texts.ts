// Scripted onboarding texts. Like the agent, they introduce the persona only the first
// time: once someone has a text from us, the thread just continues.

export interface TextContext {
  persona: string;
  /** First name, or '' when we only have a number or address. */
  first: string;
  /** True when this person already has a text from the agent (e.g. the intro). */
  alreadyTexted: boolean;
}

const QUIET = `I'll only message you between 8am and 9pm unless it's an emergency.`;

/** Onboarding started by text. */
export function smsWelcomeText(c: TextContext): string {
  if (c.alreadyTexted) return `Ready to get you set up? I have a few quick questions. ${QUIET} Reply whenever suits.`;
  return `Hi${c.first ? ` ${c.first}` : ''}, I'm ${c.persona}, and I'll be working with you as your assistant: answering tenants and guests around the clock and checking with you before anything important. ${QUIET} To get set up I have a few quick questions. Reply whenever you're ready.`;
}

/** Onboarding started by email: a text so they look for the email. */
export function headsUpText(c: TextContext & { email: string }): string {
  const rest = `just emailed you (${c.email}) a few quick questions to get set up. Answer there whenever suits, or text me anything that's easier from your phone, like contacts.`;
  if (c.alreadyTexted) return `I ${rest}`;
  return `Hi${c.first ? ` ${c.first}` : ''}, it's ${c.persona}. I ${rest}`;
}

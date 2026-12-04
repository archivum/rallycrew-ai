// Approval codes and the approver's reply syntax: YES A7 / NO A7 / EDIT A7 <changes>.

// No I or O (look like 1 and 0), no 0 or 1.
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';

/** A short code not in `taken`. Starts at random so codes don't look sequential. */
export function pickCode(taken: Iterable<string>, random: () => number = Math.random): string {
  const used = new Set([...taken].map((c) => c.toUpperCase()));
  const all: string[] = [];
  for (const l of LETTERS) for (const d of DIGITS) all.push(l + d);
  const start = Math.floor(random() * all.length);
  for (let i = 0; i < all.length; i++) {
    const code = all[(start + i) % all.length];
    if (!used.has(code)) return code;
  }
  // 168 pending approvals for one client: fall back to three characters.
  return LETTERS[Math.floor(random() * LETTERS.length)] + Math.floor(10 + random() * 89);
}

export type ApprovalReply =
  | { decision: 'approve' | 'reject'; code: string | null; note: string | null }
  | { decision: 'edit'; code: string | null; instruction: string };

const CODE = /^[A-Z][0-9]{1,2}$/i;

/**
 * Parses an approver's reply. Returns null for anything else, which then goes to the agent
 * as a normal message. A bare keyword ("yes", "no") is accepted only on its own, so chat
 * like "no worries" is never read as a rejection.
 */
export function parseApprovalReply(text: string): ApprovalReply | null {
  const trimmed = text.trim();
  const m = /^(yes|y|approve|approved|no|n|reject|decline|edit)\b[\s:,.!-]*(.*)$/is.exec(trimmed);
  if (!m) return null;
  const word = m[1].toLowerCase();
  let rest = m[2].trim();
  let code: string | null = null;
  const first = rest.split(/\s+/)[0]?.replace(/[.,:;!]+$/, '') ?? '';
  if (CODE.test(first)) {
    code = first.toUpperCase();
    rest = rest.slice(rest.indexOf(first) + first.length).replace(/^[\s:,.!-]+/, '').trim();
  }

  if (word === 'edit') {
    // EDIT needs instructions; with no code it applies to the only pending approval.
    return rest ? { decision: 'edit', code, instruction: rest } : null;
  }
  // Without a code, only the bare keyword counts.
  if (!code && rest) return null;
  const decision = ['yes', 'y', 'approve', 'approved'].includes(word) ? 'approve' : 'reject';
  return { decision, code, note: rest || null };
}

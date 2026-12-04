// Helpers for reviewing agent profile versions (see scripts/profile.ts).

export interface ProfileSnapshot { config: Record<string, unknown>; knowledge: string }

/** The profile as reviewable text: config as indented JSON, then knowledge. */
export function render(v: ProfileSnapshot): string[] {
  return [...JSON.stringify(v.config, null, 2).split('\n'), '', '--- knowledge ---', ...v.knowledge.split('\n')];
}

/** Line diff (LCS), printed as - / + lines with two lines of context. */
export function diffLines(a: string[], b: string[]): string[] {
  const n = a.length, m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const ops: [' ' | '-' | '+', string][] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { ops.push([' ', a[i]]); i++; j++; }
    else if (j < m && (i === n || lcs[i][j + 1] >= lcs[i + 1][j])) ops.push(['+', b[j++]]);
    else ops.push(['-', a[i++]]);
  }
  const keep = ops.map((_, k) => ops.slice(Math.max(0, k - 2), k + 3).some(([op]) => op !== ' '));
  const out: string[] = [];
  ops.forEach(([op, line], k) => {
    if (keep[k]) out.push(`${op} ${line}`);
    else if (keep[k - 1]) out.push('  ...');
  });
  return out;
}

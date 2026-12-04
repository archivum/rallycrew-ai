import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffLines, render } from '../src/agent/versions.js';

test('profile diff shows changed lines with context', () => {
  const a = render({ config: { persona_name: 'Kira', tone: 'friendly' }, knowledge: 'Checkout 11am.\nGarbage Tuesday.' });
  const b = render({ config: { persona_name: 'Kira', tone: 'warm' }, knowledge: 'Checkout noon.\nGarbage Tuesday.' });
  const d = diffLines(a, b);
  assert.ok(d.includes('-   "tone": "friendly"'));
  assert.ok(d.includes('+   "tone": "warm"'));
  assert.ok(d.includes('- Checkout 11am.'));
  assert.ok(d.includes('+ Checkout noon.'));
  assert.ok(d.includes('  Garbage Tuesday.'));
  assert.deepEqual(diffLines(a, a), []);
});

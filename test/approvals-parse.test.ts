import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseApprovalReply, pickCode } from '../src/approvals/codes.js';
import { isQuietHours, nextSendTime } from '../src/quiet-hours.js';

test('parses YES / NO / EDIT with codes, any case', () => {
  assert.deepEqual(parseApprovalReply('YES A7'), { decision: 'approve', code: 'A7', note: null });
  assert.deepEqual(parseApprovalReply('yes a7'), { decision: 'approve', code: 'A7', note: null });
  assert.deepEqual(parseApprovalReply('Yes A7, thanks'), { decision: 'approve', code: 'A7', note: 'thanks' });
  assert.deepEqual(parseApprovalReply('no B3 we have a cleaner at 12'), { decision: 'reject', code: 'B3', note: 'we have a cleaner at 12' });
  assert.deepEqual(parseApprovalReply('EDIT A7 12pm is fine, not 1'), { decision: 'edit', code: 'A7', instruction: '12pm is fine, not 1' });
  assert.deepEqual(parseApprovalReply('edit: make it friendlier'), { decision: 'edit', code: null, instruction: 'make it friendlier' });
});

test('bare keywords count only on their own', () => {
  assert.deepEqual(parseApprovalReply('yes'), { decision: 'approve', code: null, note: null });
  assert.deepEqual(parseApprovalReply('No.'), { decision: 'reject', code: null, note: null });
  assert.equal(parseApprovalReply('no worries'), null);
  assert.equal(parseApprovalReply('yes please tell me garbage day'), null);
  assert.equal(parseApprovalReply('yesterday was fine'), null);
  assert.equal(parseApprovalReply('edit'), null, 'EDIT without instructions');
  assert.equal(parseApprovalReply("what's garbage day?"), null);
  assert.equal(parseApprovalReply('ok'), null, 'ok might acknowledge an escalation, never approves');
});

test('EDIT text that starts with a time is not mistaken for a code', () => {
  assert.deepEqual(parseApprovalReply('EDIT 12pm is fine'), { decision: 'edit', code: null, instruction: '12pm is fine' });
});

test('codes skip taken ones and confusable characters', () => {
  const code = pickCode(['A2'], () => 0);
  assert.equal(code, 'A3');
  assert.match(pickCode([]), /^[A-HJ-NP-Z][2-9]$/);
});

test('quiet hours are 9pm to 8am local, and sends move to 8:00', () => {
  const tz = 'America/Toronto';
  assert.equal(isQuietHours(tz, new Date('2026-12-04T15:00:00Z')), false); // 10:00
  assert.equal(isQuietHours(tz, new Date('2026-12-05T02:30:00Z')), true); // 21:30
  assert.equal(isQuietHours(tz, new Date('2026-12-05T12:59:00Z')), true); // 07:59
  assert.equal(nextSendTime(tz, new Date('2026-12-05T02:30:45Z')).toISOString(), '2026-12-05T13:00:00.000Z'); // 8:00 EST
  const day = new Date('2026-12-04T15:00:00Z');
  assert.equal(nextSendTime(tz, day), day);
});

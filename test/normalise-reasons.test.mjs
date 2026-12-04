import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseReasons } from '../src/brain.mjs';

test('empty and whitespace reasons are dropped, real ones kept and trimmed', () => {
  const p = normaliseReasons({ reasons: ['  band says buy ', '', '   ', 'fees 17.8%'] });
  assert.deepEqual(p.reasons, ['band says buy', 'fees 17.8%']);
});
test('non-strings are left for the guard to refuse', () => {
  const p = normaliseReasons({ reasons: ['ok', 7, null] });
  assert.deepEqual(p.reasons, ['ok', 7, null]);
});
test('all-empty reasons become an empty list (the guard then refuses: reasons must be 1-5)', () => {
  assert.deepEqual(normaliseReasons({ reasons: ['', ' '] }).reasons, []);
});
test('missing reasons untouched', () => {
  assert.deepEqual(normaliseReasons({ action: 'hold' }), { action: 'hold' });
});

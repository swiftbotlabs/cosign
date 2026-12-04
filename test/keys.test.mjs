import { test } from 'node:test';
import assert from 'node:assert/strict';
import { thresholdKey } from '../src/keys.mjs';

// the treasury 0.0.11717257's key as the mirror node returns it (ProtobufEncoded), read 2026-12-04
const REAL = '2a4e0802124a0a233a210273cb6ecc8ca2ca7861c5886a5a03b4eb88b423fe70c90c4cb9265e65c71b4acb0a233a2102c6f2691b5b42ac58c34efe343d8a3421a7b24f1a5055823c4d9ac2ad7ac288d7';
const AGENT = '0273cb6ecc8ca2ca7861c5886a5a03b4eb88b423fe70c90c4cb9265e65c71b4acb';
test('treasury key decodes to threshold 2 of [agent, owner]', () => {
  const k = thresholdKey(REAL);
  assert.equal(k.threshold, 2); assert.equal(k.keys.length, 2); assert.equal(k.keys[0], AGENT);
  assert.equal(k.keys[1], '02c6f2691b5b42ac58c34efe343d8a3421a7b24f1a5055823c4d9ac2ad7ac288d7');
});
test('positive control: a 1-of-2 key (one byte changed) decodes as threshold 1, so the 2-of-2 claim would fail', () => {
  assert.equal(thresholdKey(REAL.replace('2a4e0802', '2a4e0801')).threshold, 1);
});
test('a plain single key is not a threshold key; truncated input throws', () => {
  assert.equal(thresholdKey('3a21' + AGENT), null);
  assert.throws(() => thresholdKey(REAL.slice(0, 40)));
});

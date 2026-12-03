import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare } from '../src/reconcile.mjs';

test('exact fill is ok', () => assert.equal(compare({ expected: 41.557, minimum: 41.14, actual: 41.55 }).ok, true));
test('below minimum pauses (planted)', () => { const r = compare({ expected: 41.557, minimum: 41.14, actual: 40 }); assert.equal(r.ok, false); assert.match(r.reason, /minimum/); });
test('large positive deviation pauses too (wrong amount either way)', () => assert.equal(compare({ expected: 41.557, minimum: 41.14, actual: 60 }).ok, false));
test('missing ledger amount pauses', () => assert.equal(compare({ expected: 1, minimum: 0.9, actual: undefined }).ok, false));

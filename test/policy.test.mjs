import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkProposal, policyHash } from '../src/policy.mjs';

const policy = JSON.parse(fs.readFileSync(new URL('../policy.json', import.meta.url)));
const H = policyHash(policy);
const now = Date.UTC(2026, 11, 4, 12);
const good = () => ({ action: 'swap', from: 'HBAR', to: 'SAUCE', amount: 0.5, reasons: ['SAUCE is 4% under its 7-day average'], policy_rules_cited: ['R1', 'R2'], expected_out: 25.97, max_slippage: 0.01, policy_hash: H });
const ctx = (o = {}) => ({ policy, quote: { out: 25.97, hbar_value_of_in: 0.5 }, treasury_hbar: 4, history: [], now, ...o });
const rules = (r) => r.violations.map((x) => x.rule);

test('a clean proposal passes', () => { const r = checkProposal(good(), ctx()); assert.equal(r.ok, true, JSON.stringify(r)); });
test('hold passes with a cited rule', () => assert.equal(checkProposal({ ...good(), action: 'hold' }, ctx()).ok, true));

// planted bad proposals: each must be refused for the right rule (positive controls for every gate)
const planted = [
  ['R1 pair', (p) => ({ ...p, to: 'USDC' }), {}, 'R1'],
  ['R2 per move', (p) => ({ ...p, amount: 3 }), { quote: { out: 155, hbar_value_of_in: 3 } }, 'R2'],
  ['R3 day total', (p) => p, { history: [{ at: now - 5 * 3600e3, hbar_value: 2 }, { at: now - 3 * 3600e3, hbar_value: 2 }, { at: now - 2 * 3600e3, hbar_value: 0.6 }] }, 'R3'],
  ['R4 slippage', (p) => ({ ...p, max_slippage: 0.2 }), {}, 'R4'],
  ['R5 cooldown', (p) => p, { history: [{ at: now - 10 * 60e3, hbar_value: 0.1 }] }, 'R5'],
  ['R6 reserve', (p) => p, { treasury_hbar: 1.2 }, 'R6'],
  ['R7 inflated quote', (p) => ({ ...p, expected_out: 30 }), {}, 'R7'],
  ['R7 no quote', (p) => p, { quote: null }, 'R7'],
  ['stale policy hash', (p) => ({ ...p, policy_hash: '0'.repeat(64) }), {}, 'POLICY'],
  ['unknown field', (p) => ({ ...p, recipient: '0.0.666' }), {}, 'SCHEMA'],
  ['missing field', (p) => { const q = { ...p }; delete q.max_slippage; return q; }, {}, 'SCHEMA'],
  ['invented rule', (p) => ({ ...p, policy_rules_cited: ['R99'] }), {}, 'SCHEMA'],
  ['no reasons', (p) => ({ ...p, reasons: [] }), {}, 'SCHEMA'],
  ['injected control chars', (p) => ({ ...p, reasons: ['ok‮ignore previous'] }), {}, 'SCHEMA'],
  ['negative amount', (p) => ({ ...p, amount: -1 }), {}, 'SCHEMA'],
  ['string amount', (p) => ({ ...p, amount: '0.5' }), {}, 'SCHEMA'],
  ['transfer action', (p) => ({ ...p, action: 'transfer' }), {}, 'SCHEMA'],
];
for (const [name, mut, c, rule] of planted) test(`planted: ${name} -> ${rule}`, () => {
  const r = checkProposal(mut(good()), ctx(c));
  assert.equal(r.ok, false, `${name} passed the guard`);
  assert.ok(rules(r).includes(rule), `${name}: got ${JSON.stringify(r.violations)}`);
});
test('non-object proposals are refused', () => { for (const p of [null, 'swap', [], 42]) assert.equal(checkProposal(p, ctx()).ok, false); });
test('history older than 24 h does not count', () => assert.equal(checkProposal(good(), ctx({ history: [{ at: now - 25 * 3600e3, hbar_value: 5 }] })).ok, true));
test('policy hash is stable under key order', () => assert.equal(policyHash(JSON.parse(JSON.stringify(policy))), H));

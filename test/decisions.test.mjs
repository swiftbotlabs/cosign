// Decision table (src/decisions.mjs): rows from trail messages, override counts, P&L after fees vs the band-rule counterfactual.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decisionsFromTrail, pnl, counts, toMarkdown, markMove } from '../src/decisions.mjs';

const T = (seq, body) => ({ seq, consensus: `${1796386000 + seq * 60}.000000001`, body: { v: 1, app: 'cosign', ...body } });
const dec = (seq, type, id, extra) => T(seq, { type, id, model: 'gemini-3.5-flash', by: 'loop', guard: 'pass', band_rule: 'hold', override: false, action: 'hold', amount: 0, from: 'HBAR', to: 'HBAR', ...extra });
const trail = [
  T(1, { type: 'policy' }),
  dec(2, 'proposal', 'p-old', { action: 'swap', amount: 1, from: 'HBAR', to: 'SAUCE', band_rule: undefined }), // v1, before the switch
  T(3, { type: 'policy', policy_file: 'policy-v2.json' }),
  dec(4, 'proposal', 'p-a', { action: 'swap', amount: 2.5, from: 'HBAR', to: 'SAUCE', band_rule: '2.5 HBAR->SAUCE', route: 'autonomous' }),
  T(5, { type: 'autonomous', id: 'p-a', ok: true, amount: 2.5, from: 'HBAR', to: 'SAUCE', out: 125, swap_tx: 'S1', reimburse_tx: 'R1' }),
  dec(6, 'hold', 'p-h1', {}),
  dec(7, 'proposal', 'p-o', { action: 'swap', amount: 2, from: 'HBAR', to: 'SAUCE', override: true, decision: 'preemptive', model: 'openai/gpt-oss-120b' }),
  T(8, { type: 'override', id: 'p-o' }),
  T(9, { type: 'autonomous', id: 'p-o', ok: true, amount: 2, from: 'HBAR', to: 'SAUCE', out: 96, swap_tx: 'S2', reimburse_tx: 'R2' }),
  dec(10, 'refused', 'p-r', { action: 'swap', amount: 1.1, from: 'HBAR', to: 'SAUCE', override: true, guard: ['R10'], fee_pct: 37.1 }),
  dec(11, 'hold', 'p-bh', { band_rule: '3 HBAR->SAUCE', override: true, decision: 'hold_out_of_band' }), // agent held, band would buy
  dec(12, 'proposal', 'p-f', { action: 'swap', amount: 1, from: 'HBAR', to: 'SAUCE', band_rule: '1 HBAR->SAUCE' }),
  T(13, { type: 'autonomous', id: 'p-f', ok: false, step: 'swap' }), // failed: no move
  dec(14, 'proposal', 'p-s', { action: 'swap', amount: 100, from: 'SAUCE', to: 'HBAR', band_rule: '100 SAUCE->HBAR', route: 'cosign' }),
  T(15, { type: 'scheduled', id: 'p-s' }),
  T(16, { type: 'reconciliation', id: 'p-s', result: 'SUCCESS', actual: 1.98 }),
];

test('rows start at the policy-v2 switch; v1 decisions are left out', () => {
  const rows = decisionsFromTrail(trail);
  assert.deepEqual(rows.map((r) => r.seq), [4, 6, 7, 10, 11, 12, 14]);
});

test('no policy-v2 switch on the trail -> no rows (the script treats 0 rows as a failure)', () => {
  assert.deepEqual(decisionsFromTrail(trail.slice(0, 2)), []);
  assert.deepEqual(decisionsFromTrail([]), []);
});

test('executed, refused, failed and co-signed outcomes are read from the follow-up messages', () => {
  const by = Object.fromEntries(decisionsFromTrail(trail).map((r) => [r.id, r]));
  assert.equal(by['p-a'].status, 'executed (autonomous)');
  assert.deepEqual(by['p-a'].move.txs, ['S1', 'R1']);
  assert.equal(by['p-r'].status, 'refused by guard');
  assert.deepEqual(by['p-r'].guard, ['R10']);
  assert.equal(by['p-f'].move, null);
  assert.match(by['p-f'].status, /failed/);
  assert.equal(by['p-s'].status, 'executed (co-signed)');
  assert.equal(by['p-s'].move.out, 1.98);
});

test('counts: agreements, overrides executed and refused, per model', () => {
  const c = counts(decisionsFromTrail(trail));
  assert.equal(c.decisions, 7);
  assert.equal(c.override, 3);
  assert.equal(c.override_executed, 1);
  assert.equal(c.override_refused, 1);
  assert.equal(c.agree, 4);
  assert.equal(c.by_model['openai/gpt-oss-120b'].override, 1);
});

test('P&L after fees: agent vs band rule, sums by hand', () => {
  const rows = decisionsFromTrail(trail);
  const res = pnl(rows, {
    sauce_per_hbar_now: 50, fees: { S1: 0.3, R1: 0.01, S2: 0.3, R2: 0.01, 'p-s': 1.8 },
    exit: { 'p-a': 2.45, 'p-o': 1.9, 'p-s': 1.95 },
    bandMoves: { 'p-bh': { from: 'HBAR', to: 'SAUCE', amount: 3, out: 147, fee_hbar: 0.35, exit_hbar: 2.9 } },
  });
  const r = Object.fromEntries(res.rows.map((x) => [x.id, x]));
  // p-a: 125/50 - 2.5 - 0.31 = -0.31, the band rule took the same move
  assert.equal(r['p-a'].pnl_agent.mid, -0.31);
  assert.equal(r['p-a'].pnl_band.mid, -0.31);
  // p-o: override executed: 96/50 - 2 - 0.31 = -0.39; band rule held: 0
  assert.equal(r['p-o'].pnl_agent.mid, -0.39);
  assert.equal(r['p-o'].pnl_band.mid, 0);
  // p-bh: agent held (0); band would have bought 3 HBAR -> 147 SAUCE, fee 0.35: 147/50 - 3 - 0.35 = -0.41
  assert.equal(r['p-bh'].pnl_agent.mid, 0);
  assert.equal(r['p-bh'].pnl_band.mid, -0.41);
  // p-s: co-signed sell 100 SAUCE -> 1.98 HBAR, fee 1.8 (fallback fee keyed by id): 1.98 - 100/50 - 1.8 = -1.82
  assert.equal(r['p-s'].pnl_agent.mid, -1.82);
  assert.equal(res.agent.moves, 3);
  assert.equal(res.agent.mid, -0.31 - 0.39 - 1.82);
  assert.equal(res.band.mid, -0.31 - 0.41 - 1.82);
});

test('an unpriced move is counted as unknown, never as 0 (positive control: with its fee it is priced)', () => {
  const rows = decisionsFromTrail(trail);
  const without = pnl(rows, { sauce_per_hbar_now: 50, fees: { S1: 0.3 } }); // R1 missing -> p-a fee unknown
  assert.equal(without.rows.find((x) => x.id === 'p-a').pnl_agent, null);
  assert.ok(without.agent.unknown >= 1);
  const withFee = pnl(rows, { sauce_per_hbar_now: 50, fees: { S1: 0.3, R1: 0.01 } });
  assert.equal(withFee.rows.find((x) => x.id === 'p-a').pnl_agent.mid, -0.31);
});

test('markMove: buys and sells, and no price -> null', () => {
  assert.deepEqual(markMove({ from: 'HBAR', to: 'SAUCE', amount: 1, out: 50 }, { sauce_per_hbar_now: 50 }), { gave_hbar: 1, got_mid_hbar: 1, got_exit_hbar: null });
  assert.equal(markMove({ from: 'SAUCE', to: 'HBAR', amount: 50, out: 0.99 }, { sauce_per_hbar_now: 50 }).gave_hbar, 1);
  assert.equal(markMove({ from: 'HBAR', to: 'SAUCE', amount: 1, out: 50 }, { sauce_per_hbar_now: 0 }), null);
});

test('markdown: folds quiet holds, marks overrides, states the method and the limits; pipes in model text cannot break the table', () => {
  const t2 = [...trail, dec(17, 'hold', 'p-h2', { model: 'evil|model' }), dec(18, 'hold', 'p-h3', {})];
  const rows = decisionsFromTrail(t2);
  const res = pnl(rows, { sauce_per_hbar_now: 50, fees: { S1: 0.3, R1: 0.01, S2: 0.3, R2: 0.01, 'p-s': 1.8 } });
  const md = toMarkdown(res, { topic: '0.0.1', now_iso: 'x', sauce_per_hbar_now: 50 });
  assert.match(md, /\| 17–18 \|/);
  assert.match(md, /\*\*yes\*\*/);
  assert.match(md, /Method:/);
  assert.match(md, /thin testnet pool/);
  assert.ok(!md.includes('evil|model'));
});

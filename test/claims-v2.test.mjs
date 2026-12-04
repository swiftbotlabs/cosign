// verify-claims (policy v2) checks against planted ledger data: a good case passes, each planted lie fails the check meant to catch it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrivateKey } from '@hiero-ledger/sdk';
import { checkPolicyChain, checkAutonomous, checkAllowanceUse, checkAutonomousUnique, checkOverride, checkRiskPayment } from '../src/claims-v2.mjs';
import { repayMemo, classifyLedgerTx, repaymentsIn, mirrorTxId } from '../src/autonomy.mjs';
import { scoreRisk, riskMessage, signRisk, riskPaymentMemo } from '../src/risk.mjs';

const owner = PrivateKey.generateECDSA(), stranger = PrivateKey.generateECDSA();
const OWNER = owner.publicKey.toStringRaw();
const H1 = 'a'.repeat(64), H2 = 'b'.repeat(64);
const known = { [H1]: 'policy.json', [H2]: 'policy-v2.json' };
const sigOf = async (k, h) => Buffer.from(await k.sign(Buffer.from(h, 'hex'))).toString('hex');
const failed = (r) => r.checks.filter(([, ok]) => !ok).map(([n]) => n);

const trail = async (signer = owner, h2 = H2) => [
  { seq: 1, body: { type: 'policy', policy_hash: H1 } },
  { seq: 2, body: { type: 'hold', policy_hash: H1 } },
  { seq: 3, body: { type: 'policy', policy_hash: h2, owner_sig: await sigOf(signer, h2) } },
  { seq: 4, body: { type: 'hold', policy_hash: h2 } },
];

test('policy chain: a v2 switch signed by the owner key passes; decisions cite the policy in force', async () => {
  const r = checkPolicyChain({ msgs: await trail(), known, ownerKey: OWNER });
  assert.equal(r.ok, true, JSON.stringify(failed(r)));
  assert.equal(r.hashAt(4), H2); assert.equal(r.hashAt(3), H1);
});
test('planted: a policy switch signed by another key, an unknown policy, or a decision citing the old hash after the switch', async () => {
  assert.deepEqual(failed(checkPolicyChain({ msgs: await trail(stranger), known, ownerKey: OWNER })), ['every later policy is a policy file in this repo, signed by the owner key']);
  const unknown = await trail(owner, 'c'.repeat(64));
  unknown[3].body.policy_hash = 'c'.repeat(64);
  assert.deepEqual(failed(checkPolicyChain({ msgs: unknown, known, ownerKey: OWNER })), ['every later policy is a policy file in this repo, signed by the owner key']);
  const stale = await trail(); stale[3].body.policy_hash = H1;
  assert.deepEqual(failed(checkPolicyChain({ msgs: stale, known, ownerKey: OWNER })), ['every decision cites the policy in force when it was made']);
});

const ids = { agent: '0.0.11689387', treasury: '0.0.11717257', router: '0.0.1414040' };
const TEVM = '0x0000000000000000000000000000000000b2ca89';
const auto = { seq: 10, body: { type: 'autonomous', ok: true, id: 'p-1', amount: 2.5, out: 120.5, swap_tx: '0.0.11689387@1796400000.000000001', reimburse_tx: '0.0.11689387@1796400010.000000002' } };
const goodSwap = () => ({ tx: { name: 'CONTRACTCALL', result: 'SUCCESS', scheduled: false, entity_id: ids.router, transaction_id: '0.0.11689387-1796400000-000000001', consensus_timestamp: '1796400003.1' },
  result: { recipient: TEVM, amountInRaw: '250000000', outRaw: '120500000' } });
const goodReimb = () => ({ name: 'CRYPTOTRANSFER', result: 'SUCCESS', charged_tx_fee: 10000, memo_base64: Buffer.from(repayMemo('p-1', auto.body.swap_tx)).toString('base64'), transaction_id: '0.0.11689387-1796400010-000000002', consensus_timestamp: '1796400012.5',
  transfers: [{ account: ids.treasury, amount: -250000000, is_approval: true }, { account: ids.agent, amount: 249990000, is_approval: false }, { account: '0.0.3', amount: 10000 }] });
// the mirror node lists net amounts: the agent's credit is the amount minus the fee it paid (charged_tx_fee)
const gross = (r) => r;
const A = (o = {}) => checkAutonomous({ msg: auto, swap: goodSwap(), reimb: gross(goodReimb()), ids, tierMaxHbar: 2.5, treasuryEvm: TEVM, ...o });

test('autonomous move: agent-sent swap paid to the treasury, then an approved repayment of exactly the input', () => {
  const r = A(); assert.equal(r.ok, true, JSON.stringify(failed(r)));
});
test('planted: swap paid to the agent, a scheduled (co-signed) call, an over-tier amount, a non-approved repayment, a repayment before the swap', () => {
  const s1 = goodSwap(); s1.result.recipient = '0x' + '0'.repeat(30) + 'a257430df1';
  assert.deepEqual(failed(A({ swap: s1 })), ['the swap paid its output to the treasury']);
  const s2 = goodSwap(); s2.tx.scheduled = true;
  assert.equal(failed(A({ swap: s2 })).length, 1);
  assert.deepEqual(failed(A({ tierMaxHbar: 2 })), ['amount in = the amount on the trail, within the autonomy tier']);
  const r1 = gross(goodReimb()); r1.transfers[0].is_approval = false;
  assert.equal(failed(A({ reimb: r1 })).length, 1);
  const r2 = gross(goodReimb()); r2.consensus_timestamp = '1796400001.0';
  assert.equal(failed(A({ reimb: r2 })).length, 1);
  const r3 = gross(goodReimb()); r3.transfers[0].amount = -260000000; // took more than the swap cost
  assert.equal(failed(A({ reimb: r3 })).length, 1);
  const r4 = goodReimb(); r4.charged_tx_fee = 0; // the agent's leg does not add up to the amount
  assert.equal(failed(A({ reimb: r4 })).length, 1);
  assert.equal(failed(A({ swap: null, reimb: null })).length, 6); // nothing found on the ledger: every check fails
  const r5 = goodReimb(); r5.memo_base64 = Buffer.from(repayMemo('p-2', auto.body.swap_tx)).toString('base64'); // a repayment of another move
  assert.deepEqual(failed(A({ reimb: r5 })), ["the repayment's memo names this move and its swap"]);
});

test('planted: the same move repaid twice and posted twice fails uniqueness; distinct moves pass', () => {
  const one = auto.body, other = { ...auto.body, id: 'p-2', swap_tx: '0.0.11689387@1796400100.000000001', reimburse_tx: '0.0.11689387@1796400110.000000002' };
  assert.equal(checkAutonomousUnique([one, other]).ok, true);
  assert.equal(checkAutonomousUnique([one, { ...one, reimburse_tx: '0.0.11689387@1796400020.000000003' }]).ok, false); // same id and swap, 2nd repayment
  assert.equal(checkAutonomousUnique([one, { ...other, reimburse_tx: one.reimburse_tx }]).ok, false);
});

test('ledger reading for crash recovery: done / absent only after the valid window / unknown otherwise; repayments found by memo', () => {
  const id = '0.0.11689387@1796400000.000000001', start = 1796400000e3;
  assert.equal(mirrorTxId(id), '0.0.11689387-1796400000-000000001');
  const dupe = { transactions: [{ nonce: 0, result: 'DUPLICATE_TRANSACTION' }, { nonce: 0, result: 'SUCCESS' }, { nonce: 1, result: 'SUCCESS' }] };
  assert.deepEqual([classifyLedgerTx({ sdkId: id, httpStatus: 200, body: dupe, nowMs: start }).state, classifyLedgerTx({ sdkId: id, httpStatus: 200, body: dupe, nowMs: start }).result], ['done', 'SUCCESS']);
  assert.equal(classifyLedgerTx({ sdkId: id, httpStatus: 404, body: null, nowMs: start + 60e3 }).state, 'unknown'); // may still land
  assert.equal(classifyLedgerTx({ sdkId: id, httpStatus: 404, body: null, nowMs: start + 300e3 }).state, 'absent');
  assert.equal(classifyLedgerTx({ sdkId: id, httpStatus: 0, body: null, nowMs: start + 900e3 }).state, 'unknown'); // no answer is never "absent"
  assert.equal(classifyLedgerTx({ sdkId: id, httpStatus: 500, body: null, nowMs: start + 900e3 }).state, 'unknown');
  const t = goodReimb();
  assert.equal(repaymentsIn([t], { id: 'p-1', treasury: ids.treasury }).length, 1);
  assert.equal(repaymentsIn([t], { id: 'p-9', treasury: ids.treasury }).length, 0);
  assert.equal(repaymentsIn([{ ...t, result: 'INSUFFICIENT_ACCOUNT_BALANCE' }], { id: 'p-1', treasury: ids.treasury }).length, 0);
});

test('allowance use: approved debits match granted - remaining; a debit not on the trail, or above the tier, fails', () => {
  const allowance = { amount_granted: 500000000, amount: 250000000, timestamp: { from: '1796399000.0' } };
  const debits = [{ consensus_timestamp: '1796400012.5', transaction_id: '0.0.11689387-1796400010-000000002', amount: -250000000, is_approval: true },
    { consensus_timestamp: '1796300000.0', transaction_id: 'x', amount: -500000000, is_approval: false }];
  const ok = checkAllowanceUse({ debits, allowance, reimbTxIds: new Set(['0.0.11689387-1796400010-000000002']), tierMaxHbar: 2.5, capHbar: 5 });
  assert.equal(ok.ok, true, JSON.stringify(failed(ok)));
  const extra = [...debits, { consensus_timestamp: '1796400100.0', transaction_id: 'rogue', amount: -100000000, is_approval: true }];
  assert.equal(failed(checkAllowanceUse({ debits: extra, allowance, reimbTxIds: new Set(['0.0.11689387-1796400010-000000002']), tierMaxHbar: 2.5, capHbar: 5 })).length, 2);
  assert.equal(failed(checkAllowanceUse({ debits, allowance, reimbTxIds: new Set(['0.0.11689387-1796400010-000000002']), tierMaxHbar: 2, capHbar: 5 })).length, 1);
  assert.equal(failed(checkAllowanceUse({ debits, allowance: { ...allowance, amount_granted: 5000000000 }, reimbTxIds: new Set(['0.0.11689387-1796400010-000000002']), tierMaxHbar: 2.5, capHbar: 5 })).length, 2);
  assert.equal(checkAllowanceUse({ debits: [], allowance: null, reimbTxIds: new Set(), tierMaxHbar: 2.5, capHbar: 5 }).ok, false); // nothing granted: not a pass
});

test('override: needs the decision before it and two different answers', () => {
  const msgs = [{ seq: 5, body: { type: 'hold', id: 'p-9', decision: 'hold_out_of_band', drivers: ['trend'] } }, { seq: 6, body: { type: 'override', id: 'p-9', band_rule: '2.5 HBAR->SAUCE (buy-tier)', model: 'hold', decision: 'hold_out_of_band', drivers: ['trend'] } }];
  assert.equal(checkOverride({ msg: msgs[1], msgs }).ok, true);
  assert.equal(checkOverride({ msg: { ...msgs[1], body: { ...msgs[1].body, model: '2.5 HBAR->SAUCE (buy-tier)' } }, msgs }).ok, false);
  assert.equal(checkOverride({ msg: msgs[1], msgs: [msgs[1]] }).ok, false);
});

test('risk payment: signal verified against the registered key, paid once with the memo naming it; planted lies fail', async () => {
  const rk = PrivateKey.generateECDSA();
  const reg = { account: '0.0.777', topic: '0.0.888', public_key: rk.publicKey.toStringRaw(), price_hbar: 0.01 };
  const body = await signRisk(riskMessage(scoreRisk({ pool: { available: true, sauce_in_hbar_trend_24h_pct: -5, realised_vol_24h_pct: 2 } })), rk);
  const signal = { seq: 4, ts: '1796400000.0', payer: reg.account, body };
  const decision = { seq: 20, ts: '1796400100.0', body: { type: 'hold', paid: '0.0.11689387@1796400050.1', sig: { risk: `${body.regime}:${body.score}@4` } } };
  const pay = { name: 'CRYPTOTRANSFER', result: 'SUCCESS', transaction_id: '0.0.11689387-1796400050-1', memo_base64: Buffer.from(riskPaymentMemo('0.0.888', 4)).toString('base64'),
    transfers: [{ account: ids.agent, amount: -1100000 }, { account: '0.0.777', amount: 1000000 }] };
  const C = (o = {}) => checkRiskPayment({ decision, pay, signal, reg, ids, ...o });
  assert.equal(C().ok, true, JSON.stringify(failed(C())));
  assert.equal(failed(C({ pay: { ...pay, memo_base64: Buffer.from(riskPaymentMemo('0.0.888', 5)).toString('base64') } })).length, 1);
  assert.equal(failed(C({ signal: { ...signal, body: { ...body, regime: 'calm' } } })).length, 1);
  assert.equal(failed(C({ signal: { ...signal, payer: '0.0.666' } })).length, 1);
  assert.equal(failed(C({ reg: { ...reg, public_key: stranger.publicKey.toStringRaw() } })).length, 1);
  assert.equal(failed(C({ signal: { ...signal, ts: '1796400200.0' } })).length, 1);
  assert.equal(failed(C({ pay: null })).length, 1);
});

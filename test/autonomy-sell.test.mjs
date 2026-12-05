// Policy v3: autonomous sells. Transactions are built and signed offline with throwaway keys (nothing is sent); route, fee and guard
// checks run against policy-v3.json, with planted failures and positive controls (the same case under policy v2, or with the bad input fixed).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PrivateKey, Client, AccountId, AccountAllowanceApproveTransaction, ContractExecuteTransaction, TransferTransaction, TokenAssociateTransaction, Transaction } from '@hiero-ledger/sdk';
import { Interface } from 'ethers';
import {
  buildSauceAllowanceGrant, buildAutonomousSell, buildProceedsPayment, buildSauceReimburse, buildAgentSellSetup, autoSellCalldata,
  proceedsIn, sauceRepaymentsIn, proceedsMemo, repayMemo,
} from '../src/autonomy.mjs';
import { IDS, longZero, pathFor } from '../src/market.mjs';
import { submit } from '../src/hedera.mjs';
import { routeFor, moveFeeHbar } from '../src/fees.mjs';
import { checkProposal, policyHash } from '../src/policy.mjs';
import { planOptionsV2 } from '../src/judgment.mjs';
import { decisionsFromTrail } from '../src/decisions.mjs';

const v3 = JSON.parse(fs.readFileSync(new URL('../policy-v3.json', import.meta.url)));
const v2 = JSON.parse(fs.readFileSync(new URL('../policy-v2.json', import.meta.url)));
const agentKey = PrivateKey.generateECDSA(), ownerKey = PrivateKey.generateECDSA();
const AGENT = '0.0.1001', TREASURY = '0.0.5005', AGENT_EVM = '0x' + 'ab'.repeat(20);
const client = Client.forTestnet().setOperator(AccountId.fromString(AGENT), agentKey);
after(() => client.close());
const router = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256)',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const signers = (tx) => [...tx._signedTransactions.list[0].sigMap.sigPair].map((p) => Buffer.from(p.pubKeyPrefix).toString('hex'));
const memo64 = (s) => Buffer.from(s).toString('base64');

test('policy v3 differs from v2 only where sells are added; the hash changes (the owner must sign the switch)', () => {
  assert.notEqual(policyHash(v3), policyHash(v2));
  assert.deepEqual(v3.autonomy.directions, ['HBAR->SAUCE', 'SAUCE->HBAR']);
  assert.equal(v3.autonomy.max_move_hbar, v2.autonomy.max_move_hbar);
  assert.equal(v3.autonomy.max_allowance_hbar, v2.autonomy.max_allowance_hbar);
  assert.deepEqual(v3.limits, v2.limits);
  assert.deepEqual(v3.target, v2.target);
  assert.deepEqual(v3.rules.map((r) => r.id), v2.rules.map((r) => r.id));
});

test('SAUCE allowance grant: treasury -> agent, token SAUCE, signed by both keys; above the cap or without the owner it is refused', async () => {
  const tx = await buildSauceAllowanceGrant({ client, agentKey, ownerKey, treasury: TREASURY, spender: AGENT, sauce: 250, maxSauce: 250 });
  assert.ok(tx instanceof AccountAllowanceApproveTransaction);
  const a = tx.tokenApprovals[0];
  assert.equal(a.tokenId.toString(), IDS.sauce); assert.equal(a.ownerAccountId.toString(), TREASURY); assert.equal(a.spenderAccountId.toString(), AGENT);
  assert.equal(a.amount.toString(), '250000000');
  const s = signers(tx);
  assert.ok(s.includes(agentKey.publicKey.toStringRaw()) && s.includes(ownerKey.publicKey.toStringRaw()));
  await assert.rejects(buildSauceAllowanceGrant({ client, agentKey, ownerKey, treasury: TREASURY, spender: AGENT, sauce: 250.01, maxSauce: 250 }), /policy cap/);
  await assert.rejects(buildSauceAllowanceGrant({ client, agentKey, ownerKey: null, treasury: TREASURY, spender: AGENT, sauce: 1, maxSauce: 250 }), /owner key/);
  await assert.rejects(submit(tx, client, 'planted grant'), /send guard/);
});

test('autonomous sell, step 1: the agent swaps its own SAUCE for WHBAR paid to itself (no HBAR value, no unwrap)', async () => {
  const proposal = { from: 'SAUCE', to: 'HBAR', amount: 120.5, max_slippage: 0.01 };
  const { tx, amountInRaw, minOutRaw } = await buildAutonomousSell({ client, agentKey, agentEvm: AGENT_EVM, proposal, liveQuoteRaw: 245_000_000n, gas: 250_000 });
  assert.ok(tx instanceof ContractExecuteTransaction);
  assert.equal(tx.transactionId.accountId.toString(), AGENT);
  assert.equal(tx.contractId.toString(), IDS.router); assert.equal(tx.gas.toString(), '250000');
  assert.equal(tx.payableAmount, null);
  assert.equal(amountInRaw, 120_500_000n); assert.equal(minOutRaw, 242_550_000n);
  const [calls] = router.decodeFunctionData('multicall', '0x' + Buffer.from(tx.functionParameters).toString('hex'));
  assert.equal(calls.length, 1, 'only the swap: no unwrapWHBAR (765k gas)');
  const [p] = router.decodeFunctionData('exactInput', calls[0]);
  assert.equal(p.path, pathFor('SAUCE', 'HBAR'));
  assert.equal(p.recipient.toLowerCase(), AGENT_EVM);
  assert.equal(p.amountIn, 120_500_000n); assert.equal(p.amountOutMinimum, minOutRaw);
  assert.deepEqual(signers(tx), [agentKey.publicKey.toStringRaw()]);
  await assert.rejects(buildAutonomousSell({ client, agentKey, agentEvm: AGENT_EVM, proposal: { ...proposal, from: 'HBAR', to: 'SAUCE' }, liveQuoteRaw: 1n, gas: 1 }), /SAUCE -> HBAR only/);
  await assert.rejects(buildAutonomousSell({ client, agentKey, agentEvm: longZero(TREASURY).slice(0, 10), proposal, liveQuoteRaw: 1n, gas: 1 }), /EVM address/);
  assert.equal(autoSellCalldata({ amountInRaw: 1n, minOutRaw: 1n, recipient: AGENT_EVM, deadlineSec: 1 }).slice(0, 10), router.getFunction('multicall').selector);
});

test('step 2: the proceeds go from the agent to the treasury as a plain HBAR transfer, signed by the agent only', async () => {
  const tx = await buildProceedsPayment({ client, agentKey, agent: AGENT, treasury: TREASURY, tinybar: '245123456', memo: proceedsMemo('p-1', '0.0.1001@1.2') });
  const back = Transaction.fromBytes(tx.toBytes());
  const t = back.hbarTransfersList.map((x) => [x.accountId.toString(), x.amount.toTinybars().toString(), x.isApproved]);
  assert.deepEqual(t.sort(), [[AGENT, '-245123456', false], [TREASURY, '245123456', false]].sort());
  assert.equal(back.transactionMemo, 'Cosign p-1: proceeds 0.0.1001@1.2');
  assert.deepEqual(signers(tx), [agentKey.publicKey.toStringRaw()]);
  await assert.rejects(buildProceedsPayment({ client, agentKey, agent: AGENT, treasury: TREASURY, tinybar: 0, memo: 'x' }), /positive/);
});

test('step 3: the SAUCE repayment is an APPROVED token transfer from the treasury, signed by the agent only', async () => {
  const tx = await buildSauceReimburse({ client, agentKey, treasury: TREASURY, agent: AGENT, amountInRaw: 120_500_000n, memo: repayMemo('p-1', 'S') });
  assert.ok(tx instanceof TransferTransaction);
  const back = Transaction.fromBytes(tx.toBytes());
  const t = back._tokenTransfers.map((x) => [x.tokenId.toString(), x.accountId.toString(), x.amount.toString(), x.isApproved]);
  assert.deepEqual(t.sort(), [[IDS.sauce, AGENT, '120500000', false], [IDS.sauce, TREASURY, '-120500000', true]].sort());
  assert.equal(back.hbarTransfersList.length, 0);
  assert.deepEqual(signers(tx), [agentKey.publicKey.toStringRaw()]); // the treasury's keys never sign: the allowance is the authority
  await assert.rejects(buildSauceReimburse({ client, agentKey, treasury: TREASURY, agent: AGENT, amountInRaw: 0n, memo: 'x' }), /bad SAUCE amount/);
});

test('agent sell setup: associate SAUCE + WHBAR and a router allowance on the agent\'s own SAUCE, agent key only', async () => {
  const txs = await buildAgentSellSetup({ client, agentKey, agent: AGENT, routerSauce: 300 });
  assert.deepEqual(txs.map(([k]) => k), ['associate', 'router-allowance']);
  const [, assoc] = txs[0], [, al] = txs[1];
  assert.ok(assoc instanceof TokenAssociateTransaction);
  assert.deepEqual(assoc.tokenIds.map(String).sort(), [IDS.sauce, IDS.whbar].sort());
  assert.equal(al.tokenApprovals[0].ownerAccountId.toString(), AGENT);
  assert.equal(al.tokenApprovals[0].spenderAccountId.toString(), IDS.router);
  for (const [, t] of txs) assert.deepEqual(signers(t), [agentKey.publicKey.toStringRaw()]);
  assert.deepEqual((await buildAgentSellSetup({ client, agentKey, agent: AGENT, routerSauce: 1, associate: [] })).map(([k]) => k), ['router-allowance']);
  await assert.rejects(buildAgentSellSetup({ client, agentKey, agent: AGENT, routerSauce: 5000 }), /1-1000/);
});

const SA = { granted_sauce: 250, remaining_sauce: 250 };
test('route: a sell is autonomous only under v3, inside the tier and the SAUCE allowance (each failure planted)', () => {
  const ok = routeFor({ policy: v3, from: 'SAUCE', to: 'HBAR', hbarValue: 2.4, amount: 120, allowanceSauce: SA });
  assert.equal(ok.route, 'autonomous');
  assert.match(routeFor({ policy: v2, from: 'SAUCE', to: 'HBAR', hbarValue: 2.4, amount: 120, allowanceSauce: SA }).why, /not in the autonomy tier/);
  assert.match(routeFor({ policy: v3, from: 'SAUCE', to: 'HBAR', hbarValue: 2.6, amount: 120, allowanceSauce: SA }).why, /> tier/);
  assert.match(routeFor({ policy: v3, from: 'SAUCE', to: 'HBAR', hbarValue: 2.4, amount: 120, allowanceSauce: null }).why, /no SAUCE allowance/);
  assert.match(routeFor({ policy: v3, from: 'SAUCE', to: 'HBAR', hbarValue: 2.4, amount: 120, allowanceSauce: { granted_sauce: 251, remaining_sauce: 251 } }).why, /above the policy cap/);
  assert.match(routeFor({ policy: v3, from: 'SAUCE', to: 'HBAR', hbarValue: 2.4, amount: 120, allowanceSauce: { granted_sauce: 250, remaining_sauce: 119 } }).why, /left 119 < 120/);
  // a buy still needs the HBAR allowance, not the SAUCE one
  assert.equal(routeFor({ policy: v3, from: 'HBAR', to: 'SAUCE', hbarValue: 2, allowance: null, allowanceSauce: SA }).route, 'cosign');
});

const FI = { gas_price_tinybar: 195, hbar_usd: 0.048 };
test('fee: an autonomous sell is billed on 250k gas plus two transfers; the co-signed sell on 1M gas plus ScheduleCreate', () => {
  const a = moveFeeHbar({ route: 'autonomous', direction: 'sell', fees: v3.fees, inputs: FI });
  assert.equal(a.gas_limit, 250_000);
  assert.ok(Math.abs(a.fee_hbar - (0.4875 + 2 * 0.0001 / 0.048)) < 1e-6);
  const c = moveFeeHbar({ route: 'cosign', direction: 'sell', fees: v3.fees, inputs: FI });
  assert.equal(c.gas_limit, 1_000_000);
  assert.ok(c.fee_hbar > 3.9);
  // policy v2 has no autonomous-sell gas limit: its arithmetic is unchanged (the co-sign sell gas limit), so the v2 option list is too
  const old = moveFeeHbar({ route: 'autonomous', direction: 'sell', fees: v2.fees, inputs: FI });
  assert.equal(old.gas_limit, 1_000_000);
  assert.equal(old.parts.proceeds_transfer, undefined);
});

const RATE = 49, T = { hbar: 20, sauce: 400 }; // 400 SAUCE = 8.16 HBAR: 29% SAUCE, above the band
const quoteFn = async (from, to, amount) => ({ out: +(from === 'HBAR' ? amount * RATE * 0.997 : (amount / RATE) * 0.993).toFixed(from === 'HBAR' ? 6 : 8) });
const sig = { pool: { available: true, sauce_in_hbar_trend_6h_pct: 0, sauce_in_hbar_trend_24h_pct: 0.5, sauce_in_hbar_trend_24h_median_pct: 0.5, realised_vol_24h_pct: 2 }, hbar_usd: { available: true }, headlines: { available: false } };
const baseCtx = (policy, o = {}) => ({ policy, policy_hash: policyHash(policy), treasury: T, sauce_per_hbar: RATE, history: [], now: Date.now(), quoteFn, signals: sig, risk: null,
  allowance: { granted_hbar: 5, remaining_hbar: 5 }, allowance_sauce: SA, fee_inputs: { ...FI, buy_gas_limit: 250_000 }, ...o });

test('above the band under v3: the planner offers autonomous sells, the guard passes one inside R10; under v2 the same sell is refused on fees', async () => {
  const plan = await planOptionsV2(baseCtx(v3));
  assert.equal(plan.direction, 'sell');
  const tier = plan.options.find((o) => o.id === 'sell-tier');
  assert.ok(tier, 'a tier-sized sell is offered');
  assert.equal(tier.route, 'autonomous');
  assert.equal(tier.precheck, 'pass');
  const prop = { action: 'swap', from: 'SAUCE', to: 'HBAR', amount: tier.amount, reasons: ['r'], policy_rules_cited: ['R9', 'R11'], expected_out: tier.expected_out, max_slippage: 0.01, policy_hash: policyHash(v3), decision: tier.kind, signals_used: ['band', 'fees'], option_id: tier.id };
  const ctx = (policy) => ({ ...baseCtx(policy), quote: { out: tier.expected_out, hbar_value_of_in: tier.expected_out }, treasury_hbar: T.hbar, treasury_sauce: T.sauce });
  const g3 = checkProposal(prop, ctx(v3));
  assert.equal(g3.ok, true, JSON.stringify(g3.violations));
  assert.equal(g3.route, 'autonomous');
  assert.ok(g3.fee_share < 0.25);
  // positive control: the same move under policy v2 goes to the co-sign route, where ScheduleCreate + 1M gas break R10
  const g2 = checkProposal({ ...prop, policy_hash: policyHash(v2) }, ctx(v2));
  assert.equal(g2.route, 'cosign');
  assert.ok(g2.violations.some((v) => v.rule === 'R10'));
  // planted: SAUCE allowance used up -> co-sign route -> R10
  const g3b = checkProposal(prop, { ...ctx(v3), allowance_sauce: { granted_sauce: 250, remaining_sauce: 10 } });
  assert.equal(g3b.route, 'cosign');
  assert.equal(g3b.ok, false);
});

test('ledger filters: proceeds and SAUCE repayments are matched by memo, direction, approval and result (planted fakes ignored)', () => {
  const pOk = { name: 'CRYPTOTRANSFER', result: 'SUCCESS', memo_base64: memo64('Cosign p-9: proceeds S'), transfers: [{ account: AGENT, amount: -5 }, { account: TREASURY, amount: 5 }] };
  assert.equal(proceedsIn([pOk], { id: 'p-9', treasury: TREASURY, agent: AGENT }).length, 1);
  assert.equal(proceedsIn([{ ...pOk, result: 'INSUFFICIENT_ACCOUNT_BALANCE' }], { id: 'p-9', treasury: TREASURY, agent: AGENT }).length, 0);
  assert.equal(proceedsIn([{ ...pOk, memo_base64: memo64('Cosign p-8: proceeds S') }], { id: 'p-9', treasury: TREASURY, agent: AGENT }).length, 0);
  assert.equal(proceedsIn([{ ...pOk, transfers: [{ account: AGENT, amount: 5 }, { account: TREASURY, amount: -5 }] }], { id: 'p-9', treasury: TREASURY, agent: AGENT }).length, 0);
  const rOk = { name: 'CRYPTOTRANSFER', result: 'SUCCESS', memo_base64: memo64('Cosign p-9: repay S'), token_transfers: [{ token_id: IDS.sauce, account: TREASURY, amount: -120, is_approval: true }, { token_id: IDS.sauce, account: AGENT, amount: 120, is_approval: false }] };
  assert.equal(sauceRepaymentsIn([rOk], { id: 'p-9', treasury: TREASURY }).length, 1);
  assert.equal(sauceRepaymentsIn([{ ...rOk, token_transfers: rOk.token_transfers.map((x) => ({ ...x, is_approval: false })) }], { id: 'p-9', treasury: TREASURY }).length, 0);
  assert.equal(sauceRepaymentsIn([{ ...rOk, token_transfers: rOk.token_transfers.map((x) => ({ ...x, token_id: '0.0.999' })) }], { id: 'p-9', treasury: TREASURY }).length, 0);
});

test('decision table: a sell\'s proceeds transfer counts toward its fees', () => {
  const T0 = (seq, body) => ({ seq, consensus: `${1796400000 + seq}.0`, body });
  const rows = decisionsFromTrail([
    T0(1, { type: 'policy', policy_file: 'policy-v2.json' }),
    T0(2, { type: 'proposal', id: 'p-s', action: 'swap', amount: 120, from: 'SAUCE', to: 'HBAR', band_rule: '120 SAUCE->HBAR', override: false, guard: 'pass', model: 'm' }),
    T0(3, { type: 'autonomous', id: 'p-s', ok: true, amount: 120, from: 'SAUCE', to: 'HBAR', out: 2.4, swap_tx: 'S', proceeds_tx: 'P', reimburse_tx: 'R' }),
  ]);
  assert.deepEqual(rows[0].move.txs, ['S', 'P', 'R']);
});

import { checkAutonomousSell, checkSauceAllowanceUse } from '../src/claims-v2.mjs';
test('verify-claims, autonomous sell: a clean sell passes; each planted fault fails its own check', () => {
  const ids = { agent: AGENT, treasury: TREASURY, router: IDS.router, sauce: IDS.sauce };
  const msg = { seq: 9, body: { type: 'autonomous', ok: true, id: 'p-7', amount: 120.5, from: 'SAUCE', to: 'HBAR', out: 2.4, swap_tx: '0.0.1001@100.1', proceeds_tx: 'P', reimburse_tx: 'R' } };
  const swap = { tx: { name: 'CONTRACTCALL', result: 'SUCCESS', scheduled: false, entity_id: IDS.router, transaction_id: `${AGENT}-100-1`, consensus_timestamp: '101.0' },
    result: { recipient: AGENT_EVM, amountInRaw: '120500000', outRaw: '240000000' } };
  const proceeds = { name: 'CRYPTOTRANSFER', result: 'SUCCESS', transaction_id: `${AGENT}-102-0`, consensus_timestamp: '103.0', memo_base64: memo64(proceedsMemo('p-7', '0.0.1001@100.1')),
    transfers: [{ account: AGENT, amount: -240010000 }, { account: TREASURY, amount: 240000000 }] };
  const reimb = { name: 'CRYPTOTRANSFER', result: 'SUCCESS', transaction_id: `${AGENT}-104-0`, consensus_timestamp: '105.0', memo_base64: memo64(repayMemo('p-7', '0.0.1001@100.1')),
    token_transfers: [{ token_id: IDS.sauce, account: TREASURY, amount: -120500000, is_approval: true }, { token_id: IDS.sauce, account: AGENT, amount: 120500000, is_approval: false }] };
  const run = (o = {}) => checkAutonomousSell({ msg, swap, proceeds, reimb, ids, tierMaxHbar: 2.5, agentEvm: AGENT_EVM, ...o });
  assert.equal(run().ok, true, JSON.stringify(run().checks.filter(([, ok]) => !ok)));
  const failsOn = (o, re) => { const c = run(o); assert.equal(c.ok, false); assert.ok(c.checks.some(([n, ok]) => !ok && re.test(n)), re); };
  failsOn({ swap: { ...swap, result: { ...swap.result, recipient: longZero(TREASURY) } } }, /output \(WHBAR\) to the agent/);
  failsOn({ swap: { ...swap, tx: { ...swap.tx, scheduled: true } } }, /sent and paid by the agent/);
  failsOn({ proceeds: { ...proceeds, transfers: [{ account: AGENT, amount: -1 }, { account: TREASURY, amount: 239000000 }] } }, /exactly that output/);
  failsOn({ proceeds: null }, /exactly that output/);
  failsOn({ reimb: { ...reimb, consensus_timestamp: '102.5' } }, /only after that/); // repaid before the treasury was paid
  failsOn({ reimb: { ...reimb, token_transfers: reimb.token_transfers.map((x) => ({ ...x, is_approval: false })) } }, /only after that/);
  failsOn({ reimb: { ...reimb, token_transfers: [{ token_id: IDS.sauce, account: TREASURY, amount: -130000000, is_approval: true }, { token_id: IDS.sauce, account: AGENT, amount: 130000000 }] } }, /only after that/);
  failsOn({ tierMaxHbar: 2 }, /within the autonomy tier/);
});

test('verify-claims, SAUCE allowance: the cap and every approved debit are accounted for (planted stray debit fails)', () => {
  const allowance = { amount_granted: 250_000_000, amount: 129_500_000, timestamp: { from: '100.0' } };
  const d = { consensus_timestamp: '105.0', transaction_id: 'R1', amount: -120_500_000, is_approval: true };
  assert.equal(checkSauceAllowanceUse({ debits: [d], allowance, reimbTxIds: new Set(['R1']), capSauce: 250 }).ok, true);
  assert.equal(checkSauceAllowanceUse({ debits: [d, { ...d, transaction_id: 'X' }], allowance, reimbTxIds: new Set(['R1']), capSauce: 250 }).ok, false);
  assert.equal(checkSauceAllowanceUse({ debits: [d], allowance: { ...allowance, amount_granted: 251_000_000, amount: 130_500_000 }, reimbTxIds: new Set(['R1']), capSauce: 250 }).ok, false);
  assert.equal(checkSauceAllowanceUse({ debits: [d], allowance: null, reimbTxIds: new Set(['R1']), capSauce: 250 }).ok, false);
  // Scope (5 Dec): a pre-grant co-signed router debit, paid by the treasury's schedule, is not a use of the agent's allowance -> PASS;
  // a post-grant approved debit paid by the agent that is not a repayment on the trail -> FAIL.
  const a = { ...d, transaction_id: `${AGENT}-105-0` }, ok2 = new Set([a.transaction_id]);
  const router = { consensus_timestamp: '50.0', transaction_id: `${AGENT}-49-0`, nonce: 3, amount: -23_750_000, is_approval: true };   // the real 4 Dec shape: a child transfer (nonce 3) under the agent's schedule id
  assert.equal(checkSauceAllowanceUse({ debits: [router, a], allowance, reimbTxIds: ok2, capSauce: 250, spender: AGENT }).ok, true);
  assert.equal(checkSauceAllowanceUse({ debits: [router, a], allowance, reimbTxIds: ok2, capSauce: 250 }).ok, false);   // unscoped: the old bug
  const stray = { consensus_timestamp: '106.0', transaction_id: `${AGENT}-106-0`, amount: -1_000_000, is_approval: true };
  assert.equal(checkSauceAllowanceUse({ debits: [router, a, stray], allowance, reimbTxIds: ok2, capSauce: 250, spender: AGENT }).ok, false);
  assert.equal(checkSauceAllowanceUse({ debits: [{ ...router, nonce: 0 }, a], allowance, reimbTxIds: ok2, capSauce: 250, spender: AGENT }).ok, false); // a top-level stray still fails
  assert.equal(checkSauceAllowanceUse({ debits: [{ ...router, nonce: 0, scheduled: true }, a], allowance, reimbTxIds: ok2, capSauce: 250, spender: AGENT }).ok, true); // a co-signed schedule is not the agent's allowance
});

import { sendOnceCore, proceedsThenRepay, sdkTxId } from '../src/autonomy.mjs';
const harness = (o = {}) => {
  const log = [];
  const deps = {
    settle: async (id) => { log.push(`settle ${id}`); return (o.settle || (() => ({ state: 'done', result: 'SUCCESS' })))(id); },
    find: async () => { log.push('find'); return o.found || []; },
    build: async () => { log.push('build'); return { transactionId: { toString: () => 'NEW' } }; },
    send: async () => { log.push('send'); if (o.sendFails) throw new Error('timeout'); },
    persist: () => log.push('save'),
  };
  return { log, deps };
};
test('sendOnce: a fresh step builds, saves the id BEFORE sending, then sends once', async () => {
  const A = {}; const { log, deps } = harness();
  assert.equal(await sendOnceCore(A, 'proceeds', deps), 'ok');
  assert.deepEqual(log, ['find', 'build', 'save', 'send', 'save']);
  assert.equal(A.proceeds_tx, 'NEW'); assert.equal(A.proceeds_ok, true);
  assert.equal(await sendOnceCore(A, 'proceeds', deps), 'ok'); // already ok: nothing more
  assert.equal(log.filter((x) => x === 'send').length, 1);
});
test('sendOnce: a saved id that succeeded on the ledger is not re-sent; one found by memo is not re-sent and keeps the SDK id form', async () => {
  const A = { reimburse_tx: '0.0.1@1.2' }; const h = harness();
  assert.equal(await sendOnceCore(A, 'reimburse', h.deps), 'ok');
  assert.ok(!h.log.includes('send'));
  const B = {}; const h2 = harness({ found: [{ transaction_id: '0.0.1001-1796400000-123456789' }] });
  assert.equal(await sendOnceCore(B, 'reimburse', h2.deps), 'ok');
  assert.ok(!h2.log.includes('send'));
  assert.equal(B.reimburse_tx, '0.0.1001@1796400000.123456789');
  assert.equal(sdkTxId('0.0.5-1-2'), '0.0.5@1.2');
});
test('sendOnce: unknown on the ledger throws and sends nothing; a saved id reported absent is NOT rebuilt (positive control: no saved id -> built)', async () => {
  const h = harness({ settle: () => ({ state: 'unknown' }) });
  await assert.rejects(sendOnceCore({ proceeds_tx: 'X' }, 'proceeds', h.deps), /cannot tell yet/);
  assert.ok(!h.log.includes('send'));
  const A = { reimburse_tx: 'OLD' }; const h2 = harness({ settle: () => ({ state: 'absent' }) });
  assert.match(await sendOnceCore(A, 'reimburse', h2.deps), /^failed:saved transaction not on the ledger/);
  assert.ok(!h2.log.includes('build') && !h2.log.includes('send'));
  const h3 = harness({ settle: () => ({ state: 'absent' }) });
  assert.equal(await sendOnceCore({}, 'reimburse', h3.deps), 'ok');
  assert.ok(h3.log.includes('send'));
});
test('sendOnce: a send that fails and is not on the ledger is marked failed and never retried', async () => {
  const A = {}; const h = harness({ sendFails: true, settle: () => ({ state: 'done', result: 'INSUFFICIENT_TOKEN_BALANCE' }) });
  assert.equal(await sendOnceCore(A, 'reimburse', h.deps), 'failed:INSUFFICIENT_TOKEN_BALANCE');
  assert.equal(await sendOnceCore(A, 'reimburse', h.deps), 'failed:INSUFFICIENT_TOKEN_BALANCE');
  assert.equal(h.log.filter((x) => x === 'send').length, 1);
});
test('order: the SAUCE repayment runs only after the proceeds step returned ok (positive control: it runs when proceeds succeed)', async () => {
  let repaid = 0;
  const r1 = await proceedsThenRepay(async () => 'failed:never reached consensus', async () => { repaid++; return 'ok'; });
  assert.deepEqual(r1, { pr: 'failed:never reached consensus', rp: null }); assert.equal(repaid, 0);
  await assert.rejects(proceedsThenRepay(async () => { throw new Error('unknown'); }, async () => { repaid++; return 'ok'; }));
  assert.equal(repaid, 0);
  const r2 = await proceedsThenRepay(async () => 'ok', async () => { repaid++; return 'ok'; });
  assert.deepEqual(r2, { pr: 'ok', rp: 'ok' }); assert.equal(repaid, 1);
});
test('ledger filters check amounts: proceeds must equal the swap output, the repayment the SAUCE sold', () => {
  const p = { name: 'CRYPTOTRANSFER', result: 'SUCCESS', memo_base64: memo64('Cosign p-9: proceeds S'), transfers: [{ account: AGENT, amount: -1 }, { account: TREASURY, amount: 1 }] };
  assert.equal(proceedsIn([p], { id: 'p-9', treasury: TREASURY, agent: AGENT, tinybar: '240000000' }).length, 0);
  assert.equal(proceedsIn([p], { id: 'p-9', treasury: TREASURY, agent: AGENT, tinybar: '1' }).length, 1);
  const r = { name: 'CRYPTOTRANSFER', result: 'SUCCESS', memo_base64: memo64('Cosign p-9: repay S'), token_transfers: [{ token_id: IDS.sauce, account: TREASURY, amount: -5, is_approval: true }] };
  assert.equal(sauceRepaymentsIn([r], { id: 'p-9', treasury: TREASURY, raw: '120500000' }).length, 0);
  assert.equal(sauceRepaymentsIn([r], { id: 'p-9', treasury: TREASURY, raw: '5' }).length, 1);
});

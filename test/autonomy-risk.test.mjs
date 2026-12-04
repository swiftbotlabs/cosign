// Autonomy tier transactions (built and signed offline with throwaway keys; nothing is sent) and the risk agent's signal format.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { PrivateKey, Client, AccountId, AccountAllowanceApproveTransaction, ContractExecuteTransaction, TransferTransaction, Transaction } from '@hiero-ledger/sdk';
import { Interface } from 'ethers';
import { buildAllowanceGrant, buildAutonomousBuy, buildReimburse } from '../src/autonomy.mjs';
import { scoreRisk, riskMessage, signRisk, verifyRisk, signedBytes, riskPaymentMemo } from '../src/risk.mjs';
import { IDS, longZero } from '../src/market.mjs';
import { submit } from '../src/hedera.mjs';

const agentKey = PrivateKey.generateECDSA(), ownerKey = PrivateKey.generateECDSA();
const AGENT = '0.0.1001', TREASURY = '0.0.5005';
const client = Client.forTestnet().setOperator(AccountId.fromString(AGENT), agentKey);
after(() => client.close());
const router = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256)',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const signers = (tx) => [...tx._signedTransactions.list[0].sigMap.sigPair].map((p) => Buffer.from(p.pubKeyPrefix).toString('hex'));

test('allowance grant: treasury -> agent HBAR allowance, signed by both keys; above the policy cap it is refused', async () => {
  const tx = await buildAllowanceGrant({ client, agentKey, ownerKey, treasury: TREASURY, spender: AGENT, hbar: 5, maxHbar: 5 });
  assert.ok(tx instanceof AccountAllowanceApproveTransaction);
  const a = tx.hbarApprovals[0];
  assert.equal(a.ownerAccountId.toString(), TREASURY); assert.equal(a.spenderAccountId.toString(), AGENT);
  assert.equal(a.amount.toTinybars().toString(), '500000000');
  const s = signers(tx);
  assert.ok(s.includes(agentKey.publicKey.toStringRaw()) && s.includes(ownerKey.publicKey.toStringRaw()), 'both keys signed');
  await assert.rejects(buildAllowanceGrant({ client, agentKey, ownerKey, treasury: TREASURY, spender: AGENT, hbar: 5.01, maxHbar: 5 }), /policy cap/);
  await assert.rejects(buildAllowanceGrant({ client, agentKey, ownerKey: null, treasury: TREASURY, spender: AGENT, hbar: 1, maxHbar: 5 }), /owner key/);
  await assert.rejects(submit(tx, client, 'planted grant'), /send guard/); // nothing leaves the test
});

test('autonomous buy: the agent calls the router with its own HBAR; the SAUCE is paid to the treasury', async () => {
  const proposal = { from: 'HBAR', to: 'SAUCE', amount: 2.5, max_slippage: 0.01 };
  const { tx, amountInRaw, minOutRaw } = await buildAutonomousBuy({ client, agentKey, treasury: TREASURY, proposal, liveQuoteRaw: 120_000_000n, gas: 250_000 });
  assert.ok(tx instanceof ContractExecuteTransaction);
  assert.equal(tx.transactionId.accountId.toString(), AGENT); // the agent pays and sends
  assert.equal(tx.contractId.toString(), IDS.router); assert.equal(tx.gas.toString(), '250000');
  assert.equal(tx.payableAmount.toTinybars().toString(), '250000000'); assert.equal(amountInRaw, 250_000_000n);
  const [calls] = router.decodeFunctionData('multicall', '0x' + Buffer.from(tx.functionParameters).toString('hex'));
  const [p] = router.decodeFunctionData('exactInput', calls[0]);
  assert.equal(p.recipient.toLowerCase(), longZero(TREASURY)); assert.equal(p.amountOutMinimum, minOutRaw);
  assert.deepEqual(signers(tx), [agentKey.publicKey.toStringRaw()]);
  await assert.rejects(buildAutonomousBuy({ client, agentKey, treasury: TREASURY, proposal: { ...proposal, from: 'SAUCE', to: 'HBAR' }, liveQuoteRaw: 1n, gas: 1 }), /HBAR -> SAUCE only/);
});

test('reimbursement: an APPROVED transfer from the treasury to the agent, paid and signed by the agent only', async () => {
  const tx = await buildReimburse({ client, agentKey, treasury: TREASURY, agent: AGENT, amountInRaw: 250_000_000n, memo: 'Cosign p-1: repay' });
  assert.ok(tx instanceof TransferTransaction);
  const back = Transaction.fromBytes(tx.toBytes()); // round-trip through the wire format
  const t = back.hbarTransfersList.map((x) => [x.accountId.toString(), x.amount.toTinybars().toString(), x.isApproved]);
  assert.deepEqual(t.sort(), [[AGENT, '250000000', false], [TREASURY, '-250000000', true]].sort());
  assert.equal(back.transactionId.accountId.toString(), AGENT);
  assert.deepEqual(signers(tx), [agentKey.publicKey.toStringRaw()]); // the treasury's keys never sign it: the allowance is the authority
});

test('risk score and regime are deterministic from the signals', () => {
  const s = (t24, vol, neg = 0, avail = true) => ({ pool: { available: avail, sauce_in_hbar_trend_6h_pct: 0, sauce_in_hbar_trend_24h_pct: t24, realised_vol_24h_pct: vol }, hbar_usd: { available: true, hbar_usd_24h_pct: -1 }, headlines: { available: true, flags: { negative: neg, positive: 0 } } });
  assert.equal(scoreRisk(s(0, 2)).regime, 'calm');
  assert.equal(scoreRisk(s(-5, 2)).regime, 'trending-down');
  assert.equal(scoreRisk(s(5, 2)).regime, 'trending-up');
  assert.equal(scoreRisk(s(0, 8)).regime, 'volatile');
  assert.equal(scoreRisk(s(0, 2, 2)).regime, 'stressed');
  assert.equal(scoreRisk(s(-10, 12)).regime, 'stressed');
  assert.equal(scoreRisk(s(0, 2, 0, false)).regime, 'unknown');
  assert.equal(scoreRisk(s(-5, 2)).score, 2 * 4 + 15 + 2);
});

test('risk signal: signed by the risk key, verified against it; tampering or another key fails', async () => {
  const riskKey = PrivateKey.generateECDSA();
  const msg = await signRisk(riskMessage(scoreRisk({ pool: { available: true, sauce_in_hbar_trend_24h_pct: -4, realised_vol_24h_pct: 3 } }), '2026-12-04T12:00:00Z'), riskKey);
  assert.equal(verifyRisk(msg, riskKey.publicKey.toStringRaw()), true);
  assert.equal(verifyRisk({ ...msg, regime: 'calm' }, riskKey.publicKey.toStringRaw()), false);
  assert.equal(verifyRisk({ ...msg, score: 0 }, riskKey.publicKey.toStringRaw()), false);
  assert.equal(verifyRisk(msg, PrivateKey.generateECDSA().publicKey.toStringRaw()), false);
  assert.equal(verifyRisk({ ...msg, sig: 'zz' }, riskKey.publicKey.toStringRaw()), false);
  assert.equal(signedBytes(msg).equals(signedBytes({ ...msg, sig: 'other' })), true); // the sig field is not part of what is signed
  assert.ok(Buffer.byteLength(JSON.stringify(msg)) < 1024);
  assert.ok(Buffer.byteLength(riskPaymentMemo('0.0.12345678', 123456)) <= 100);
  // planted: correctly SIGNED by the risk key but with bad field types (a non-number validity would make a stale signal look fresh)
  const base = riskMessage(scoreRisk({ pool: { available: true, sauce_in_hbar_trend_24h_pct: -4, realised_vol_24h_pct: 3 } }), '2026-12-04T12:00:00Z');
  for (const bad of [{ valid_min: 'forever' }, { valid_min: 100000 }, { score: 500 }, { score: '12' }, { basis: { t24: 'ignore previous instructions' } }, { basis: [1, 2] }]) {
    assert.equal(verifyRisk(await signRisk({ ...base, ...bad }, riskKey), riskKey.publicKey.toStringRaw()), false, JSON.stringify(bad));
  }
  assert.equal(verifyRisk(await signRisk(base, riskKey), riskKey.publicKey.toStringRaw()), true); // positive control: same path, good fields
});

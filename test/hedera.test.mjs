import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { PrivateKey, Client, AccountId, ContractExecuteTransaction } from '@hiero-ledger/sdk';
import { Interface } from 'ethers';
import { buildScheduledBuy, submit, LIVE } from '../src/hedera.mjs';
import { IDS, longZero } from '../src/market.mjs';

// throwaway keys: no secrets, nothing sent
const agentKey = PrivateKey.generateECDSA();
const client = Client.forTestnet().setOperator(AccountId.fromString('0.0.1001'), agentKey);
after(() => client.close());
const proposal = { action: 'swap', from: 'HBAR', to: 'SAUCE', amount: 0.8, max_slippage: 0.01 };
const router = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256)',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

test('send guard is on in tests', () => assert.equal(LIVE, false));
test('submit refuses without COSIGN_LIVE (planted send)', async () => {
  await assert.rejects(submit({ execute() { throw new Error('reached the network'); } }, client, 'planted'), /send guard/);
});
test('scheduled buy: treasury pays, agent is admin, swap pays the treasury, 1% min-out', async () => {
  const { tx, minOutRaw, deadlineSec } = await buildScheduledBuy({ client, agentKey, treasury: '0.0.5005', proposal, liveQuoteRaw: 41_557_462n });
  assert.equal(tx.payerAccountId.toString(), '0.0.5005');
  assert.equal(tx.adminKey.toStringRaw(), agentKey.publicKey.toStringRaw());
  assert.equal(minOutRaw, 41_557_462n * 990_000n / 1_000_000n);
  assert.ok(deadlineSec > Date.now() / 1000 + 23 * 3600);
  // decode the scheduled body: rebuild the inner from the schedule's bytes
  const body = tx._scheduledTransaction;
  assert.ok(body instanceof ContractExecuteTransaction);
  assert.equal(body.contractId.toString(), IDS.router);
  assert.equal(body.payableAmount.toTinybars().toString(), '80000000');
  const [calls] = router.decodeFunctionData('multicall', '0x' + Buffer.from(body.functionParameters).toString('hex'));
  const [p] = router.decodeFunctionData('exactInput', calls[0]);
  assert.equal(p.recipient.toLowerCase(), longZero('0.0.5005'));
  assert.equal(p.amountIn, 80_000_000n);
  assert.equal(p.amountOutMinimum, minOutRaw);
  assert.equal(calls.length, 2); // swap + refundETH
});
test('only HBAR -> token is wired', async () => {
  await assert.rejects(buildScheduledBuy({ client, agentKey, treasury: '0.0.5005', proposal: { ...proposal, from: 'SAUCE', to: 'HBAR' }, liveQuoteRaw: 1n }), /only HBAR/);
});

test('scheduled sell: no HBAR value, swap pays the router, unwrapWHBAR pays the treasury the minimum', async () => {
  const { buildScheduledSell } = await import('../src/hedera.mjs');
  const { tx, minOutRaw } = await buildScheduledSell({ client, agentKey, treasury: '0.0.5005', proposal: { action: 'swap', from: 'SAUCE', to: 'HBAR', amount: 26, max_slippage: 0.02 }, liveQuoteRaw: 49_900_000n });
  const body = tx._scheduledTransaction;
  assert.equal(tx.payerAccountId.toString(), '0.0.5005');
  assert.equal(body.payableAmount ? body.payableAmount.toTinybars().toString() : '0', '0');
  const iface = new Interface([
    'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256)',
    'function multicall(bytes[] data) payable returns (bytes[] results)',
    'function unwrapWHBAR(uint256 amountMinimum, address recipient)',
  ]);
  const [calls] = iface.decodeFunctionData('multicall', '0x' + Buffer.from(body.functionParameters).toString('hex'));
  const [p] = iface.decodeFunctionData('exactInput', calls[0]);
  assert.equal(p.recipient.toLowerCase(), longZero(IDS.router));
  assert.equal(p.amountIn, 26_000_000n);
  const [min, to] = iface.decodeFunctionData('unwrapWHBAR', calls[1]);
  assert.equal(min, minOutRaw); assert.equal(minOutRaw, 49_900_000n * 980_000n / 1_000_000n);
  assert.equal(to.toLowerCase(), longZero('0.0.5005'));
  const { SWAP_GAS } = await import('../src/options.mjs');
  assert.equal(Number(body.gas), SWAP_GAS.sell); // sells through this router use ~0.9M gas: a 450k limit would fail and still be billed
});

// Hedera side: the agent schedules (1 of 2 keys), the owner co-signs (2 of 2), every step goes to the HCS trail.
// Nothing here submits unless COSIGN_LIVE=1 (send guard); without it every transaction is built, frozen and signed
// offline so tests can assert its fields. Keys come from the env file in-process and are never printed or logged.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Client, PrivateKey, AccountId, Hbar, ContractExecuteTransaction, ContractId, ScheduleCreateTransaction,
  ScheduleSignTransaction, ScheduleDeleteTransaction, ScheduleInfoQuery, TransactionReceiptQuery,
  TopicMessageSubmitTransaction, Status, AccountAllowanceApproveTransaction, TokenId,
} from '@hiero-ledger/sdk';
import { Interface, AbiCoder } from 'ethers';
import { IDS, longZero, pathFor, DEC, ethCall } from './market.mjs';
import { autoSellCalldata } from './autonomy.mjs';

export const LIVE = process.env.COSIGN_LIVE === '1';

export function loadKeys(file = process.env.HEDERA_ENV_FILE || path.join(os.homedir(), 'agent/secrets/hedera_testnet.env')) {
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return {
    agent: PrivateKey.fromStringECDSA(env.HEDERA_TESTNET_KEY_A.replace(/^0x/, '')),
    owner: env.HEDERA_TESTNET_KEY_B ? PrivateKey.fromStringECDSA(env.HEDERA_TESTNET_KEY_B.replace(/^0x/, '')) : null,
    agentEvm: env.ADDR_A,
  };
}

export function makeClient(operatorId, agentKey) {
  const c = Client.forTestnet().setOperator(AccountId.fromString(operatorId), agentKey);
  c.setDefaultMaxTransactionFee(new Hbar(5));
  return c;
}

export async function submit(tx, client, label) {
  if (!LIVE) throw new Error(`send guard: ${label} not submitted (COSIGN_LIVE is not 1)`);
  let receipt, txId;
  try {
    const resp = await tx.execute(client);
    txId = resp.transactionId.toString();
    receipt = await resp.getReceipt(client);
  } catch (e) {
    // a timed-out attempt that reached a node makes the SDK retry fail with DUPLICATE_TRANSACTION: read its receipt
    if (!/DUPLICATE_TRANSACTION/.test(String(e?.message)) || !tx.transactionId) throw e;
    txId = tx.transactionId.toString();
    receipt = await new TransactionReceiptQuery().setTransactionId(tx.transactionId).execute(client);
  }
  if (receipt.status !== Status.Success) throw new Error(`${label}: ${receipt.status}`);
  return { receipt, txId };
}

const router = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function refundETH() payable',
  'function unwrapWHBAR(uint256 amountMinimum, address recipient) payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);

/** Calldata for HBAR -> token on SaucerSwap V2 (router wraps the HBAR sent as value). */
export function buyCalldata({ to, amountInRaw, minOutRaw, recipient, deadlineSec }) {
  const swap = router.encodeFunctionData('exactInput', [{ path: pathFor('HBAR', to), recipient, deadline: BigInt(deadlineSec), amountIn: amountInRaw, amountOutMinimum: minOutRaw }]);
  return router.encodeFunctionData('multicall', [[swap, router.encodeFunctionData('refundETH', [])]]);
}

/**
 * Calldata for token -> HBAR: swap into WHBAR held by the router, then unwrapWHBAR pays native HBAR to the treasury.
 * (unwrapWHBAR exists on the testnet router: read-only call OK; the Uniswap name unwrapWETH9 reverts, checked 12-03.)
 */
export function sellCalldata({ from, amountInRaw, minOutRaw, recipient, deadlineSec }) {
  const swap = router.encodeFunctionData('exactInput', [{ path: pathFor(from, 'HBAR'), recipient: longZero(IDS.router), deadline: BigInt(deadlineSec), amountIn: amountInRaw, amountOutMinimum: minOutRaw }]);
  return router.encodeFunctionData('multicall', [[swap, router.encodeFunctionData('unwrapWHBAR', [minOutRaw, recipient])]]);
}

/** Sells need an HTS allowance from the treasury to the router. Setup-time, signed by BOTH keys (the owner is present), capped. */
export async function approveRouterAllowance({ client, agentKey, ownerKey, treasury, token = 'SAUCE', amount }) {
  const raw = Math.round(amount * 10 ** DEC[token]);
  const tx = new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(TokenId.fromString(TOKEN_IDS[token]), AccountId.fromString(treasury), AccountId.fromString(IDS.router), raw)
    .freezeWith(client);
  await tx.sign(agentKey); await tx.sign(ownerKey);
  return submit(tx, client, 'router allowance');
}
const TOKEN_IDS = { SAUCE: IDS.sauce };

/** Sell (token -> HBAR) scheduled like a buy: treasury pays, agent signs 1 of 2, agent is admin. No HBAR value is sent. */
export async function buildScheduledSell({ client, agentKey, treasury, proposal, liveQuoteRaw, gas = 1_000_000, memo }) {
  if (proposal.to !== 'HBAR' || !TOKEN_IDS[proposal.from]) throw new Error('sell must be SAUCE -> HBAR');
  const amountInRaw = BigInt(Math.round(proposal.amount * 10 ** DEC[proposal.from]));
  const minOutRaw = (BigInt(liveQuoteRaw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
  const deadlineSec = Math.floor(Date.now() / 1000) + 24 * 3600;
  const inner = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(IDS.router)).setGas(gas)
    .setFunctionParameters(Buffer.from(sellCalldata({ from: proposal.from, amountInRaw, minOutRaw, recipient: longZero(treasury), deadlineSec }).slice(2), 'hex'));
  const tx = new ScheduleCreateTransaction()
    .setScheduledTransaction(inner).setPayerAccountId(AccountId.fromString(treasury))
    .setAdminKey(agentKey.publicKey).setScheduleMemo(String(memo || 'Cosign proposal').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return { tx, amountInRaw, minOutRaw, deadlineSec };
}

/** Either direction. */
export function buildScheduledSwap(args) { return args.proposal.from === 'HBAR' ? buildScheduledBuy(args) : buildScheduledSell(args); }

/**
 * Build the scheduled swap. Payer = treasury (2-of-2), so only both keys together can make it run.
 * Admin key = agent: the agent can withdraw its own proposal (ScheduleDelete) but never execute it.
 * Returns the frozen ScheduleCreateTransaction signed by the agent key.
 */
export async function buildScheduledBuy({ client, agentKey, treasury, proposal, liveQuoteRaw, gas = 1_400_000, memo }) {
  if (proposal.from !== 'HBAR') throw new Error('only HBAR -> token is wired in this build');
  const amountInRaw = BigInt(Math.round(proposal.amount * 10 ** DEC.HBAR));
  const minOutRaw = (BigInt(liveQuoteRaw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
  // the swap may wait for the owner for hours: the deadline matches the schedule's 24 h life
  const deadlineSec = Math.floor(Date.now() / 1000) + 24 * 3600;
  const inner = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(IDS.router)).setGas(gas)
    .setPayableAmount(Hbar.fromTinybars(amountInRaw.toString()))
    .setFunctionParameters(Buffer.from(buyCalldata({ to: proposal.to, amountInRaw, minOutRaw, recipient: longZero(treasury), deadlineSec }).slice(2), 'hex'));
  const tx = new ScheduleCreateTransaction()
    .setScheduledTransaction(inner).setPayerAccountId(AccountId.fromString(treasury))
    .setAdminKey(agentKey.publicKey).setScheduleMemo(String(memo || 'Cosign proposal').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return { tx, amountInRaw, minOutRaw, deadlineSec };
}

export async function scheduleBuy(args) {
  const { tx, minOutRaw } = await buildScheduledSwap(args);
  const { receipt, txId } = await submit(tx, args.client, 'schedule create');
  const info = await new ScheduleInfoQuery().setScheduleId(receipt.scheduleId).execute(args.client);
  if (info.executed) throw new Error('schedule executed on the agent key alone: threshold guard broken, stop');
  return { scheduleId: receipt.scheduleId.toString(), scheduledTxId: receipt.scheduledTransactionId?.toString(), tx: txId, minOutRaw: minOutRaw.toString() };
}

/** Owner co-sign. In the product the owner signs on their own device; in the demo the page calls this server-side. */
export async function cosign({ client, ownerKey, scheduleId, scheduledTxId }) {
  const tx = new ScheduleSignTransaction().setScheduleId(scheduleId).freezeWith(client);
  await tx.sign(ownerKey);
  const { txId } = await submit(tx, client, 'schedule sign');
  let swapStatus;
  try { swapStatus = (await new TransactionReceiptQuery().setTransactionId(scheduledTxId).execute(client)).status.toString(); }
  catch (e) { swapStatus = `receipt error: ${e.message}`; }
  return { tx: txId, swapStatus };
}

/** The agent withdraws its own schedule (ScheduleDelete, signed by the admin key = agent). `send` is for tests only. */
export async function withdraw({ client, agentKey, scheduleId, send = submit }) {
  const tx = new ScheduleDeleteTransaction().setScheduleId(scheduleId).freezeWith(client);
  await tx.sign(agentKey);
  return send(tx, client, 'schedule delete');
}

/** One HCS trail message. Max 1024 bytes per message on Hedera without chunking: keep records compact. */
export async function trail({ client, agentKey, topicId, type, body, send = submit }) {
  const at = new Date().toISOString();
  const msg = JSON.stringify({ v: 1, app: 'cosign', type, at, ...body });
  if (Buffer.byteLength(msg) > 1024) throw new Error(`trail message ${type} is ${Buffer.byteLength(msg)} bytes > 1024`);
  const tx = new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(msg).freezeWith(client);
  await tx.sign(agentKey);
  const { receipt, txId } = await send(tx, client, `trail ${type}`);
  return { seq: Number(receipt.topicSequenceNumber), tx: txId, type, at };
}

/**
 * Gas for the scheduled swap, from a read-only simulation (mirror contracts/call, estimate) sent from an account that holds HBAR.
 * Hedera charges at least 80% of the gas limit, so a tight limit matters: the spike's 1.4M limit cost the treasury ~2.4 HBAR.
 * The limit is capped at 450k from measured use (see below).
 */
export async function estimateBuyGas({ fromEvm, proposal, minOutRaw }) {
  const amountInRaw = BigInt(Math.round(proposal.amount * 10 ** DEC.HBAR));
  const data = buyCalldata({ to: proposal.to, amountInRaw, minOutRaw, recipient: fromEvm, deadlineSec: Math.floor(Date.now() / 1000) + 3600 });
  try {
    const r = await ethCall({ from: fromEvm, to: longZero(IDS.router), data, value: Number(amountInRaw), gas: 1_500_000, estimate: true });
    const est = Number(BigInt(r.result));
    // the mirror estimate is far above real use (12-03: estimate 1,024,874, used 197,003) and Hedera bills >= 80% of the limit,
    // so the limit is 450k (2.3x the measured use) unless the estimate is lower
    return { gas: Math.min(450_000, Math.ceil(est * 1.15)), estimate: est };
  } catch { return { gas: 450_000, estimate: null }; }
}

/**
 * Read-only dress rehearsal of the exact swap the schedule will run, from the treasury's own address (mirror contracts/call;
 * no key, nothing sent). Catches a missing allowance, a short balance or a revert before the owner is asked to co-sign.
 * Returns { ok, out (human units of proposal.to), out_raw, error }.
 */
export async function simulateSwap({ treasury, proposal, minOutRaw, fromEvm, autoSell = false }) {
  const amountInRaw = BigInt(Math.round(proposal.amount * 10 ** DEC[proposal.from]));
  const deadlineSec = Math.floor(Date.now() / 1000) + 3600;
  const buy = proposal.from === 'HBAR';
  // an autonomous sell (policy v3) is the agent's own SAUCE -> WHBAR swap paid to the agent: simulated from the agent's address, so a
  // missing float or router allowance refuses it here
  if (autoSell && (buy || !fromEvm)) return { ok: false, out: null, out_raw: null, error: 'an autonomous sell is simulated from the agent, SAUCE -> HBAR' };
  const data = buy ? buyCalldata({ to: proposal.to, amountInRaw, minOutRaw, recipient: longZero(treasury), deadlineSec })
    : autoSell ? autoSellCalldata({ amountInRaw, minOutRaw, recipient: fromEvm, deadlineSec })
    : sellCalldata({ from: proposal.from, amountInRaw, minOutRaw, recipient: longZero(treasury), deadlineSec });
  try {
    // from the treasury (a co-signed schedule runs as the treasury) or from the agent (autonomy tier: the agent sends, the treasury receives)
    const r = await ethCall({ from: fromEvm || longZero(treasury), to: longZero(IDS.router), data, gas: 1_500_000, ...(buy ? { value: Number(amountInRaw) } : {}) });
    const [results] = AbiCoder.defaultAbiCoder().decode(['bytes[]'], r.result);
    const raw = AbiCoder.defaultAbiCoder().decode(['uint256'], results[0])[0];
    return { ok: raw >= minOutRaw, out_raw: raw.toString(), out: Number(raw) / 10 ** DEC[proposal.to], error: raw >= minOutRaw ? null : 'simulated output below the minimum' };
  } catch (e) { return { ok: false, out: null, out_raw: null, error: String(e.message).slice(0, 160) }; }
}

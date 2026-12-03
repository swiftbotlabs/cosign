#!/usr/bin/env node
// Cosign spike: prove the riskiest path on Hedera testnet in one scripted run.
//   1. create a treasury account whose key is a 2-of-2 KeyList (agent key + owner key)
//   2. ScheduleCreate of a tiny HBAR -> SAUCE swap on SaucerSwap V2, signed by the agent key only
//   3. ScheduleSign with the owner key -> the swap executes
//   4. one HCS topic + messages describing the run
//   5. mirror-node read-backs of all of it
// --dry-run: builds, freezes and signs every transaction offline and simulates the quote and the swap through the
// mirror node (read-only). It never submits anything; a send guard throws if it tries (checked by a planted send).
// Keys are read in-process from ~/agent/secrets/hedera_testnet.env (or env vars) and are never printed.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first'); // this network's IPv6 route times out
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Client, PrivateKey, AccountId, KeyList, Hbar, AccountCreateTransaction, ContractExecuteTransaction, ContractId,
  ScheduleCreateTransaction, ScheduleSignTransaction, ScheduleInfoQuery, TransactionReceiptQuery, TransactionRecordQuery,
  TopicCreateTransaction, TopicMessageSubmitTransaction, AccountBalanceQuery, TokenId, Status,
} from '@hiero-ledger/sdk';
import { Interface, solidityPacked, AbiCoder } from 'ethers';

const DRY = process.argv.includes('--dry-run');
const REUSE = (process.argv.find((a) => a.startsWith('--treasury=')) || '').split('=')[1] || null; // reuse a treasury made by an earlier run
const MIRROR = 'https://testnet.mirrornode.hedera.com';
const IDS = {
  router: '0.0.1414040', quoter: '0.0.1390002', whbar: '0.0.15058', sauce: '0.0.1183558', fee: 3000,
};
const TREASURY_HBAR = 4;          // initial treasury balance
const SWAP_TINYBAR = 50_000_000n; // 0.5 HBAR into the swap
const SLIPPAGE = 0.03;
const GAS_FLOOR = 400_000;
const t0 = Date.now();
const out = { started: new Date().toISOString(), mode: DRY ? 'dry-run' : 'live', steps: [] };

const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);
function step(name, data) { out.steps.push({ name, at: new Date().toISOString(), ...data }); log(`OK  ${name}`, JSON.stringify(data)); }
function fail(name, err) {
  out.steps.push({ name, at: new Date().toISOString(), error: String(err?.message || err) });
  log(`FAIL ${name}:`, err?.message || err);
  save(); process.exit(1);
}
function save() {
  const f = path.join(path.dirname(new URL(import.meta.url).pathname), `run-${out.mode}-${out.started.replace(/[:.]/g, '')}.json`);
  fs.writeFileSync(f, JSON.stringify(out, null, 2)); log('summary written', f);
}

// ---- keys (never printed) ----
function loadEnv() {
  const f = process.env.HEDERA_ENV_FILE || path.join(os.homedir(), 'agent/secrets/hedera_testnet.env');
  const env = { ...process.env };
  if (fs.existsSync(f)) for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  for (const k of ['HEDERA_TESTNET_KEY_A', 'HEDERA_TESTNET_KEY_B', 'ADDR_A']) if (!env[k]) throw new Error(`missing ${k}`);
  return env;
}
const env = loadEnv();
const agentKey = PrivateKey.fromStringECDSA(env.HEDERA_TESTNET_KEY_A.replace(/^0x/, ''));
const ownerKey = PrivateKey.fromStringECDSA(env.HEDERA_TESTNET_KEY_B.replace(/^0x/, ''));

// ---- helpers ----
const longZero = (id) => '0x' + BigInt(id.split('.')[2]).toString(16).padStart(40, '0');
async function mirror(p, init) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(MIRROR + p, { ...init, signal: AbortSignal.timeout(20000) });
      const txt = await r.text();
      let body; try { body = JSON.parse(txt); } catch { body = txt; }
      return { status: r.status, body };
    } catch (e) { if (i === 3) throw e; await new Promise((s) => setTimeout(s, 1500 * (i + 1))); }
  }
}
async function mirrorUntil(p, ok, tries = 15) {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await mirror(p);
    if (last.status === 200 && ok(last.body)) return last.body;
    await new Promise((s) => setTimeout(s, 2000));
  }
  throw new Error(`mirror ${p} not ready: ${last?.status} ${JSON.stringify(last?.body).slice(0, 200)}`);
}
const ethCall = (body) => mirror('/api/v1/contracts/call', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ block: 'latest', ...body }),
});
let sends = 0;
async function send(tx, client, label) {
  if (DRY) throw new Error(`send guard: refused to submit ${label} in --dry-run`);
  sends++;
  let receipt, txId;
  try {
    const resp = await tx.execute(client);
    txId = resp.transactionId.toString();
    receipt = await resp.getReceipt(client);
  } catch (e) {
    // a timed-out first attempt that DID reach a node makes the SDK's retry fail with DUPLICATE_TRANSACTION:
    // the transaction exists, so read its receipt instead of failing (12-03 18:31Z: treasury was created this way)
    if (!/DUPLICATE_TRANSACTION/.test(String(e?.message)) || !tx.transactionId) throw e;
    txId = tx.transactionId.toString();
    log(`note: ${label} duplicate on retry; reading the receipt of ${txId}`);
    receipt = await new TransactionReceiptQuery().setTransactionId(tx.transactionId).execute(client);
  }
  if (receipt.status !== Status.Success) throw new Error(`${label} status ${receipt.status}`);
  return { receipt, txId };
}
const mirrorTxId = (txId) => { const [acct, ts] = txId.split('@'); return `${acct}-${ts.replace('.', '-')}`; };
// mirror ids are 0.0.x-sss-nnn; scheduled tx ids carry '?scheduled'
const plainTxId = (txId) => txId.replace(/\?scheduled.*/, '');

// ---- swap calldata (SaucerSwap V2 = Uniswap V3 style router with deadline) ----
const routerIface = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function refundETH() payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const quoterIface = new Interface([
  'function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)',
]);
const swapPath = solidityPacked(['address', 'uint24', 'address'], [longZero(IDS.whbar), IDS.fee, longZero(IDS.sauce)]);
function swapCalldata(recipient, minOut) {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const swap = routerIface.encodeFunctionData('exactInput', [{ path: swapPath, recipient, deadline, amountIn: SWAP_TINYBAR, amountOutMinimum: minOut }]);
  const refund = routerIface.encodeFunctionData('refundETH', []);
  return routerIface.encodeFunctionData('multicall', [[swap, refund]]);
}

async function main() {
  log(`Cosign spike (${out.mode}); sdk @hiero-ledger/sdk; mirror ${MIRROR}`);
  const acctA = (await mirrorUntil(`/api/v1/accounts/${env.ADDR_A}`, (b) => b.account)).account;
  const balA = (await mirrorUntil(`/api/v1/accounts/${acctA}`, (b) => b.balance)).balance.balance;
  step('agent account', { account: acctA, hbar: balA / 1e8, agent_pub: agentKey.publicKey.toStringRaw().slice(0, 12) + '…', owner_pub: ownerKey.publicKey.toStringRaw().slice(0, 12) + '…' });
  if (!DRY && balA < (REUSE ? 3 : TREASURY_HBAR + 3) * 1e8) fail('balance check', `account A has ${balA / 1e8} HBAR, need ${TREASURY_HBAR + 3}`);

  const client = Client.forTestnet().setOperator(AccountId.fromString(acctA), agentKey);
  client.setDefaultMaxTransactionFee(new Hbar(5));

  // send-guard positive control: in dry-run a send must be refused
  if (DRY) {
    try { await send(new TopicCreateTransaction(), client, 'planted control'); fail('send guard', 'planted send was NOT blocked'); }
    catch (e) { if (!/send guard/.test(e.message)) fail('send guard', e); step('send guard', { planted_send_blocked: true }); }
  }

  // live quote (read-only)
  const q = await ethCall({ to: longZero(IDS.quoter), data: quoterIface.encodeFunctionData('quoteExactInput', [swapPath, SWAP_TINYBAR]), estimate: false });
  if (q.status !== 200 || !q.body?.result) fail('quote', `mirror contracts/call ${q.status} ${JSON.stringify(q.body).slice(0, 300)}`);
  const quotedOut = quoterIface.decodeFunctionResult('quoteExactInput', q.body.result).amountOut;
  const minOut = (quotedOut * BigInt(Math.round((1 - SLIPPAGE) * 1e6))) / 1_000_000n;
  step('quote', { hbar_in: Number(SWAP_TINYBAR) / 1e8, sauce_out_raw: quotedOut.toString(), sauce_out: Number(quotedOut) / 1e6, min_out_raw: minOut.toString() });

  // simulate the swap from account A (read-only) to prove the calldata before anything is sent
  const simData = swapCalldata(env.ADDR_A, minOut);
  const sim = await ethCall({ from: env.ADDR_A, to: longZero(IDS.router), data: simData, value: Number(SWAP_TINYBAR), gas: 1_500_000, estimate: false });
  if (sim.status !== 200) fail('swap simulation', `${sim.status} ${JSON.stringify(sim.body).slice(0, 400)}`);
  const [simResults] = AbiCoder.defaultAbiCoder().decode(['bytes[]'], sim.body.result);
  const simOut = AbiCoder.defaultAbiCoder().decode(['uint256'], simResults[0])[0];
  const est = await ethCall({ from: env.ADDR_A, to: longZero(IDS.router), data: simData, value: Number(SWAP_TINYBAR), gas: 1_500_000, estimate: true });
  const gasEst = est.status === 200 && est.body?.result ? Number(BigInt(est.body.result)) : null;
  const gas = Math.max(GAS_FLOOR, Math.ceil((gasEst || 600_000) * 1.4));
  step('swap simulation', { simulated_sauce_out_raw: simOut.toString(), gas_estimate: gasEst, gas_limit: gas });

  // 1. treasury: 2-of-2 threshold key
  const threshold = new KeyList([agentKey.publicKey, ownerKey.publicKey], 2);
  const createTreasury = new AccountCreateTransaction()
    .setKeyWithoutAlias(threshold)
    .setInitialBalance(new Hbar(TREASURY_HBAR))
    .setMaxAutomaticTokenAssociations(10)
    .setAccountMemo('Cosign treasury (2 of 2: agent + owner)');
  let treasury;
  if (DRY) {
    createTreasury.freezeWith(client); await createTreasury.sign(agentKey);
    if (createTreasury.key?.threshold !== 2 || createTreasury.key?.toArray().length !== 2) fail('treasury build', 'threshold key not 2-of-2');
    treasury = AccountId.fromString('0.0.9999999'); // placeholder for offline building only
    step('1 treasury (built, not sent)', { threshold: '2 of 2', initial_hbar: TREASURY_HBAR, bytes: createTreasury.toBytes().length });
  } else if (REUSE) {
    const acct = await mirrorUntil(`/api/v1/accounts/${REUSE}`, (b) => b.account && b.key);
    const k = acct.key?.key || '';
    const ok = acct.key?._type === 'ProtobufEncoded' && k.startsWith('2a') && k.includes('0802') && k.includes(agentKey.publicKey.toStringRaw()) && k.includes(ownerKey.publicKey.toStringRaw());
    if (!ok) fail('1 treasury (reuse)', `${REUSE} key is not the agent+owner KeyList`);
    treasury = AccountId.fromString(REUSE);
    step('1 treasury (reused)', { account: REUSE, hbar: acct.balance.balance / 1e8, key: 'KeyList with agent + owner keys', hashscan: `https://hashscan.io/testnet/account/${REUSE}` });
  } else {
    const r = await send(createTreasury, client, 'treasury create').catch((e) => fail('1 treasury', e));
    treasury = r.receipt.accountId;
    step('1 treasury', { account: treasury.toString(), tx: r.txId, hashscan: `https://hashscan.io/testnet/account/${treasury}` });
  }

  // 2. scheduled swap, payer = treasury, signed by the agent key only
  const inner = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(IDS.router))
    .setGas(gas)
    .setPayableAmount(Hbar.fromTinybars(SWAP_TINYBAR.toString()))
    .setFunctionParameters(Buffer.from(swapCalldata(longZero(treasury.toString()), minOut).slice(2), 'hex'));
  const schedule = new ScheduleCreateTransaction()
    .setScheduledTransaction(inner)
    .setPayerAccountId(treasury)
    .setAdminKey(agentKey.publicKey) // the agent can withdraw its own proposal (ScheduleDelete), never execute it
    .setScheduleMemo('Cosign spike: swap 0.5 HBAR -> SAUCE, needs owner co-sign');
  let scheduleId, scheduledTxId;
  if (DRY) {
    schedule.freezeWith(client); await schedule.sign(agentKey);
    step('2 schedule (built, not sent)', { payer: treasury.toString(), contract: IDS.router, payable_tinybar: SWAP_TINYBAR.toString(), gas, bytes: schedule.toBytes().length });
  } else {
    const r = await send(schedule, client, 'schedule create').catch((e) => fail('2 schedule', e));
    scheduleId = r.receipt.scheduleId; scheduledTxId = r.receipt.scheduledTransactionId?.toString();
    const info = await new ScheduleInfoQuery().setScheduleId(scheduleId).execute(client);
    const executed = !!info.executed;
    step('2 schedule', { schedule: scheduleId.toString(), tx: r.txId, scheduled_tx: scheduledTxId, executed_before_owner: executed, signers: info.signers?.toArray?.().length });
    if (executed) fail('2 schedule', 'swap executed with the agent key alone: the 2-of-2 guard did not hold');
  }

  // 3. owner co-sign -> executes
  const cosign = new ScheduleSignTransaction();
  if (DRY) {
    cosign.setScheduleId('0.0.9999998').freezeWith(client); await cosign.sign(ownerKey);
    step('3 owner co-sign (built, not sent)', { bytes: cosign.toBytes().length });
  } else {
    cosign.setScheduleId(scheduleId).freezeWith(client); await cosign.sign(ownerKey);
    const r = await send(cosign, client, 'schedule sign').catch((e) => fail('3 owner co-sign', e));
    let innerStatus;
    try {
      const rec = await new TransactionReceiptQuery().setTransactionId(r.receipt.scheduledTransactionId || scheduledTxId).execute(client);
      innerStatus = rec.status.toString();
    } catch (e) { innerStatus = `receipt error: ${e.message}`; }
    step('3 owner co-sign', { tx: r.txId, swap_status: innerStatus });
    if (innerStatus !== 'SUCCESS') fail('3 swap execution', `inner swap status ${innerStatus}`);
  }

  // 4. HCS trail
  const topic = new TopicCreateTransaction().setSubmitKey(agentKey.publicKey).setTopicMemo('Cosign trail (spike)');
  const message = JSON.stringify({ v: 1, type: 'spike', treasury: treasury.toString(), threshold: '2of2', schedule: scheduleId?.toString() || null, swap: { hbar_in: Number(SWAP_TINYBAR) / 1e8, quoted_out_raw: quotedOut.toString(), min_out_raw: minOut.toString() } });
  let topicId;
  if (DRY) {
    topic.freezeWith(client);
    const m = new TopicMessageSubmitTransaction().setTopicId('0.0.9999997').setMessage(message).freezeWith(client); await m.sign(agentKey);
    step('4 HCS (built, not sent)', { message_bytes: message.length });
  } else {
    const r = await send(topic, client, 'topic create').catch((e) => fail('4 HCS topic', e));
    topicId = r.receipt.topicId;
    const m = new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(message).freezeWith(client);
    await m.sign(agentKey);
    const r2 = await send(m, client, 'topic message').catch((e) => fail('4 HCS message', e));
    step('4 HCS', { topic: topicId.toString(), seq: r2.receipt.topicSequenceNumber?.toString(), tx: r2.txId });
  }

  // 5. mirror read-backs
  if (!DRY) {
    const acct = await mirrorUntil(`/api/v1/accounts/${treasury}`, (b) => b.account && b.key);
    const sauce = (acct.balance?.tokens || []).find((t) => t.token_id === IDS.sauce);
    const sched = await mirrorUntil(`/api/v1/schedules/${scheduleId}`, (b) => b.executed_timestamp);
    const swapTx = await mirrorUntil(`/api/v1/transactions/${mirrorTxId(plainTxId(scheduledTxId))}?scheduled=true`, (b) => b.transactions?.length);
    const msgs = await mirrorUntil(`/api/v1/topics/${topicId}/messages`, (b) => b.messages?.length);
    step('5 mirror read-back', {
      treasury_key_type: acct.key?._type, treasury_hbar: acct.balance?.balance / 1e8, sauce_raw: sauce?.balance ?? null,
      schedule_executed: sched.executed_timestamp, schedule_signatures: sched.signatures?.length,
      swap_result: swapTx.transactions[0]?.result, topic_messages: msgs.messages.length,
      hashscan_schedule: `https://hashscan.io/testnet/schedule/${scheduleId}`, hashscan_topic: `https://hashscan.io/testnet/topic/${topicId}`,
    });
    const balAfter = (await mirror(`/api/v1/accounts/${acctA}`)).body?.balance?.balance;
    step('spend', { account_a_hbar_before: balA / 1e8, account_a_hbar_after: balAfter / 1e8, spent: (balA - balAfter) / 1e8, sends });
    if (!sauce || BigInt(sauce.balance) < minOut) fail('5 result check', `treasury SAUCE ${sauce?.balance} < min ${minOut}`);
  }
  out.result = DRY ? 'DRY-RUN PASS (nothing sent)' : 'PASS';
  log(out.result); save(); client.close();
}
main().catch((e) => fail('unexpected', e));

#!/usr/bin/env node
// Cosign agent CLI. Every command is safe to run without COSIGN_LIVE=1: it then builds and signs offline and sends nothing.
//   setup                 create the 2-of-2 treasury and the HCS trail topic, publish the policy hash   (live)
//   propose               market -> model -> live quote -> policy guard -> HCS proposal -> ScheduleCreate (agent signs)
//   approve <id>          owner co-sign (ScheduleSign) -> swap runs -> reconcile against the mirror node -> HCS
//   reject <id>           agent withdraws the schedule (admin key) -> HCS
//   recheck <id>          re-read the ledger for an executed proposal, correct its reconciliation, lift its pause if now ok
//   allow <sauce>         owner + agent sign a capped SAUCE allowance to the router (needed for sells)
//   deposit <hbar> [--from customer]  pay HBAR into the treasury: from the operating account (default), or from the separate customer
//                         account (its own key signs, it pays the fee); the trail names the payer account. Nothing leaves the treasury.
//   refund <hbar>         the treasury pays the customer back (2-of-2: owner + agent sign; a plain outflow, no allowance used) (live)
//   customer-setup <hbar> create the customer account (new key -> ~/agent/secrets/hedera_customer.env mode 600; funded by the operator)
//   resume                owner lifts a pause (after a failed reconciliation)
//   policy v1|v2          owner switches the policy: owner key signs the new hash, the agent posts it on the trail (live)
//   grant-tier <hbar>     treasury grants the agent an HBAR allowance for the autonomy tier (both keys sign; 0 revokes) (live)
//   grant-tier-sauce <s>  policy v3: treasury grants the agent a SAUCE allowance for autonomous sells (both keys sign; 0 revokes) (live)
//   sell-setup            policy v3: the agent associates SAUCE + WHBAR and lets the router spend its own SAUCE float (agent key only) (live)
//   float <hbar>          policy v3: the agent buys its own SAUCE float with its own HBAR (recipient: the agent; the treasury is not involved) (live)
//   finish-auto <id>      finish an autonomous move interrupted between its swap and the reimbursement (reads the ledger first)
//   risk-register         post the risk agent's account, topic and public key on the trail (after checking them on the ledger) (live)
//   signals               print the v2 inputs: pool trend/volatility, HBAR/USD, headlines, risk agent signal, allowance, fees (read-only)
//   status                print state
// The hourly loop (scripts/loop.mjs) imports doPropose, expireStale and the state helpers from here.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AccountCreateTransaction, KeyList, Hbar, TopicCreateTransaction, TransactionId } from '@hiero-ledger/sdk';
import { snapshot, quote, MIRROR, getJson, DEC, gasPriceTinybar } from './market.mjs';
import { propose, compactSkipped } from './brain.mjs';
import { checkProposal, policyHash } from './policy.mjs';
import { planOptions, trailSummary, trailType, SWAP_GAS } from './options.mjs';
import { LIVE, loadKeys, makeClient, submit, buildScheduledSwap, scheduleBuy, cosign, withdraw, trail, estimateBuyGas, approveRouterAllowance, simulateSwap } from './hedera.mjs';
import { TransferTransaction } from '@hiero-ledger/sdk';
import { compare, receivedInTx } from './reconcile.mjs';
import { fileURLToPath } from 'node:url';
import { readSignals, signalsCompact } from './signals.mjs';
import { planOptionsV2, differsFromBand, overrideBody } from './judgment.mjs';
import { buyGasLimit } from './fees.mjs';
import { readAllowance, buildAutonomousBuy, buildReimburse, buildAllowanceGrant, estimateAutonomousGas, settleTx, findRepayments, repayMemo,
  buildAutonomousSell, buildProceedsPayment, buildSauceReimburse, buildSauceAllowanceGrant, buildAgentSellSetup, readSauceAllowance, readAgentFloat,
  proceedsMemo, proceedsIn, sauceRepaymentsIn, scanTreasury, sendOnceCore, proceedsThenRepay } from './autonomy.mjs';
import { readRiskSignal, riskPaymentMemo, RISK_PRICE_HBAR, RISK_VALID_MIN } from './risk.mjs';
import { fetchSignalX402, checkSignalMsg, buildX402Transfer } from './x402.mjs';
import { fetchSignalX402v2, cosignHederaSigner, checkSettledV2, mirrorIdV2 } from './x402v2.mjs';
import { readCustomerSecret, buildCustomerDeposit, createCustomer, customerClient, buildTreasuryPayment, MAX_REFUND_HBAR } from './customer.mjs';

const ROOT = new URL('../', import.meta.url);
// COSIGN_DATA_DIR: keep a rehearsal's state and records apart from the real ones (default: data/ in the repo)
const DATA = process.env.COSIGN_DATA_DIR ? pathToFileURL(path.resolve(process.env.COSIGN_DATA_DIR) + '/') : new URL('data/', ROOT);
const PROPS = new URL('proposals/', DATA);
fs.mkdirSync(PROPS, { recursive: true });
const STATE = new URL('state.json', DATA);
export const readState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE)) : { history: [], paused: null });
// The policy in force: policy.json (v1) unless the owner switched to v2 (`policy v2`, which posts the owner-signed hash on the trail and
// records policy_file in state.json). COSIGN_POLICY overrides it for dry runs only.
export const POLICY_FILES = ['policy.json', 'policy-v2.json', 'policy-v3.json'];
const policyFile = (() => {
  const f = process.env.COSIGN_POLICY || readState().policy_file || 'policy.json';
  if (!POLICY_FILES.includes(f)) throw new Error(`unknown policy file ${String(f).slice(0, 40)}`);
  if (process.env.COSIGN_POLICY && process.env.COSIGN_POLICY !== (readState().policy_file || 'policy.json') && process.env.COSIGN_LIVE === '1')
    throw new Error('COSIGN_POLICY differs from the policy on the trail: switch with `policy v2` (live), or run dry');
  return f;
})();
const policy = JSON.parse(fs.readFileSync(new URL(policyFile, ROOT)));
const policy_hash = policyHash(policy);
export const policyInForce = () => ({ file: policyFile, policy, hash: policy_hash });
export const writeState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
export const recFile = (id) => { if (!/^p-[a-z0-9-]{1,40}$/.test(id)) throw new Error('bad id'); return new URL(`${id}.json`, PROPS); };
export const save = (rec) => fs.writeFileSync(recFile(rec.id), JSON.stringify(rec, null, 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const hashscan = (kind, id) => `https://hashscan.io/testnet/${kind}/${id}`;

export const keys = loadKeys();
export async function operator() {
  const a = await getJson(`${MIRROR}/api/v1/accounts/${keys.agentEvm}`);
  return a.account;
}

function offlineProposal(plan) {
  const o = plan.options.find((x) => x.precheck === 'pass');
  const base = { reasons: [], policy_rules_cited: ['R9'], max_slippage: 0.01, policy_hash };
  if (!o) return { model: 'offline stand-in (no model)', proposal: { ...base, action: 'hold', from: 'HBAR', to: 'HBAR', amount: 0, expected_out: 0, max_slippage: 0, reasons: [`SAUCE is ${plan.share_now_pct}% of the treasury and no option passes the policy.`] } };
  return { model: 'offline stand-in (no model)', proposal: { ...base, action: 'swap', from: o.from, to: o.to, amount: o.amount, expected_out: o.expected_out,
    reasons: [`SAUCE is ${plan.share_now_pct}% of the treasury; option ${o.id} moves it to ${o.sauce_share_after_pct}%.`] } };
}

export async function treasuryBalances(treasury) {
  const a = await getJson(`${MIRROR}/api/v1/accounts/${treasury}`);
  const sauce = (a.balance.tokens || []).find((t) => t.token_id === '0.0.1183558');
  return { hbar: a.balance.balance / 1e8, sauce: sauce ? Number(sauce.balance) / 1e6 : 0 };
}

async function setup(client) {
  const s = readState();
  if (s.treasury) { log('already set up', s.treasury, s.topic); return; }
  const reuse = (process.argv.find((a) => a.startsWith('--treasury=')) || '').split('=')[1];
  if (reuse) {
    // reuse a treasury made earlier (the spike's): its key must be the 2-of-2 KeyList of exactly these two keys
    const a = await getJson(`${MIRROR}/api/v1/accounts/${reuse}`);
    const k = a.key?.key || '';
    if (!(a.key?._type === 'ProtobufEncoded' && k.startsWith('2a') && k.includes('0802') && k.includes(keys.agent.publicKey.toStringRaw()) && k.includes(keys.owner.publicKey.toStringRaw())))
      throw new Error(`${reuse} is not the agent+owner 2-of-2 treasury`);
    const topic = await submit(new TopicCreateTransaction().setSubmitKey(keys.agent.publicKey).setTopicMemo('Cosign trail'), client, 'topic create');
    Object.assign(s, { treasury: reuse, topic: topic.receipt.topicId.toString(), created_at: new Date().toISOString() });
    const fund = Number((process.argv.find((x) => x.startsWith('--fund=')) || '').split('=')[1] || 0);
    if (fund > 0 && fund <= 10) {
      const op = client.operatorAccountId.toString();
      const t = await submit(new TransferTransaction().addHbarTransfer(op, new Hbar(-fund)).addHbarTransfer(reuse, new Hbar(fund)), client, 'fund treasury');
      log('funded treasury with', fund, 'HBAR', t.txId);
    }
    writeState(s);
    const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'policy', body: { treasury: s.treasury, threshold: '2of2', policy_hash, policy: policy.name, rules: policy.rules.map((r) => r.id) } });
    log('treasury (reused)', s.treasury, hashscan('account', s.treasury)); log('topic', s.topic, hashscan('topic', s.topic), 'policy seq', m.seq);
    return;
  }
  const tx = new AccountCreateTransaction().setKeyWithoutAlias(new KeyList([keys.agent.publicKey, keys.owner.publicKey], 2))
    .setInitialBalance(new Hbar(Number(process.env.TREASURY_HBAR || 6))).setMaxAutomaticTokenAssociations(10)
    .setAccountMemo('Cosign treasury (2 of 2: agent + owner)');
  const t = await submit(tx, client, 'treasury create');
  const topic = await submit(new TopicCreateTransaction().setSubmitKey(keys.agent.publicKey).setTopicMemo('Cosign trail'), client, 'topic create');
  Object.assign(s, { treasury: t.receipt.accountId.toString(), topic: topic.receipt.topicId.toString(), created_at: new Date().toISOString() });
  writeState(s);
  const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'policy', body: { treasury: s.treasury, threshold: '2of2', policy_hash, policy: policy.name, rules: policy.rules.map((r) => r.id) } });
  log('treasury', s.treasury, hashscan('account', s.treasury)); log('topic', s.topic, hashscan('topic', s.topic), 'policy seq', m.seq);
}

/**
 * One decision. opts.noSchedule: a reason why no schedule may be created this time (the loop's daily cap or a low operator
 * balance); a passing swap is then recorded and posted as a proposal that was not scheduled. opts.by: 'loop' | undefined (CLI).
 */
export async function doPropose(client, opts = {}) {
  if (policy.version === 2) return doProposeV2(client, opts);
  const s = readState();
  if (s.paused) throw new Error(`agent is paused since ${s.paused.at}: ${s.paused.reason}. Owner must run "resume".`);
  const treasuryId = s.treasury || '0.0.9999999';
  const market = await snapshot();
  const bal = s.treasury ? await treasuryBalances(s.treasury) : { hbar: Number(process.env.TREASURY_HBAR || 6), sauce: 0 };
  const sv = bal.sauce / market.sauce_per_hbar;
  const treasury = { ...bal, value_in_hbar: +(bal.hbar + sv).toFixed(6), sauce_share_pct: +((sv / (bal.hbar + sv)) * 100).toFixed(2), hbar_to_swap_for_target: +(policy.target.sauce_share * (bal.hbar + sv) - sv).toFixed(6) };
  const history = s.history.filter((h) => h.at > Date.now() - 24 * 3600e3);
  // candidate moves with a live quote for each exact amount, pre-checked by the guard: the model chooses, code does the sums
  const plan = await planOptions({ policy, policy_hash, treasury: bal, sauce_per_hbar: market.sauce_per_hbar, history, quoteFn: quote, gasPriceTinybar: await gasPriceTinybar() });
  log('options', plan.direction, JSON.stringify(plan.options.map((o) => [o.id, o.amount, o.expected_out, o.precheck])));
  // COSIGN_MODEL=offline: a rule-based stand-in (takes the first option that pre-checks, else holds) to rehearse the pipeline
  // without a model key. Dry runs only, and the record says so; a live run always asks the model.
  if (process.env.COSIGN_MODEL === 'offline' && LIVE) throw new Error('COSIGN_MODEL=offline is for dry runs only');
  const { proposal, model, skipped } = process.env.COSIGN_MODEL === 'offline' ? offlineProposal(plan) : await propose({ policy, policy_hash, market, treasury, plan, history: history.map((h) => ({ minutes_ago: Math.round((Date.now() - h.at) / 60e3), hbar_value: h.hbar_value })) });
  let q = { out: 0, hbar_value_of_in: 0, out_raw: '0' };
  const pairs = [['HBAR', 'SAUCE'], ['SAUCE', 'HBAR']];
  const okShape = proposal && proposal.action === 'swap' && pairs.some(([a, b]) => proposal.from === a && proposal.to === b) && typeof proposal.amount === 'number' && proposal.amount > 0 && proposal.amount <= 100000;
  if (okShape) {
    const l = await quote(proposal.from, proposal.to, proposal.amount);
    q = { out: l.out, hbar_value_of_in: proposal.from === 'HBAR' ? proposal.amount : l.out, out_raw: l.out_raw.toString() };
  }
  const guard = checkProposal(proposal, { policy, quote: q, treasury_hbar: bal.hbar, treasury_sauce: bal.sauce, sauce_per_hbar: market.sauce_per_hbar, history });
  if (guard.ok && proposal.action === 'swap' && !okShape) guard.ok = false, guard.violations.push({ rule: 'R1', msg: 'pair or amount not supported' });
  if (guard.ok && proposal.action === 'swap' && proposal.from === 'SAUCE' && !s.allowance_sauce) guard.ok = false, guard.violations.push({ rule: 'R1', msg: 'no router allowance for SAUCE yet (owner runs allow)' });
  // dress rehearsal: the exact swap, simulated read-only from the treasury's address; a revert or a short output refuses (fail closed)
  let simulation = null;
  if (guard.ok && proposal.action === 'swap' && s.treasury) {
    const minOutRaw = (BigInt(q.out_raw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
    simulation = await simulateSwap({ treasury: s.treasury, proposal, minOutRaw });
    log('simulation', JSON.stringify(simulation));
    if (!simulation.ok) guard.ok = false, guard.violations.push({ rule: 'SIM', msg: `simulated swap failed: ${simulation.error}` });
  }
  const option = plan.options.find((o) => o.from === proposal?.from && o.amount === proposal?.amount)?.id || null;
  const blocked = guard.ok && proposal.action === 'swap' && opts.noSchedule ? String(opts.noSchedule).slice(0, 80) : null;
  const rec = { id: `p-${Date.now()}`, created_at: new Date().toISOString(), by: opts.by || 'cli', not_scheduled: blocked, status: guard.ok ? (proposal.action === 'hold' ? 'hold' : blocked ? 'not_scheduled' : 'awaiting_owner') : 'refused_by_guard', model, model_skipped: compactSkipped(skipped), market, treasury, options: plan, policy: { name: policy.name, hash: policy_hash, rules: policy.rules, limits: policy.limits, target: policy.target }, proposal, chosen_option: option, live_quote: { out: q.out, hbar_value_of_in: q.hbar_value_of_in }, simulation, guard, schedule: null, trail: [], treasury_id: s.treasury || null, topic: s.topic || null };
  save(rec); log('proposal', rec.id, rec.status, JSON.stringify(guard.violations));
  const summary = trailSummary(rec);
  if (!LIVE) {
    if (guard.ok && proposal.action === 'swap' && !blocked) { const { tx } = await buildScheduledSwap({ client, agentKey: keys.agent, treasury: treasuryId, proposal, liveQuoteRaw: q.out_raw }); log('dry: schedule built offline,', tx.toBytes().length, 'bytes; nothing sent'); }
    return rec;
  }
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: trailType(rec), body: summary }));
  if (guard.ok && proposal.action === 'swap' && !blocked) {
    const minOutRaw = (BigInt(q.out_raw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
    const g = proposal.from === 'HBAR' ? await estimateBuyGas({ fromEvm: keys.agentEvm, proposal, minOutRaw }) : { gas: SWAP_GAS.sell, estimate: null };
    log('gas', g.gas, 'estimate', g.estimate);
    const sch = await scheduleBuy({ client, agentKey: keys.agent, treasury: s.treasury, proposal, liveQuoteRaw: q.out_raw, gas: g.gas, memo: `Cosign ${rec.id}: ${proposal.amount} ${proposal.from} -> ${proposal.to}` });
    rec.schedule = { id: sch.scheduleId, scheduled_tx: sch.scheduledTxId, tx: sch.tx, min_out_raw: sch.minOutRaw, hashscan: hashscan('schedule', sch.scheduleId) };
    rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'scheduled', body: { id: rec.id, schedule: sch.scheduleId, signed_by: 'agent (1 of 2)' } }));
    log('scheduled', sch.scheduleId, rec.schedule.hashscan, '-> waiting for the owner');
  }
  save(rec); return rec;
}

// ---------------- policy v2: signals, judgment, fee rule, autonomy tier, paid risk signal ----------------

const RISK_FILE = new URL('risk.json', DATA);
/** The risk agent's public coordinates (written by scripts/risk-agent.mjs create; no secrets in it). */
export function readRiskCfg() {
  try {
    const r = JSON.parse(fs.readFileSync(RISK_FILE, 'utf8'));
    return /^0\.0\.\d+$/.test(r.account) && /^0\.0\.\d+$/.test(r.topic) && /^0[23][0-9a-f]{64}$/.test(r.public_key) ? r : null;
  } catch { return null; }
}

/** COSIGN_MODEL=offline under v2: the plain band rule itself (dry runs only), so the pipeline can be rehearsed without a model key. */
function offlineProposalV2(plan) {
  const b = plan.band_rule || {}; const o = b.option_id ? plan.options.find((x) => x.id === b.option_id) : null;
  const base = { policy_rules_cited: ['R9', 'R10'], max_slippage: 0.01, policy_hash, signals_used: ['band', 'fees'] };
  const model = 'offline stand-in (band rule, no model)';
  if (!o) return { model, proposal: { ...base, action: 'hold', from: 'HBAR', to: 'HBAR', amount: 0, expected_out: 0, max_slippage: 0, option_id: null, decision: plan.in_band ? 'hold' : 'hold_out_of_band', reasons: [`Band rule: ${b.why || 'hold'}.`] } };
  return { model, proposal: { ...base, action: 'swap', from: o.from, to: o.to, amount: o.amount, expected_out: o.expected_out, option_id: o.id, decision: o.kind, reasons: [`Band rule: SAUCE is ${plan.share_now_pct}%; option ${o.id} moves it to ${o.sauce_share_after_pct}%.`] } };
}

/**
 * The risk agent's signal over HTTP behind its x402-style paywall (COSIGN_RISK_URL, scripts/risk-server.mjs): GET -> 402 -> one payment
 * whose memo binds the server's nonce -> X-PAYMENT -> the signed signal, checked against the registered key and against the risk topic.
 * That one transfer is also the per-signal payment (never a second one). Pays only when LIVE and `pay` (a decision); otherwise it reads
 * the 402 and pays nothing. If the HTTP path fails, the signal is read from the risk topic as before (a payment already made is cited).
 */
async function readRiskX402({ client, agentId, pay }) {
  const cfg = readRiskCfg(); if (!cfg) return { ok: false, why: 'no risk agent configured' };
  const url = process.env.COSIGN_RISK_URL;
  const payFn = LIVE && pay ? async ({ payTo, amountTinybar, memo, topicSeq }) => {
    if (payTo !== cfg.account || amountTinybar !== Math.round(RISK_PRICE_HBAR * 1e8)) throw new Error('payment outside the registered risk agent and price');
    const tx = buildX402Transfer({ client, payer: agentId, payTo, amountTinybar, memo });
    const txId = tx.transactionId.toString();
    const st = readState(); st.risk_paid = [...(st.risk_paid || []), topicSeq].slice(-500); writeState(st); // marked BEFORE sending: never paid twice
    try { await submit(tx, client, 'x402 risk payment'); }
    catch (e) {
      const r = await settleTx(txId, { waitMs: 60_000 });
      if (!(r.state === 'done' && r.result === 'SUCCESS')) throw new Error(`${String(e.message).slice(0, 60)} -> ledger: ${r.state} ${r.result || ''}`);
    }
    return txId;
  } : null;
  const topicMsg = async (seq) => checkSignalMsg(await getJson(`${MIRROR}/api/v1/topics/${cfg.topic}/messages/${Number(seq)}`, undefined, 3).catch(() => null), cfg, Date.now(), RISK_VALID_MIN + 10);
  const onLedger = async (seq, body) => { const c = await topicMsg(seq); return c.ok && c.body.sig === body?.sig; };
  // before paying: the signal the server names is the newest verified, fresh signal on the risk topic (the same check the topic path uses)
  const beforePay = async (seq) => {
    const t = await readRiskSignal(cfg);
    if (!t.ok) return { ok: false, why: t.why };
    return t.seq === seq ? { ok: true } : { ok: false, why: `server sells #${seq}, the newest verified signal is #${t.seq}` };
  };
  const alreadyPaid = (k) => (readState().risk_paid || []).includes(k);
  // COSIGN_X402=2: standard x402 v2 (exact, hedera:testnet) settled by the server's facilitator; the agent key signs one transfer, the
  // facilitator's fee payer submits it. The ledger read (settledV2) is what proves a payment, never the server's receipt alone.
  const r = process.env.COSIGN_X402 === '2'
    ? await fetchSignalX402v2({ url, cfg, alreadyPaid, onLedger, beforePay, log, settled: settledV2,
      signer: LIVE && pay ? cosignHederaSigner({ accountId: agentId, privateKey: keys.agent, client }) : null,
      markPaid: (topicSeq) => { const st = readState(); st.risk_paid = [...(st.risk_paid || []), topicSeq].slice(-500); writeState(st); } })
    : await fetchSignalX402({ url, cfg, pay: payFn, payer: agentId, alreadyPaid, onLedger, beforePay, log });
  async function settledV2(txId) {
    for (let i = 0; i < 10; i++) { // the mirror node trails consensus by a few seconds
      const b = await getJson(`${MIRROR}/api/v1/transactions/${mirrorIdV2(txId)}`, undefined, 2).catch(() => null);
      if (b?.transactions?.length) return checkSettledV2(b, { payer: agentId, payTo: cfg.account, feePayer: txId.split('@')[0] });
      await new Promise((ok) => setTimeout(ok, 3000));
    }
    return { ok: false, why: 'payment not on the mirror node after 30 s' };
  }
  if (r.ok) { log('x402: signal', r.x402.topicSeq, 'paid', r.x402.tx, 'and delivered'); return r; }
  log('x402:', r.why);
  if (r.paid) {
    // paid but not delivered: use the signal that was paid for, read from the risk topic. Never a second payment in this decision.
    const seq = Number(r.paid.topicSeq.split('#')[1]); const c = await topicMsg(seq);
    if (c.ok) return { ok: true, regime: c.body.regime, score: c.body.score, basis: c.body.basis, seq, ts: c.ts, age_min: c.age_min, topic: cfg.topic, account: cfg.account,
      x402: { ...r.paid, url, delivered: false, why: String(r.why).slice(0, 120) } };
    return { ok: false, why: `paid for ${r.paid.topicSeq} (${r.paid.tx}) but it cannot be verified on the topic: ${c.why}`, x402_unverified: r.paid };
  }
  const t = await readRiskSignal(cfg); // the signal is public on the risk topic too
  return { ...t, ...(r.requirements ? { x402_probe: { ...r.requirements, note: String(r.why).slice(0, 80) } } : {}) };
}

/** Everything the v2 decision reads, read-only unless `pay` (a live decision paying for the risk signal over x402). */
export async function readV2Inputs({ agentId, treasuryId, market, client, pay = false }) {
  const [signals, risk, allowance, gasPrice, est, allowance_sauce] = await Promise.all([
    readSignals({ cacheDir: path.join(fileURLToPath(DATA), 'cache') }),
    process.env.COSIGN_RISK_URL ? readRiskX402({ client, agentId, pay }) : readRiskSignal(readRiskCfg()),
    treasuryId ? readAllowance({ treasury: treasuryId, agent: agentId }).catch(() => null) : null,
    gasPriceTinybar(),
    treasuryId ? estimateAutonomousGas({ fromEvm: keys.agentEvm, treasury: treasuryId }) : null,
    // policy v3: the treasury's SAUCE allowance to the agent (autonomous sells)
    treasuryId && policy.autonomy?.directions?.includes('SAUCE->HBAR') ? readSauceAllowance({ treasury: treasuryId, agent: agentId }).catch(() => null) : null,
  ]);
  const fee_inputs = { gas_price_tinybar: gasPrice, hbar_usd: market.hbar_usd, buy_gas_limit: buyGasLimit(est, policy.fees), gas_estimate: est };
  return { signals, risk, allowance, allowance_sauce, fee_inputs };
}

async function doProposeV2(client, opts = {}) {
  const s = readState();
  if (s.paused) throw new Error(`agent is paused since ${s.paused.at}: ${s.paused.reason}. Owner must run "resume".`);
  const treasuryId = s.treasury || '0.0.9999999';
  const agentId = client.operatorAccountId.toString();
  const market = await snapshot();
  // rehearsal only: COSIGN_REHEARSE_TREASURY="<hbar>,<sauce>" and COSIGN_REHEARSE_ALLOWANCE=<hbar> stand in for the ledger (refused live)
  const fakeT = process.env.COSIGN_REHEARSE_TREASURY, fakeA = process.env.COSIGN_REHEARSE_ALLOWANCE;
  if ((fakeT || fakeA) && LIVE) throw new Error('COSIGN_REHEARSE_* are for dry runs only');
  const bal = fakeT ? (([h, x]) => ({ hbar: Number(h), sauce: Number(x) }))(fakeT.split(','))
    : s.treasury ? await treasuryBalances(s.treasury) : { hbar: Number(process.env.TREASURY_HBAR || 6), sauce: Number(process.env.TREASURY_SAUCE || 0) };
  const sv = bal.sauce / market.sauce_per_hbar;
  const treasury = { ...bal, value_in_hbar: +(bal.hbar + sv).toFixed(6), sauce_share_pct: +((sv / (bal.hbar + sv)) * 100).toFixed(2), ...(fakeT ? { rehearsal: true } : {}) };
  const history = s.history.filter((h) => h.at > Date.now() - 24 * 3600e3);
  const inputs = opts.inputs || await readV2Inputs({ agentId, treasuryId: s.treasury, market, client, pay: true });
  const { signals, risk, fee_inputs } = inputs;
  const allowance = fakeA ? { granted_hbar: Number(fakeA), remaining_hbar: Number(fakeA), rehearsal: true } : inputs.allowance;
  // rehearsal only: COSIGN_REHEARSE_ALLOWANCE_SAUCE=<sauce> stands in for the treasury's SAUCE allowance to the agent (refused live)
  const fakeS = process.env.COSIGN_REHEARSE_ALLOWANCE_SAUCE;
  if (fakeS && LIVE) throw new Error('COSIGN_REHEARSE_* are for dry runs only');
  const allowance_sauce = fakeS ? { granted_sauce: Number(fakeS), remaining_sauce: Number(fakeS), rehearsal: true } : inputs.allowance_sauce ?? null;
  const ctx = { policy, policy_hash, treasury: bal, sauce_per_hbar: market.sauce_per_hbar, history, quoteFn: quote, signals, risk, allowance, allowance_sauce, fee_inputs };
  const plan = await planOptionsV2(ctx);
  log('signals', JSON.stringify(signalsCompact(signals, risk)), 'allowance', JSON.stringify(allowance), ...(allowance_sauce ? ['SAUCE allowance', JSON.stringify(allowance_sauce)] : []));
  log('options', plan.in_band ? 'in band' : plan.direction, JSON.stringify(plan.options.map((o) => [o.id, o.amount, o.route, o.fee_share_pct, o.precheck])), 'band rule', JSON.stringify(plan.band_rule));
  if (process.env.COSIGN_MODEL === 'offline' && LIVE) throw new Error('COSIGN_MODEL=offline is for dry runs only');
  const { proposal, model, skipped, model_version } = opts.decide ? await opts.decide({ plan, signals, risk })
    : process.env.COSIGN_MODEL === 'offline' ? offlineProposalV2(plan)
    : await propose({ policy, policy_hash, market, treasury, plan, signals, risk, history: history.map((h) => ({ minutes_ago: Math.round((Date.now() - h.at) / 60e3), hbar_value: h.hbar_value })) });
  let q = { out: 0, hbar_value_of_in: 0, out_raw: '0' };
  const pairs = [['HBAR', 'SAUCE'], ['SAUCE', 'HBAR']];
  const okShape = proposal && proposal.action === 'swap' && pairs.some(([a, b]) => proposal.from === a && proposal.to === b) && typeof proposal.amount === 'number' && proposal.amount > 0 && proposal.amount <= 100000;
  // policy v3 (autonomous sells): a sell is valued at the larger of its quoted output and the SAUCE given at the marginal rate
  const sellAtMid = policy.autonomy?.directions?.includes('SAUCE->HBAR');
  if (okShape) { const l = await quote(proposal.from, proposal.to, proposal.amount); q = { out: l.out, hbar_value_of_in: proposal.from === 'HBAR' ? proposal.amount : sellAtMid ? Math.max(l.out, proposal.amount / market.sauce_per_hbar) : l.out, out_raw: l.out_raw.toString() }; }
  const guard = checkProposal(proposal, { ...ctx, quote: q, treasury_hbar: bal.hbar, treasury_sauce: bal.sauce });
  const swap = guard.ok && proposal.action === 'swap';
  if (swap && !okShape) guard.ok = false, guard.violations.push({ rule: 'R1', msg: 'pair or amount not supported' });
  if (guard.ok && proposal.action === 'swap' && proposal.from === 'SAUCE' && guard.route !== 'autonomous' && !s.allowance_sauce) guard.ok = false, guard.violations.push({ rule: 'R1', msg: 'no router allowance for SAUCE yet (owner runs allow)' });
  // R13: the option the model names must be the move it proposes (a swap copies one priced option; a hold names none)
  const named = proposal?.option_id != null ? plan.options.find((o) => o.id === proposal.option_id) : null;
  const tied = proposal?.action === 'hold' ? proposal.option_id == null
    : !!(named && named.from === proposal.from && named.to === proposal.to && Math.abs(named.amount - proposal.amount) < 1e-9);
  if (guard.ok && !tied) guard.ok = false, guard.violations.push({ rule: 'R13', msg: `option_id ${String(proposal?.option_id).slice(0, 24)} does not name the move proposed` });
  let simulation = null, blocked = null;
  if (guard.ok && proposal.action === 'swap' && s.treasury) {
    const minOutRaw = (BigInt(q.out_raw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
    // the exact swap, read-only, from the account that will send it: the agent (autonomous) or the treasury (co-signed schedule)
    simulation = await simulateSwap({ treasury: s.treasury, proposal, minOutRaw, fromEvm: guard.route === 'autonomous' ? keys.agentEvm : undefined,
      autoSell: guard.route === 'autonomous' && proposal.from === 'SAUCE' });
    log('simulation', guard.route, JSON.stringify(simulation));
    if (!simulation.ok) guard.ok = false, guard.violations.push({ rule: 'SIM', msg: `simulated swap failed: ${simulation.error}` });
  }
  if (guard.ok && proposal.action === 'swap') {
    if (guard.route === 'cosign' && opts.noSchedule) blocked = String(opts.noSchedule).slice(0, 80);
    if (guard.route === 'autonomous' && LIVE && proposal.from === 'HBAR') {
      const a = await getJson(`${MIRROR}/api/v1/accounts/${agentId}`);
      const need = proposal.amount + (fee_inputs.buy_gas_limit * fee_inputs.gas_price_tinybar) / 1e8 + 0.5;
      if (a.balance.balance / 1e8 < need) blocked = `agent balance ${(a.balance.balance / 1e8).toFixed(3)} HBAR < ${need.toFixed(3)} needed to front the swap`;
    } else if (guard.route === 'autonomous' && LIVE && proposal.from === 'SAUCE') {
      // a sell is fronted from the agent's own SAUCE float, and the agent pays the treasury the proceeds in HBAR before it is paid back
      const [a, f] = await Promise.all([getJson(`${MIRROR}/api/v1/accounts/${agentId}`), readAgentFloat({ agent: agentId })]);
      const need = q.out + (policy.fees.sell_auto_gas_limit * fee_inputs.gas_price_tinybar) / 1e8 + 0.5;
      if (f.sauce < proposal.amount) blocked = `agent SAUCE float ${f.sauce} < ${proposal.amount} needed to front the sell`;
      else if (f.router_allowance_sauce < proposal.amount) blocked = `router allowance on the agent's SAUCE ${f.router_allowance_sauce} < ${proposal.amount}`;
      else if (a.balance.balance / 1e8 < need) blocked = `agent balance ${(a.balance.balance / 1e8).toFixed(3)} HBAR < ${need.toFixed(3)} needed for gas and the proceeds`;
    }
  }
  const override = differsFromBand(proposal, plan);
  const b = plan.band_rule || {};
  const rec = { id: `p-${Date.now()}`, created_at: new Date().toISOString(), by: opts.by || 'cli', not_scheduled: blocked,
    status: !guard.ok ? 'refused_by_guard' : proposal.action === 'hold' ? 'hold' : blocked ? 'not_scheduled' : guard.route === 'autonomous' ? 'autonomous_pending' : 'awaiting_owner',
    model, ...(model_version && model_version !== model ? { model_version } : {}), model_skipped: compactSkipped(skipped), market, treasury, options: plan, signals, risk, allowance, ...(allowance_sauce ? { allowance_sauce } : {}), fee_inputs,
    policy: { name: policy.name, file: policyFile, hash: policy_hash, rules: policy.rules, limits: policy.limits, target: policy.target, autonomy: policy.autonomy },
    proposal, chosen_option: proposal?.option_id ?? null, live_quote: { out: q.out, hbar_value_of_in: q.hbar_value_of_in }, simulation, guard,
    v2: { sig: signalsCompact(signals, risk), band_rule: b.action === 'swap' ? `${b.amount} ${b.from}->${b.to}` : 'hold', override },
    schedule: null, autonomous: null, risk_payment: null, trail: [], treasury_id: s.treasury || null, topic: s.topic || null };
  save(rec); log('decision', rec.id, rec.status, guard.route || '-', JSON.stringify(guard.violations), override ? `OVERRIDE (band rule: ${rec.v2.band_rule})` : 'same as band rule');
  if (!LIVE) {
    if (guard.ok && proposal.action === 'swap' && !blocked) {
      if (guard.route === 'autonomous' && proposal.from === 'SAUCE') {
        const { tx, amountInRaw } = await buildAutonomousSell({ client, agentKey: keys.agent, agentEvm: keys.agentEvm, proposal, liveQuoteRaw: q.out_raw, gas: policy.fees.sell_auto_gas_limit });
        const pp = await buildProceedsPayment({ client, agentKey: keys.agent, agent: agentId, treasury: treasuryId, tinybar: q.out_raw, memo: proceedsMemo(rec.id, tx.transactionId.toString()) });
        const rb = await buildSauceReimburse({ client, agentKey: keys.agent, treasury: treasuryId, agent: agentId, amountInRaw, memo: repayMemo(rec.id, tx.transactionId.toString()) });
        log('dry: autonomous sell (agent float -> WHBAR) + HBAR proceeds to the treasury + approved SAUCE repayment built offline,', tx.toBytes().length, '+', pp.toBytes().length, '+', rb.toBytes().length, 'bytes; nothing sent');
      } else if (guard.route === 'autonomous') {
        const { tx, amountInRaw } = await buildAutonomousBuy({ client, agentKey: keys.agent, treasury: treasuryId, proposal, liveQuoteRaw: q.out_raw, gas: fee_inputs.buy_gas_limit });
        const rb = await buildReimburse({ client, agentKey: keys.agent, treasury: treasuryId, agent: agentId, amountInRaw, memo: `Cosign ${rec.id}: repay` });
        log('dry: autonomous swap + approved reimbursement built offline,', tx.toBytes().length, '+', rb.toBytes().length, 'bytes; nothing sent');
      } else { const { tx } = await buildScheduledSwap({ client, agentKey: keys.agent, treasury: treasuryId, proposal, liveQuoteRaw: q.out_raw }); log('dry: schedule built offline,', tx.toBytes().length, 'bytes; nothing sent'); }
    }
    return rec;
  }
  // pay the risk agent for the signal this decision used (once per signal), before the decision cites it
  // (each new signal is paid for once, when it is read for a decision: marked paid BEFORE sending, so a crash never pays twice; a
  // payment whose outcome is unclear is checked on the ledger and is cited only if it succeeded)
  if (risk?.ok && risk.x402?.tx) {
    // paid over x402 while reading the signal: that transfer is this signal's payment (its memo names the signal and the nonce)
    const via = risk.x402.delivered === false ? 'x402 payment; signal read from the topic' : 'x402';
    if (risk.x402.version === 2) {
      // x402 v2: no memo or nonce on chain; the decision names the settled transaction and the fee payer that submitted it
      rec.risk_payment = { tx: risk.x402.tx, hbar: RISK_PRICE_HBAR, signal: risk.x402.topicSeq, via: `x402 v2 exact hedera:testnet, facilitator fee payer ${risk.x402.feePayer}` };
      rec.v2.paid = risk.x402.tx; rec.v2.x402 = 'v2';
    } else {
      rec.risk_payment = { tx: risk.x402.tx, hbar: RISK_PRICE_HBAR, memo: risk.x402.memo, signal: risk.x402.topicSeq, via, nonce: risk.x402.nonce };
      rec.v2.paid = risk.x402.tx; if (risk.x402.delivered !== false) rec.v2.x402 = risk.x402.nonce;
    }
  } else if (risk?.ok && !(readState().risk_paid || []).includes(`${risk.topic}#${risk.seq}`)) {
    const s = readState(); // fresh: reading the inputs may have written state
    const memo = riskPaymentMemo(risk.topic, risk.seq);
    const tx = new TransferTransaction().setTransactionId(TransactionId.generate(client.operatorAccountId)).addHbarTransfer(agentId, new Hbar(-RISK_PRICE_HBAR)).addHbarTransfer(risk.account, new Hbar(RISK_PRICE_HBAR)).setTransactionMemo(memo).freezeWith(client);
    const txId = tx.transactionId.toString();
    s.risk_paid = [...(s.risk_paid || []), `${risk.topic}#${risk.seq}`].slice(-500); writeState(s);
    let ok = false;
    try { await submit(tx, client, 'risk payment'); ok = true; }
    catch (e) { const r = await settleTx(txId, { waitMs: 60_000 }); ok = r.state === 'done' && r.result === 'SUCCESS'; log('risk payment error:', String(e.message).slice(0, 80), '-> ledger:', r.state, r.result || ''); }
    if (ok) { rec.risk_payment = { tx: txId, hbar: RISK_PRICE_HBAR, memo, signal: `${risk.topic}#${risk.seq}` }; rec.v2.paid = txId; }
  }
  save(rec);
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: trailType(rec), body: trailSummary(rec) }));
  if (override) rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'override', body: overrideBody(rec) }));
  save(rec);
  if (!(guard.ok && proposal.action === 'swap' && !blocked)) return rec;
  if (guard.route === 'autonomous') return runAutonomous(client, rec, { q, agentId });
  const minOutRaw = (BigInt(q.out_raw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
  const gas = proposal.from === 'HBAR' ? fee_inputs.buy_gas_limit : SWAP_GAS.sell;
  const sch = await scheduleBuy({ client, agentKey: keys.agent, treasury: s.treasury, proposal, liveQuoteRaw: q.out_raw, gas, memo: `Cosign ${rec.id}: ${proposal.amount} ${proposal.from} -> ${proposal.to}` });
  rec.schedule = { id: sch.scheduleId, scheduled_tx: sch.scheduledTxId, tx: sch.tx, min_out_raw: sch.minOutRaw, gas, hashscan: hashscan('schedule', sch.scheduleId) };
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'scheduled', body: { id: rec.id, schedule: sch.scheduleId, signed_by: 'agent (1 of 2)' } }));
  log('scheduled', sch.scheduleId, rec.schedule.hashscan, minOutRaw.toString(), '-> waiting for the owner');
  save(rec); return rec;
}

/**
 * An autonomous move (R11): the agent's own swap pays the SAUCE to the treasury; only if it succeeded, the agent pays itself back from the
 * treasury's allowance (approved transfer). Then the result is reconciled against the ledger and posted, like a co-signed move.
 * Crash-safe: each transaction's id is saved BEFORE it is submitted, and every later step reads the ledger first (settleAutonomous),
 * so a rerun never sends a second swap or a second repayment.
 */
async function runAutonomous(client, rec, { q, agentId }) {
  if (rec.proposal.from === 'SAUCE') return runAutonomousSell(client, rec, { q, agentId });
  const s = readState(); const p = rec.proposal;
  const { tx, amountInRaw, minOutRaw } = await buildAutonomousBuy({ client, agentKey: keys.agent, treasury: s.treasury, proposal: { ...p, memo: `Cosign ${rec.id}: autonomous buy for the treasury` }, liveQuoteRaw: q.out_raw, gas: rec.fee_inputs.buy_gas_limit });
  rec.autonomous = { swap_tx: tx.transactionId.toString(), swap_sent: false, amount_in_raw: amountInRaw.toString(), min_out_raw: minOutRaw.toString(), gas: rec.fee_inputs.buy_gas_limit };
  save(rec);
  try { await submit(tx, client, 'autonomous swap'); rec.autonomous.swap_sent = true; save(rec); }
  catch (e) { log(rec.id, 'swap submit error (reading the ledger before anything else):', String(e.message).slice(0, 160)); }
  try { return await settleAutonomous(client, rec.id, { agentId }); }
  catch (e) { log(rec.id, 'autonomous move not settled yet:', String(e.message).slice(0, 160), '-> node src/agent.mjs finish-auto', rec.id); return readRec(rec.id); }
}

const readRec = (id) => JSON.parse(fs.readFileSync(recFile(id)));
/** Post a trail message for an autonomous move once: a rerun after a crash skips what is already on the trail. */
const postOnce = async (client, rec, s, key, type, body) => {
  rec.autonomous.posted = rec.autonomous.posted || {};
  if (rec.autonomous.posted[key]) return;
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type, body }));
  rec.autonomous.posted[key] = true; save(rec);
};

/**
 * Bring an autonomous move to its end from what the LEDGER says (used right after the swap, and by `finish-auto` after a crash):
 * swap failed or never reached consensus -> closed as failed; swap succeeded -> counted for R3/R5, repaid ONCE (the saved repayment id
 * and any approved treasury debit whose memo names this move are checked first), reconciled and posted. Throws (and changes nothing)
 * while the ledger cannot tell yet.
 */
export async function settleAutonomous(client, id, { agentId = client.operatorAccountId.toString(), waitMs = 300_000 } = {}) {
  if (readRec(id).proposal?.from === 'SAUCE') return settleAutonomousSell(client, id, { agentId, waitMs });
  const s = readState(); const rec = readRec(id); const p = rec.proposal; const A = rec.autonomous;
  if (rec.status !== 'autonomous_pending' || !A?.swap_tx) throw new Error(`proposal ${id} is ${rec.status}, not an autonomous move in progress`);
  const sw = await settleTx(A.swap_tx, { waitMs });
  if (sw.state === 'unknown') throw new Error(`the ledger cannot tell yet whether swap ${A.swap_tx} ran; try again in a few minutes`);
  if (sw.state === 'absent' || sw.result !== 'SUCCESS') {
    const why = sw.state === 'absent' ? 'never reached consensus' : `swap ${sw.result}`;
    await postOnce(client, rec, s, 'failed', 'autonomous', { id, ok: false, step: 'swap', error: why, swap_tx: sw.state === 'absent' ? null : A.swap_tx });
    rec.status = 'autonomous_failed'; A.failed = 'swap'; A.error = why; save(rec); log(id, 'autonomous swap', why, '(nothing to repay)'); return rec;
  }
  const got = await receivedInTx({ scheduledTxId: A.swap_tx, token: 'SAUCE' });
  if (got.result !== 'SUCCESS') throw new Error(`swap ${A.swap_tx}: ledger says SUCCESS but its contract result says ${got.result}`);
  Object.assign(A, { executed_at: got.executed_at, consensus: got.consensus, actual_out: got.received, gas_used: got.gas_used });
  if (!s.history.some((h) => h.id === id)) { s.history.push({ at: Date.parse(got.executed_at) || Date.now(), hbar_value: p.amount, id, route: 'autonomous' }); writeState(s); }
  save(rec);

  // the repayment: at most one, ever
  if (!A.reimburse_tx_ok) {
    let done = null;
    if (A.reimburse_tx) {
      const r = await settleTx(A.reimburse_tx, { waitMs });
      if (r.state === 'unknown') throw new Error(`the ledger cannot tell yet whether repayment ${A.reimburse_tx} ran; try again in a few minutes`);
      if (r.state === 'done' && r.result === 'SUCCESS') done = A.reimburse_tx;
    }
    if (!done) {
      const found = await findRepayments({ id, treasury: s.treasury, sinceTs: got.consensus }); // throws if unreadable: no repayment then
      if (found.length) done = found[0].transaction_id;
    }
    if (done) { A.reimburse_tx_ok = true; if (!A.reimburse_tx) A.reimburse_tx = done; save(rec); }
    else if (A.reimburse_failed) {
      // the network refused it once (e.g. allowance used up): the agent paid for the treasury's SAUCE itself; do not keep trying
    } else {
      const rb = await buildReimburse({ client, agentKey: keys.agent, treasury: s.treasury, agent: agentId, amountInRaw: BigInt(A.amount_in_raw), memo: repayMemo(id, A.swap_tx) });
      A.reimburse_tx = rb.transactionId.toString(); save(rec);
      try { await submit(rb, client, 'approved reimbursement'); A.reimburse_tx_ok = true; save(rec); }
      catch (e) {
        const r = await settleTx(A.reimburse_tx, { waitMs });
        if (r.state === 'done' && r.result === 'SUCCESS') { A.reimburse_tx_ok = true; save(rec); }
        else if (r.state === 'unknown') throw new Error(`repayment ${A.reimburse_tx} sent, outcome not on the ledger yet (${String(e.message).slice(0, 80)})`);
        else { A.reimburse_failed = r.state === 'absent' ? 'never reached consensus' : r.result; save(rec); }
      }
    }
  }
  if (!A.reimburse_tx_ok && A.reimburse_failed) {
    await postOnce(client, rec, s, 'failed', 'autonomous', { id, ok: false, step: 'reimburse', error: `repayment ${A.reimburse_failed}: the SAUCE is in the treasury, the agent paid for it itself`, swap_tx: A.swap_tx });
    rec.status = 'autonomous_failed'; A.failed = 'reimburse'; save(rec); return rec;
  }
  // The mirror node lags consensus by a few seconds: wait until it shows this move's debit, so the trail never reports a stale figure.
  const before = Number(rec.allowance?.remaining_hbar);
  const expectLeft = Number.isFinite(before) ? Math.round((before - p.amount) * 1e8) / 1e8 : null;
  let left = null;
  for (let i = 0; i < 12; i++) {
    left = await readAllowance({ treasury: s.treasury, agent: agentId }).catch(() => null);
    if (expectLeft === null || (left && left.remaining_hbar <= expectLeft + 1e-8)) break;
    await new Promise((r) => setTimeout(r, LIVE ? 5000 : 0));
  }
  if (expectLeft !== null && !(left && left.remaining_hbar <= expectLeft + 1e-8)) { A.allowance_left_hbar = expectLeft; A.allowance_left_source = 'computed: mirror node had not caught up'; }
  else A.allowance_left_hbar = left?.remaining_hbar ?? null;
  const c = compare({ expected: p.expected_out, minimum: Number(A.min_out_raw) / 10 ** DEC.SAUCE, actual: got.received, tolerance: 0.01 });
  A.reconciliation = { expected: p.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok, reason: c.reason };
  save(rec);
  await postOnce(client, rec, s, 'auto', 'autonomous', { id, ok: true, amount: p.amount, from: p.from, to: p.to, out: got.received, recipient: s.treasury, swap_tx: A.swap_tx, reimburse_tx: A.reimburse_tx, signed_by: 'agent only (R11 tier)', allowance_left: A.allowance_left_hbar });
  await postOnce(client, rec, s, 'recon', 'reconciliation', { id, result: 'SUCCESS', expected: p.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok });
  if (!c.ok) {
    const st = readState(); st.paused = { at: new Date().toISOString(), reason: c.reason, id }; writeState(st);
    await postOnce(client, rec, st, 'pause', 'pause', { id, reason: c.reason });
  }
  rec.status = 'executed_autonomous'; save(rec); log(id, 'executed autonomously', JSON.stringify(A));
  return rec;
}

/**
 * An autonomous SELL (policy v3): the agent swaps SAUCE from its own float for WHBAR paid to itself, pays the treasury the swap's output
 * in native HBAR, and only after that payment succeeded pays itself back the SAUCE from the treasury's SAUCE allowance (approved token
 * transfer, capped by the network). Same crash rules as a buy: each id is saved before it is sent and every step reads the ledger first.
 */
async function runAutonomousSell(client, rec, { q, agentId }) {
  const p = rec.proposal;
  const gas = policy.fees.sell_auto_gas_limit;
  const { tx, amountInRaw, minOutRaw } = await buildAutonomousSell({ client, agentKey: keys.agent, agentEvm: keys.agentEvm, proposal: { ...p, memo: `Cosign ${rec.id}: autonomous sell for the treasury` }, liveQuoteRaw: q.out_raw, gas });
  rec.autonomous = { direction: 'sell', swap_tx: tx.transactionId.toString(), swap_sent: false, amount_in_raw: amountInRaw.toString(), min_out_raw: minOutRaw.toString(), gas };
  save(rec);
  try { await submit(tx, client, 'autonomous sell'); rec.autonomous.swap_sent = true; save(rec); }
  catch (e) { log(rec.id, 'sell submit error (reading the ledger before anything else):', String(e.message).slice(0, 160)); }
  try { return await settleAutonomousSell(client, rec.id, { agentId }); }
  catch (e) { log(rec.id, 'autonomous sell not settled yet:', String(e.message).slice(0, 160), '-> node src/agent.mjs finish-auto', rec.id); return readRec(rec.id); }
}

/** sendOnceCore (src/autonomy.mjs) wired to the ledger, the send guard and the record file. */
const sendOnce = (client, rec, key, { build, find, waitMs }) => sendOnceCore(rec.autonomous, key, {
  settle: (id) => settleTx(id, { waitMs }), find, build, send: (tx) => submit(tx, client, `autonomous ${key}`), persist: () => save(rec),
});

export async function settleAutonomousSell(client, id, { agentId = client.operatorAccountId.toString(), waitMs = 300_000 } = {}) {
  const s = readState(); const rec = readRec(id); const p = rec.proposal; const A = rec.autonomous;
  if (rec.status !== 'autonomous_pending' || !A?.swap_tx || p.from !== 'SAUCE') throw new Error(`proposal ${id} is ${rec.status}, not an autonomous sell in progress`);
  const sw = await settleTx(A.swap_tx, { waitMs });
  if (sw.state === 'unknown') throw new Error(`the ledger cannot tell yet whether swap ${A.swap_tx} ran; try again in a few minutes`);
  if (sw.state === 'absent' || sw.result !== 'SUCCESS') {
    const why = sw.state === 'absent' ? 'never reached consensus' : `swap ${sw.result}`;
    await postOnce(client, rec, s, 'failed', 'autonomous', { id, ok: false, step: 'swap', error: why, swap_tx: sw.state === 'absent' ? null : A.swap_tx });
    rec.status = 'autonomous_failed'; A.failed = 'swap'; A.error = why; save(rec); log(id, 'autonomous sell', why, '(the treasury paid nothing)'); return rec;
  }
  const got = await receivedInTx({ scheduledTxId: A.swap_tx, token: 'HBAR' }); // WHBAR has 8 decimals, 1:1 with HBAR
  if (got.result !== 'SUCCESS') throw new Error(`swap ${A.swap_tx}: ledger says SUCCESS but its contract result says ${got.result}`);
  Object.assign(A, { executed_at: got.executed_at, consensus: got.consensus, actual_out: got.received, out_raw: got.raw.toString(), gas_used: got.gas_used });
  if (!s.history.some((h) => h.id === id)) { s.history.push({ at: Date.parse(got.executed_at) || Date.now(), hbar_value: got.received, id, route: 'autonomous' }); writeState(s); }
  save(rec);
  // 1) the proceeds, in native HBAR, to the treasury (at most once)
  // 1) the proceeds, in native HBAR, to the treasury (at most once); 2) only then the agent's SAUCE back from the allowance (at most once)
  const { pr, rp } = await proceedsThenRepay(
    () => sendOnce(client, rec, 'proceeds', {
    waitMs,
    find: () => scanTreasury({ treasury: s.treasury, sinceTs: got.consensus, filter: (txs) => proceedsIn(txs, { id, treasury: s.treasury, agent: agentId, tinybar: A.out_raw }) }),
    build: () => buildProceedsPayment({ client, agentKey: keys.agent, agent: agentId, treasury: s.treasury, tinybar: A.out_raw, memo: proceedsMemo(id, A.swap_tx) }),
  }),
    () => sendOnce(client, rec, 'reimburse', {
    waitMs,
    find: () => scanTreasury({ treasury: s.treasury, sinceTs: got.consensus, filter: (txs) => sauceRepaymentsIn(txs, { id, treasury: s.treasury, raw: A.amount_in_raw }) }),
    build: () => buildSauceReimburse({ client, agentKey: keys.agent, treasury: s.treasury, agent: agentId, amountInRaw: BigInt(A.amount_in_raw), memo: repayMemo(id, A.swap_tx) }),
  }),
  );
  if (pr !== 'ok') {
    await postOnce(client, rec, s, 'failed', 'autonomous', { id, ok: false, step: 'proceeds', error: `${pr.slice(7)}: the agent keeps the WHBAR, the treasury paid nothing`, swap_tx: A.swap_tx });
    rec.status = 'autonomous_failed'; A.failed = 'proceeds'; save(rec); return rec;
  }
  if (rp !== 'ok') {
    await postOnce(client, rec, s, 'failed', 'autonomous', { id, ok: false, step: 'reimburse', error: `repayment ${rp.slice(7)}: the treasury got the HBAR, the agent paid for it with its own SAUCE`, swap_tx: A.swap_tx });
    rec.status = 'autonomous_failed'; A.failed = 'reimburse'; save(rec); return rec;
  }
  const before = Number(rec.allowance_sauce?.remaining_sauce);
  const expectLeft = Number.isFinite(before) ? Math.round((before - p.amount) * 1e6) / 1e6 : null;
  let left = null;
  for (let i = 0; i < 12; i++) {
    left = await readSauceAllowance({ treasury: s.treasury, agent: agentId }).catch(() => null);
    if (expectLeft === null || (left && left.remaining_sauce <= expectLeft + 1e-6)) break;
    await new Promise((r) => setTimeout(r, LIVE ? 5000 : 0));
  }
  A.allowance_left_sauce = expectLeft !== null && !(left && left.remaining_sauce <= expectLeft + 1e-6) ? expectLeft : left?.remaining_sauce ?? null;
  const c = compare({ expected: p.expected_out, minimum: Number(A.min_out_raw) / 10 ** DEC.HBAR, actual: got.received, tolerance: 0.01 });
  A.reconciliation = { expected: p.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok, reason: c.reason };
  save(rec);
  await postOnce(client, rec, s, 'auto', 'autonomous', { id, ok: true, amount: p.amount, from: p.from, to: p.to, out: got.received, recipient: s.treasury, swap_tx: A.swap_tx, proceeds_tx: A.proceeds_tx, reimburse_tx: A.reimburse_tx, signed_by: 'agent only (R11 tier)', allowance_left_sauce: A.allowance_left_sauce });
  await postOnce(client, rec, s, 'recon', 'reconciliation', { id, result: 'SUCCESS', expected: p.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok });
  if (!c.ok) {
    const st = readState(); st.paused = { at: new Date().toISOString(), reason: c.reason, id }; writeState(st);
    await postOnce(client, rec, st, 'pause', 'pause', { id, reason: c.reason });
  }
  rec.status = 'executed_autonomous'; save(rec); log(id, 'sold autonomously', JSON.stringify(A));
  return rec;
}

/** Autonomous moves that started but did not finish (cut off anywhere after the swap was built). */
export function listInterrupted() {
  return fs.readdirSync(PROPS).filter((f) => /^p-[a-z0-9-]{1,40}\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(new URL(f, PROPS))))
    .filter((r) => r.status === 'autonomous_pending' && r.autonomous?.swap_tx);
}

/** `finish-auto <id>`: settle an interrupted autonomous move from the ledger (never a second swap, never a second repayment). */
async function finishAutonomous(client, id) {
  const rec = await settleAutonomous(client, id, { waitMs: 60_000 });
  log(id, 'settled:', rec.status);
}

/** The owner switches the policy: the owner key signs the new policy hash, the agent posts it on the trail, then state records it. */
async function switchPolicy(client, which) {
  const file = { v1: 'policy.json', v2: 'policy-v2.json', v3: 'policy-v3.json' }[which] || null;
  if (!file) throw new Error('usage: policy v1|v2|v3');
  const s = readState(); if (!s.topic) throw new Error('not set up');
  const np = JSON.parse(fs.readFileSync(new URL(file, ROOT))); const nh = policyHash(np);
  if (!keys.owner) throw new Error('the owner key signs a policy change');
  const owner_sig = Buffer.from(await keys.owner.sign(Buffer.from(nh, 'hex'))).toString('hex');
  const body = { treasury: s.treasury, threshold: '2of2', policy_hash: nh, policy: np.name, policy_file: file, rules: np.rules.map((r) => r.id), replaces: policyHash(JSON.parse(fs.readFileSync(new URL(s.policy_file || 'policy.json', ROOT)))), owner_sig, signed_by: 'owner key signs the policy hash' };
  if (!LIVE) { log('dry: would post policy', file, nh.slice(0, 16), Buffer.byteLength(JSON.stringify(body)), 'bytes'); return; }
  const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'policy', body });
  s.policy_file = file; writeState(s); log('policy in force:', file, nh.slice(0, 16), 'trail seq', m.seq);
}

async function approve(client, id) {
  const s = readState(); const rec = JSON.parse(fs.readFileSync(recFile(id)));
  if (rec.status !== 'awaiting_owner' || !rec.schedule) throw new Error(`proposal ${id} is ${rec.status}`);
  const r = await cosign({ client, ownerKey: keys.owner, scheduleId: rec.schedule.id, scheduledTxId: rec.schedule.scheduled_tx });
  rec.schedule.cosign_tx = r.tx; rec.schedule.swap_status = r.swapStatus;
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'approval', body: { id, schedule: rec.schedule.id, signed_by: 'owner (2 of 2)', swap: r.swapStatus } }));
  const got = await receivedInTx({ scheduledTxId: rec.schedule.scheduled_tx, token: rec.proposal.to });
  const c = compare({ expected: rec.proposal.expected_out, minimum: Number(rec.schedule.min_out_raw) / 10 ** DEC[rec.proposal.to], actual: got.result === 'SUCCESS' ? got.received : undefined, tolerance: 0.01 });
  rec.status = got.result === 'SUCCESS' ? 'executed' : 'failed';
  rec.schedule.executed_at = got.executed_at; rec.schedule.consensus = got.consensus; rec.schedule.actual_out = got.received; rec.schedule.gas_used = got.gas_used;
  rec.schedule.reconciliation = { expected: rec.proposal.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok, reason: c.reason };
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'reconciliation', body: { id, result: got.result, expected: rec.proposal.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok } }));
  s.history.push({ at: Date.now(), hbar_value: rec.proposal.from === 'HBAR' ? rec.proposal.amount : rec.live_quote.hbar_value_of_in, id });
  if (!c.ok) {
    s.paused = { at: new Date().toISOString(), reason: c.reason, id };
    rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'pause', body: { id, reason: c.reason } }));
  }
  writeState(s); save(rec); log(id, rec.status, JSON.stringify(rec.schedule.reconciliation));
}

// Re-read the ledger for an executed proposal and correct its reconciliation. Posts the corrected result to the trail; if it is
// now within tolerance and the pause came from this proposal, the pause is lifted (and that is posted too).
async function recheck(client, id) {
  const s = readState(); const rec = JSON.parse(fs.readFileSync(recFile(id)));
  if (!rec.schedule?.scheduled_tx) throw new Error(`proposal ${id} has no executed schedule`);
  const got = await receivedInTx({ scheduledTxId: rec.schedule.scheduled_tx, token: rec.proposal.to });
  const c = compare({ expected: rec.proposal.expected_out, minimum: Number(rec.schedule.min_out_raw) / 10 ** DEC[rec.proposal.to], actual: got.result === 'SUCCESS' ? got.received : undefined, tolerance: 0.01 });
  const before = rec.schedule.reconciliation;
  rec.status = got.result === 'SUCCESS' ? 'executed' : 'failed';
  rec.schedule.actual_out = got.received; rec.schedule.gas_used = got.gas_used; rec.schedule.executed_at = got.executed_at; rec.schedule.consensus = got.consensus;
  rec.schedule.reconciliation = { expected: rec.proposal.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok, reason: c.reason, corrected_from: before ? { actual: before.actual, reason: before.reason } : null };
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'reconciliation', body: { id, recheck: true, result: got.result, expected: rec.proposal.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok, note: before && before.actual !== got.received ? `corrects the earlier reading (${before.actual})` : 'confirms the earlier reading' } }));
  if (c.ok && s.paused?.id === id) {
    rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'resume', body: { after: id, why: 'recheck within tolerance' } }));
    s.paused = null; writeState(s);
  }
  save(rec); log(id, 'recheck', JSON.stringify(rec.schedule.reconciliation), s.paused ? 'still paused' : 'not paused');
}

/**
 * A schedule the owner has not co-signed within the window is withdrawn by the agent (ScheduleDelete; the agent is the schedule's
 * admin), so a stale quote can never execute later. If the network already removed it, that is recorded the same way.
 * Returns the record's new status: 'expired' | 'executed_outside_agent'.
 */
export async function expireStale(client, id, { windowMin }) {
  const s = readState(); const rec = JSON.parse(fs.readFileSync(recFile(id)));
  if (rec.status !== 'awaiting_owner' || !rec.schedule) throw new Error(`proposal ${id} is ${rec.status}`);
  let withdrawn = false, note = 'withdrawn by the agent (ScheduleDelete)';
  try { await withdraw({ client, agentKey: keys.agent, scheduleId: rec.schedule.id }); withdrawn = true; }
  catch (e) {
    const m = String(e?.message || e);
    if (/SCHEDULE_ALREADY_EXECUTED/.test(m)) { rec.status = 'executed_outside_agent'; save(rec); return rec.status; }
    if (!/INVALID_SCHEDULE_ID|SCHEDULE_ALREADY_DELETED|SCHEDULE_PENDING_EXPIRATION|SCHEDULE_ALREADY_EXPIRED/.test(m)) throw e;
    note = `already gone on the network (${m.match(/[A-Z_]{12,}/)?.[0] || 'status'})`;
  }
  rec.status = 'expired'; rec.schedule.expired = { at: new Date().toISOString(), window_min: windowMin, withdrawn, note };
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'expired', body: { id, schedule: rec.schedule.id, window_min: windowMin, withdrawn, note } }));
  save(rec); log(id, 'expired:', note);
  return rec.status;
}

/** Proposal records waiting for the owner that have a schedule on the network. */
export function listAwaiting() {
  return fs.readdirSync(PROPS).filter((f) => /^p-[a-z0-9-]{1,40}\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(new URL(f, PROPS))))
    .filter((r) => r.status === 'awaiting_owner' && r.schedule?.id);
}

/**
 * The owner said no: the agent withdraws the schedule (ScheduleDelete with its admin key), then posts `reject` on the trail with the
 * schedule id and the delete transaction. If the delete fails nothing is posted and the record stays awaiting_owner (fail closed).
 * `send` is for tests only (the real path submits through the send guard).
 */
export async function rejectProposal(client, id, { send } = {}) {
  const s = readState(); const rec = JSON.parse(fs.readFileSync(recFile(id)));
  if (rec.status !== 'awaiting_owner' || !rec.schedule?.id) throw new Error(`proposal ${id} is ${rec.status}`);
  const del = await withdraw({ client, agentKey: keys.agent, scheduleId: rec.schedule.id, ...(send ? { send } : {}) });
  rec.status = 'rejected_by_owner';
  rec.schedule.deleted = { at: new Date().toISOString(), tx: del.txId, by: 'agent (admin key), on the owner\'s rejection' };
  save(rec);
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'reject', body: { id, schedule: rec.schedule.id, by: 'owner', withdrawn: 'ScheduleDelete (agent admin key)', delete_tx: del.txId }, ...(send ? { send } : {}) }));
  save(rec); log(id, 'rejected by the owner; schedule', rec.schedule.id, 'deleted', del.txId, 'trail seq', rec.trail.at(-1).seq);
  return rec;
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  log(`cosign ${cmd || 'status'} (${LIVE ? 'LIVE testnet' : 'dry: nothing is sent'})`);
  if (!cmd || cmd === 'status') { console.log(JSON.stringify(readState(), null, 2)); return; }
  const client = makeClient(await operator(), keys.agent);
  try {
    if (cmd === 'setup') await setup(client);
    else if (cmd === 'propose') await doPropose(client);
    else if (cmd === 'approve') await approve(client, arg);
    else if (cmd === 'reject') await rejectProposal(client, arg);
    else if (cmd === 'recheck') await recheck(client, arg);
    else if (cmd === 'allow') {
      const s = readState(); const amt = Number(arg);
      if (!s.treasury || !(amt > 0 && amt <= 1000)) throw new Error('usage: allow <SAUCE 1-1000> after setup');
      const r = await approveRouterAllowance({ client, agentKey: keys.agent, ownerKey: keys.owner, treasury: s.treasury, amount: amt });
      s.allowance_sauce = amt; writeState(s);
      await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'allowance', body: { token: 'SAUCE', spender: '0.0.1414040 (SaucerSwap V2 router)', amount: amt, signed_by: 'agent + owner' } });
      log('router allowance', amt, 'SAUCE', r.txId);
    }
    else if (cmd === 'policy') await switchPolicy(client, arg);
    else if (cmd === 'finish-auto') await finishAutonomous(client, arg);
    else if (cmd === 'correct') {
      // correct <trail seq> <field> <right value> <why...>: an append-only correction of a figure we posted (HCS messages cannot be edited)
      const [seq, field, value, ...why] = process.argv.slice(3);
      if (!/^\d+$/.test(seq || '') || !/^[a-z_]{1,40}$/.test(field || '') || !value || !why.length) throw new Error('usage: correct <seq> <field> <value> <why>');
      const s = readState();
      const r = LIVE ? await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'correction', body: { corrects_seq: Number(seq), field, value, why: why.join(' ').slice(0, 400) } }) : null;
      log('correction', seq, field, value, r ? `trail seq ${r.seq ?? r.sequence ?? '?'}` : '(dry: nothing sent)');
    }
    else if (cmd === 'risk-register') {
      // put the risk agent's public coordinates on Cosign's trail, after checking them on the ledger (its account key and topic submit key)
      const s = readState(); const r = readRiskCfg(); if (!r) throw new Error('no valid data/risk.json (run scripts/risk-agent.mjs create)');
      const [a, t] = await Promise.all([getJson(`${MIRROR}/api/v1/accounts/${r.account}`), getJson(`${MIRROR}/api/v1/topics/${r.topic}`)]);
      if (a.key?.key !== r.public_key || t.submit_key?.key !== r.public_key) throw new Error('risk account key or topic submit key does not match data/risk.json');
      const body = { account: r.account, topic: r.topic, public_key: r.public_key, price_hbar: RISK_PRICE_HBAR, role: 'independent risk agent: signed regime signals, paid per signal used' };
      if (!LIVE) { log('dry: would post risk-agent', JSON.stringify(body)); return; }
      const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'risk-agent', body });
      log('risk agent registered on the trail, seq', m.seq);
    }
    else if (cmd === 'grant-tier') {
      // the treasury (2-of-2) grants the agent an HBAR allowance for the autonomy tier: both keys sign; 0 revokes it
      const s = readState(); const amt = Number(arg); const cap = JSON.parse(fs.readFileSync(new URL('policy-v2.json', ROOT))).autonomy.max_allowance_hbar;
      if (!s.treasury || !(amt >= 0 && amt <= cap)) throw new Error(`usage: grant-tier <HBAR 0-${cap}> after setup`);
      const agentId = client.operatorAccountId.toString();
      const tx = await buildAllowanceGrant({ client, agentKey: keys.agent, ownerKey: keys.owner, treasury: s.treasury, spender: agentId, hbar: amt, maxHbar: cap });
      if (!LIVE) { log('dry: allowance grant built and signed by both keys offline,', tx.toBytes().length, 'bytes; nothing sent'); return; }
      const r = await submit(tx, client, 'tier allowance');
      s.tier_allowance_hbar = amt; writeState(s);
      const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'allowance', body: { token: 'HBAR', owner: s.treasury, spender: `${agentId} (the agent)`, amount: amt, cap: cap, purpose: 'autonomy tier R11', signed_by: 'agent + owner (2 of 2)', tx: r.txId } });
      log('tier allowance', amt, 'HBAR', r.txId, 'trail seq', m.seq);
    }
    else if (cmd === 'grant-tier-sauce') {
      // policy v3: the treasury (2-of-2) grants the agent a SAUCE allowance; the agent draws on it only to be paid back for a sell whose
      // HBAR proceeds the treasury has already received. Both keys sign; 0 revokes.
      const s = readState(); const amt = Number(arg); const cap = JSON.parse(fs.readFileSync(new URL('policy-v3.json', ROOT))).autonomy.max_allowance_sauce;
      if (!s.treasury || !(amt >= 0 && amt <= cap)) throw new Error(`usage: grant-tier-sauce <SAUCE 0-${cap}> after setup`);
      const agentId = client.operatorAccountId.toString();
      const tx = await buildSauceAllowanceGrant({ client, agentKey: keys.agent, ownerKey: keys.owner, treasury: s.treasury, spender: agentId, sauce: amt, maxSauce: cap });
      if (!LIVE) { log('dry: SAUCE allowance grant built and signed by both keys offline,', tx.toBytes().length, 'bytes; nothing sent'); return; }
      const r = await submit(tx, client, 'tier SAUCE allowance');
      s.tier_allowance_sauce = amt; writeState(s);
      const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'allowance', body: { token: 'SAUCE', owner: s.treasury, spender: `${agentId} (the agent)`, amount: amt, cap, purpose: 'autonomy tier R11 (sells, policy v3)', signed_by: 'agent + owner (2 of 2)', tx: r.txId } });
      log('tier SAUCE allowance', amt, r.txId, 'trail seq', m.seq);
    }
    else if (cmd === 'sell-setup') {
      // the agent's own account: associate SAUCE and WHBAR (skipped if already associated) and a router allowance on its own SAUCE
      const agentId = client.operatorAccountId.toString(); const f = await readAgentFloat({ agent: agentId });
      const w = await getJson(`${MIRROR}/api/v1/accounts/${agentId}/tokens?token.id=0.0.15058`, undefined, 3);
      const associate = [...(f.associated ? [] : ['SAUCE']), ...((w.tokens || []).length ? [] : ['WHBAR'])];
      const txs = await buildAgentSellSetup({ client, agentKey: keys.agent, agent: agentId, routerSauce: 300, associate });
      if (!LIVE) { log('dry: sell setup built offline:', txs.map(([k, t]) => `${k} ${t.toBytes().length} bytes`).join(', '), '; nothing sent'); return; }
      for (const [k, t] of txs) { const r = await submit(t, client, `sell setup ${k}`); log('sell setup', k, r.txId); }
    }
    else if (cmd === 'float') {
      // the agent buys a SAUCE float for itself with its own HBAR (the treasury is not involved); sells are fronted from it and repaid in SAUCE
      const amt = Number(arg); if (!(amt > 0 && amt <= 3)) throw new Error('usage: float <HBAR 0-3>');
      const q1 = await quote('HBAR', 'SAUCE', amt);
      const { tx } = await buildAutonomousBuy({ client, agentKey: keys.agent, treasury: readState().treasury, proposal: { from: 'HBAR', to: 'SAUCE', amount: amt, max_slippage: 0.02, memo: 'Cosign: agent SAUCE float for autonomous sells' }, liveQuoteRaw: q1.out_raw, gas: 300_000, recipientEvm: keys.agentEvm });
      if (!LIVE) { log('dry: float buy built offline:', amt, 'HBAR ->', q1.out, 'SAUCE to the agent,', tx.toBytes().length, 'bytes; nothing sent'); return; }
      const r = await submit(tx, client, 'agent float'); log('agent float', amt, 'HBAR -> ~', q1.out, 'SAUCE', r.txId);
    }
    else if (cmd === 'signals') {
      const s = readState(); const market = await snapshot();
      console.log(JSON.stringify({ policy: policyFile, market, ...(await readV2Inputs({ agentId: client.operatorAccountId.toString(), treasuryId: s.treasury, market, client })) }, null, 2));
    }
    else if (cmd === 'deposit') {
      // money paid into the treasury: from the operating account (default) or from the separate customer account (--from customer).
      // Anyone can pay in; only both keys pay out.
      const s = readState(); const amt = Number(arg);
      const fi = process.argv.indexOf('--from'); const from = fi > 0 ? process.argv[fi + 1] : 'operator';
      if (!['operator', 'customer'].includes(from)) throw new Error('usage: deposit <HBAR> [--from customer]');
      if (!s.treasury || !(amt > 0 && amt <= 10)) throw new Error('usage: deposit <HBAR 0-10> [--from customer] after setup');
      if (from === 'customer') {
        const c = readCustomerSecret();
        if (s.customer !== c.account) throw new Error(`customer key file names ${c.account}, state.json ${s.customer || 'none'}: run customer-setup`);
        if (c.account === client.operatorAccountId.toString() || c.account === s.treasury) throw new Error('the customer must be a separate account');
        const cc = customerClient(c.account, c.key);
        try {
          const tx = await buildCustomerDeposit({ client: cc, customerKey: c.key, customer: c.account, treasury: s.treasury, hbar: amt, memo: 'Cosign: customer payment into the treasury' });
          if (!LIVE) { log('dry: customer deposit built and signed by the customer key offline,', tx.toBytes().length, 'bytes; payer', c.account, '; nothing sent'); return; }
          const t = await submit(tx, cc, 'customer deposit');
          const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'deposit', body: { from: c.account, payer: 'customer', to: s.treasury, hbar: amt, tx: t.txId, signed_by: 'customer key only' } });
          log('customer deposit', amt, 'HBAR', c.account, '->', s.treasury, t.txId, 'trail seq', m.seq);
        } finally { cc.close(); }
        return;
      }
      const op = client.operatorAccountId.toString();
      const t = await submit(new TransferTransaction().addHbarTransfer(op, new Hbar(-amt)).addHbarTransfer(s.treasury, new Hbar(amt)), client, 'deposit');
      const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'deposit', body: { from: op, payer: 'operator', to: s.treasury, hbar: amt, tx: t.txId } });
      log('deposit', amt, 'HBAR ->', s.treasury, t.txId, 'trail seq', m.seq);
    }
    else if (cmd === 'refund') {
      // money paid OUT of the treasury to the customer (a refund): both keys sign, the agent pays the fee, the trail records it.
      // Send-once: the transaction id is saved in state.json before it is sent; a saved one is never rebuilt (check it on HashScan).
      const s = readState(); const amt = Number(arg);
      if (!s.treasury || !s.customer || !(amt > 0 && amt <= MAX_REFUND_HBAR)) throw new Error(`usage: refund <HBAR 0-${MAX_REFUND_HBAR}> after setup and customer-setup`);
      if (s.refund_pending) throw new Error(`a refund was already sent or attempted (${s.refund_pending.tx}): check ${hashscan('transaction', s.refund_pending.tx)} before anything else`);
      const tx = await buildTreasuryPayment({ client, agentKey: keys.agent, ownerKey: keys.owner, treasury: s.treasury, to: s.customer, hbar: amt, memo: 'Cosign: refund to customer (owner co-signed)' });
      if (!LIVE) { log('dry: refund', amt, 'HBAR', s.treasury, '->', s.customer, 'built and signed by both keys offline,', tx.toBytes().length, 'bytes; nothing sent'); return; }
      s.refund_pending = { tx: tx.transactionId.toString(), hbar: amt, to: s.customer, at: new Date().toISOString() }; writeState(s);
      const r = await submit(tx, client, 'treasury refund');
      const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'payment', body: { from: s.treasury, to: s.customer, hbar: amt, purpose: 'refund to the customer', signed_by: 'agent + owner (2 of 2)', tx: r.txId } });
      const s2 = readState(); s2.refund_pending = { ...s2.refund_pending, done: true, seq: m.seq }; writeState(s2);
      log('refund', amt, 'HBAR', s.treasury, '->', s.customer, r.txId, 'trail seq', m.seq);
    }
    else if (cmd === 'customer-setup') {
      const s = readState(); const fund = Number(arg);
      if (!s.treasury) throw new Error('not set up');
      if (s.customer) { log('customer already set up:', s.customer, hashscan('account', s.customer)); return; }
      const r = await createCustomer({ opClient: client, fund, live: LIVE, send: submit, ledger: (id) => settleTx(id, { waitMs: 60_000 }),
        findByKey: async (pub) => (await getJson(`${MIRROR}/api/v1/accounts?account.publickey=${pub}&limit=2`, undefined, 3)).accounts?.find((a) => a.key?.key === pub)?.account || null });
      if (!r.account) { log('dry:', r.dry); return; }
      if (!LIVE) { log('dry: customer account', r.account, `(${r.resumed}); state.json not changed`); return; }
      s.customer = r.account; writeState(s);
      log('customer account', r.account, r.resumed ? `(${r.resumed})` : `funded with ${fund} HBAR`, hashscan('account', r.account), '(key file written, not printed)');
    }
    else if (cmd === 'resume') { const s = readState(); if (LIVE && s.paused) await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'resume', body: { after: s.paused.id } }); s.paused = null; writeState(s); log('resumed'); }
    else throw new Error(`unknown command ${cmd}`);
  } finally { client.close(); }
}
// run the CLI only when this file is the entry point (the loop imports it)
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

#!/usr/bin/env node
// Cosign agent CLI. Every command is safe to run without COSIGN_LIVE=1: it then builds and signs offline and sends nothing.
//   setup                 create the 2-of-2 treasury and the HCS trail topic, publish the policy hash   (live)
//   propose               market -> model -> live quote -> policy guard -> HCS proposal -> ScheduleCreate (agent signs)
//   approve <id>          owner co-sign (ScheduleSign) -> swap runs -> reconcile against the mirror node -> HCS
//   reject <id>           agent withdraws the schedule (admin key) -> HCS
//   recheck <id>          re-read the ledger for an executed proposal, correct its reconciliation, lift its pause if now ok
//   allow <sauce>         owner + agent sign a capped SAUCE allowance to the router (needed for sells)
//   deposit <hbar>        pay HBAR into the treasury from the operating account (a customer payment; nothing leaves the treasury)
//   resume                owner lifts a pause (after a failed reconciliation)
//   status                print state
// The hourly loop (scripts/loop.mjs) imports doPropose, expireStale and the state helpers from here.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AccountCreateTransaction, KeyList, Hbar, TopicCreateTransaction } from '@hiero-ledger/sdk';
import { snapshot, quote, MIRROR, getJson, DEC, gasPriceTinybar } from './market.mjs';
import { propose } from './brain.mjs';
import { checkProposal, policyHash } from './policy.mjs';
import { planOptions, trailSummary, trailType, SWAP_GAS } from './options.mjs';
import { LIVE, loadKeys, makeClient, submit, buildScheduledSwap, scheduleBuy, cosign, withdraw, trail, estimateBuyGas, approveRouterAllowance, simulateSwap } from './hedera.mjs';
import { TransferTransaction } from '@hiero-ledger/sdk';
import { compare, receivedInTx } from './reconcile.mjs';

const ROOT = new URL('../', import.meta.url);
// COSIGN_DATA_DIR: keep a rehearsal's state and records apart from the real ones (default: data/ in the repo)
const DATA = process.env.COSIGN_DATA_DIR ? pathToFileURL(path.resolve(process.env.COSIGN_DATA_DIR) + '/') : new URL('data/', ROOT);
const PROPS = new URL('proposals/', DATA);
fs.mkdirSync(PROPS, { recursive: true });
const STATE = new URL('state.json', DATA);
const policy = JSON.parse(fs.readFileSync(new URL('policy.json', ROOT)));
const policy_hash = policyHash(policy);
export const readState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE)) : { history: [], paused: null });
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
  const { proposal, model } = process.env.COSIGN_MODEL === 'offline' ? offlineProposal(plan) : await propose({ policy, policy_hash, market, treasury, plan, history: history.map((h) => ({ minutes_ago: Math.round((Date.now() - h.at) / 60e3), hbar_value: h.hbar_value })) });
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
  const rec = { id: `p-${Date.now()}`, created_at: new Date().toISOString(), by: opts.by || 'cli', not_scheduled: blocked, status: guard.ok ? (proposal.action === 'hold' ? 'hold' : blocked ? 'not_scheduled' : 'awaiting_owner') : 'refused_by_guard', model, market, treasury, options: plan, policy: { name: policy.name, hash: policy_hash, rules: policy.rules, limits: policy.limits, target: policy.target }, proposal, chosen_option: option, live_quote: { out: q.out, hbar_value_of_in: q.hbar_value_of_in }, simulation, guard, schedule: null, trail: [], treasury_id: s.treasury || null, topic: s.topic || null };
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
    else if (cmd === 'deposit') {
      // the business pays money into its treasury (here: from the operating account A). Anyone can pay in; only both keys pay out.
      const s = readState(); const amt = Number(arg);
      if (!s.treasury || !(amt > 0 && amt <= 10)) throw new Error('usage: deposit <HBAR 0-10> after setup');
      const op = client.operatorAccountId.toString();
      const t = await submit(new TransferTransaction().addHbarTransfer(op, new Hbar(-amt)).addHbarTransfer(s.treasury, new Hbar(amt)), client, 'deposit');
      const m = await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'deposit', body: { from: op, to: s.treasury, hbar: amt, tx: t.txId } });
      log('deposit', amt, 'HBAR ->', s.treasury, t.txId, 'trail seq', m.seq);
    }
    else if (cmd === 'resume') { const s = readState(); if (LIVE && s.paused) await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'resume', body: { after: s.paused.id } }); s.paused = null; writeState(s); log('resumed'); }
    else throw new Error(`unknown command ${cmd}`);
  } finally { client.close(); }
}
// run the CLI only when this file is the entry point (the loop imports it)
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

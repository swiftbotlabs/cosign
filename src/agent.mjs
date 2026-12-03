#!/usr/bin/env node
// Cosign agent CLI. Every command is safe to run without COSIGN_LIVE=1: it then builds and signs offline and sends nothing.
//   setup                 create the 2-of-2 treasury and the HCS trail topic, publish the policy hash   (live)
//   propose               market -> model -> live quote -> policy guard -> HCS proposal -> ScheduleCreate (agent signs)
//   approve <id>          owner co-sign (ScheduleSign) -> swap runs -> reconcile against the mirror node -> HCS
//   reject <id>           agent withdraws the schedule (admin key) -> HCS
//   recheck <id>          re-read the ledger for an executed proposal, correct its reconciliation, lift its pause if now ok
//   allow <sauce>         owner + agent sign a capped SAUCE allowance to the router (needed for sells)
//   resume                owner lifts a pause (after a failed reconciliation)
//   status                print state
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import { AccountCreateTransaction, KeyList, Hbar, TopicCreateTransaction } from '@hiero-ledger/sdk';
import { snapshot, quote, MIRROR, getJson, DEC } from './market.mjs';
import { propose } from './brain.mjs';
import { checkProposal, policyHash } from './policy.mjs';
import { LIVE, loadKeys, makeClient, submit, buildScheduledSwap, scheduleBuy, cosign, withdraw, trail, estimateBuyGas, approveRouterAllowance } from './hedera.mjs';
import { TransferTransaction } from '@hiero-ledger/sdk';
import { compare, receivedInTx } from './reconcile.mjs';

const ROOT = new URL('../', import.meta.url);
const DATA = new URL('data/', ROOT);
const PROPS = new URL('data/proposals/', ROOT);
fs.mkdirSync(PROPS, { recursive: true });
const STATE = new URL('state.json', DATA);
const policy = JSON.parse(fs.readFileSync(new URL('policy.json', ROOT)));
const policy_hash = policyHash(policy);
const readState = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE)) : { history: [], paused: null });
const writeState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
const recFile = (id) => { if (!/^p-[a-z0-9-]{1,40}$/.test(id)) throw new Error('bad id'); return new URL(`${id}.json`, PROPS); };
const save = (rec) => fs.writeFileSync(recFile(rec.id), JSON.stringify(rec, null, 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const hashscan = (kind, id) => `https://hashscan.io/testnet/${kind}/${id}`;

const keys = loadKeys();
async function operator() {
  const a = await getJson(`${MIRROR}/api/v1/accounts/${keys.agentEvm}`);
  return a.account;
}

async function treasuryBalances(treasury) {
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

async function doPropose(client) {
  const s = readState();
  if (s.paused) throw new Error(`agent is paused since ${s.paused.at}: ${s.paused.reason}. Owner must run "resume".`);
  const treasuryId = s.treasury || '0.0.9999999';
  const market = await snapshot();
  const bal = s.treasury ? await treasuryBalances(s.treasury) : { hbar: Number(process.env.TREASURY_HBAR || 6), sauce: 0 };
  const sv = bal.sauce / market.sauce_per_hbar;
  const treasury = { ...bal, value_in_hbar: +(bal.hbar + sv).toFixed(6), sauce_share_pct: +((sv / (bal.hbar + sv)) * 100).toFixed(2), hbar_to_swap_for_target: +(policy.target.sauce_share * (bal.hbar + sv) - sv).toFixed(6) };
  const history = s.history.filter((h) => h.at > Date.now() - 24 * 3600e3);
  const { proposal, model } = await propose({ policy, policy_hash, market, treasury, history: history.map((h) => ({ minutes_ago: Math.round((Date.now() - h.at) / 60e3), hbar_value: h.hbar_value })) });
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
  const rec = { id: `p-${Date.now()}`, created_at: new Date().toISOString(), status: guard.ok ? (proposal.action === 'hold' ? 'hold' : 'awaiting_owner') : 'refused_by_guard', model, market, treasury, policy: { name: policy.name, hash: policy_hash, rules: policy.rules, limits: policy.limits, target: policy.target }, proposal, live_quote: { out: q.out, hbar_value_of_in: q.hbar_value_of_in }, guard, schedule: null, trail: [], treasury_id: s.treasury || null, topic: s.topic || null };
  save(rec); log('proposal', rec.id, rec.status, JSON.stringify(guard.violations));
  const summary = { id: rec.id, action: proposal?.action, amount: proposal?.amount, from: proposal?.from, to: proposal?.to, expected_out: proposal?.expected_out, model, policy_hash, guard: guard.ok ? 'pass' : guard.violations.map((v) => v.rule) };
  if (!LIVE) {
    if (guard.ok && proposal.action === 'swap') { const { tx } = await buildScheduledSwap({ client, agentKey: keys.agent, treasury: treasuryId, proposal, liveQuoteRaw: q.out_raw }); log('dry: schedule built offline,', tx.toBytes().length, 'bytes; nothing sent'); }
    return rec;
  }
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: guard.ok ? 'proposal' : 'refused', body: summary }));
  if (guard.ok && proposal.action === 'swap') {
    const minOutRaw = (BigInt(q.out_raw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
    const g = proposal.from === 'HBAR' ? await estimateBuyGas({ fromEvm: keys.agentEvm, proposal, minOutRaw }) : { gas: 450_000, estimate: null };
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
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'reconciliation', body: { id, recheck: true, result: got.result, expected: rec.proposal.expected_out, actual: got.received, deviation_pct: c.deviation_pct, ok: c.ok, note: 'corrects the earlier reading (wrong source: parent tx token list)' } }));
  if (c.ok && s.paused?.id === id) {
    rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'resume', body: { after: id, why: 'recheck within tolerance' } }));
    s.paused = null; writeState(s);
  }
  save(rec); log(id, 'recheck', JSON.stringify(rec.schedule.reconciliation), s.paused ? 'still paused' : 'not paused');
}

async function reject(client, id) {
  const s = readState(); const rec = JSON.parse(fs.readFileSync(recFile(id)));
  if (rec.status !== 'awaiting_owner' || !rec.schedule) throw new Error(`proposal ${id} is ${rec.status}`);
  await withdraw({ client, agentKey: keys.agent, scheduleId: rec.schedule.id });
  rec.status = 'rejected_by_owner';
  rec.trail.push(await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'reject', body: { id, schedule: rec.schedule.id } }));
  save(rec); log(id, 'rejected; schedule withdrawn');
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
    else if (cmd === 'reject') await reject(client, arg);
    else if (cmd === 'recheck') await recheck(client, arg);
    else if (cmd === 'allow') {
      const s = readState(); const amt = Number(arg);
      if (!s.treasury || !(amt > 0 && amt <= 1000)) throw new Error('usage: allow <SAUCE 1-1000> after setup');
      const r = await approveRouterAllowance({ client, agentKey: keys.agent, ownerKey: keys.owner, treasury: s.treasury, amount: amt });
      s.allowance_sauce = amt; writeState(s);
      await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'allowance', body: { token: 'SAUCE', spender: '0.0.1414040 (SaucerSwap V2 router)', amount: amt, signed_by: 'agent + owner' } });
      log('router allowance', amt, 'SAUCE', r.txId);
    }
    else if (cmd === 'resume') { const s = readState(); if (LIVE && s.paused) await trail({ client, agentKey: keys.agent, topicId: s.topic, type: 'resume', body: { after: s.paused.id } }); s.paused = null; writeState(s); log('resumed'); }
    else throw new Error(`unknown command ${cmd}`);
  } finally { client.close(); }
}
main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

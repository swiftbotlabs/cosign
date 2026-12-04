#!/usr/bin/env node
// Check Cosign's claims against the ledger. Read-only: public Hedera testnet mirror node, no keys, no account, nothing sent.
//   node scripts/verify-claims.mjs                       core claims (treasury key, trail, schedules, swaps, reconciliation, refusals, limits)
//   node scripts/verify-claims.mjs --loop 6 --identity   also: at least 6 hourly-loop decisions on the trail, and the agent's HCS-14 identity
// Prints PASS/FAIL per claim with the numbers it recomputed; exits 1 if any claim fails (0 checked counts as a fail).
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import { AbiCoder, Interface } from 'ethers';
import { MIRROR, getJson, IDS } from '../src/market.mjs';
import { policyHash } from '../src/policy.mjs';
import { COSIGN } from '../src/identity.mjs';
import { thresholdKey } from '../src/keys.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const LOOP_MIN = opt('--loop') != null ? Number(opt('--loop')) : null;
if (LOOP_MIN != null && !(Number.isInteger(LOOP_MIN) && LOOP_MIN >= 1 && LOOP_MIN <= 1000)) { console.error('usage: --loop <1-1000>'); process.exit(2); }
const policy = JSON.parse(fs.readFileSync(new URL('../policy.json', import.meta.url)));
const PH = policyHash(policy);
const results = [];
const claim = (ok, name, detail) => { results.push({ ok: !!ok, name, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`); return !!ok; };
const tsIso = (ts) => new Date(Number(String(ts).split('.')[0]) * 1000).toISOString().replace('.000Z', 'Z');
const b64hex = (b) => Buffer.from(b, 'base64').toString('hex');

// ---- reads
const acctA = await getJson(`${MIRROR}/api/v1/accounts/${COSIGN.agent}`);
const agentKey = acctA.key?.key;
const treas = await getJson(`${MIRROR}/api/v1/accounts/${COSIGN.treasury}`);
const topic = await getJson(`${MIRROR}/api/v1/topics/${COSIGN.trail}`);
const msgs = [];
for (let url = `${MIRROR}/api/v1/topics/${COSIGN.trail}/messages?limit=100&order=asc`, n = 0; url && n < 50; n++) {
  const r = await getJson(url);
  for (const m of r.messages || []) { let body = null; try { body = JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')); } catch { /* unparsed */ } msgs.push({ seq: m.sequence_number, ts: m.consensus_timestamp, payer: m.payer_account_id, body }); }
  url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
}
console.log(`Cosign claims, checked against the Hedera testnet mirror node (${MIRROR}) at ${new Date().toISOString()}\n`);

// 1 the treasury's key
const tk = treas.key?._type === 'ProtobufEncoded' ? thresholdKey(treas.key.key) : null;
const ownerKey = tk?.keys.find((k) => k !== agentKey);
claim(tk && tk.threshold === 2 && tk.keys.length === 2 && tk.keys.includes(agentKey) && ownerKey,
  `Treasury ${COSIGN.treasury} needs 2 of 2 keys: the agent's and the owner's`,
  tk ? `threshold ${tk.threshold} of ${tk.keys.length} ECDSA keys; agent key (= account ${COSIGN.agent}) ${agentKey?.slice(0, 10)}… is one, owner key ${ownerKey?.slice(0, 10)}… the other` : 'treasury key is not a threshold key');

// 2 the trail: only the agent posts, in order, policy first
const seqOk = msgs.length > 0 && msgs.every((m, i) => m.seq === i + 1);
const allAgent = msgs.length > 0 && msgs.every((m) => m.payer === COSIGN.agent && m.body?.app === 'cosign');
claim(topic.submit_key?.key === agentKey && seqOk && allAgent,
  `Decision trail ${COSIGN.trail}: only the agent key can post; ${msgs.length} messages, sequence 1..${msgs.length} without gaps`,
  `submit key = agent key: ${topic.submit_key?.key === agentKey}; contiguous: ${seqOk}; every message paid by ${COSIGN.agent} and parses as a Cosign record: ${allAgent}`);
const pol = msgs[0]?.body;
claim(pol?.type === 'policy' && pol.policy_hash === PH && pol.treasury === COSIGN.treasury && pol.threshold === '2of2',
  'The policy in this repo (policy.json) is the one the agent published first on the trail',
  `sha256(canonical policy.json) = ${PH.slice(0, 16)}…; trail #1 = ${String(pol?.policy_hash).slice(0, 16)}… (${pol?.type}, treasury ${pol?.treasury}, ${pol?.threshold})`);
const cited = msgs.filter((m) => ['proposal', 'refused', 'hold'].includes(m.body?.type));
claim(cited.length > 0 && cited.every((m) => m.body.policy_hash === PH), `Every decision on the trail cites that policy hash`, `${cited.length} decisions (proposals, refusals, holds), all citing ${PH.slice(0, 12)}…: ${cited.every((m) => m.body.policy_hash === PH)}`);

// 3-5 each schedule the agent created: who signed, when it executed, what the swap paid, and the reconciliation
const router = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function unwrapWHBAR(uint256 amountMinimum, address recipient) payable', 'function refundETH() payable', 'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const longZero = (id) => '0x' + BigInt(id.split('.')[2]).toString(16).padStart(40, '0');
const executed = [];
for (const s of msgs.filter((m) => m.body?.type === 'scheduled')) {
  const id = s.body.id, schId = s.body.schedule;
  const prop = msgs.find((m) => m.body?.type === 'proposal' && m.body.id === id)?.body;
  const sch = await getJson(`${MIRROR}/api/v1/schedules/${schId}`);
  const sigs = (sch.signatures || []).map((x) => ({ key: b64hex(x.public_key_prefix), ts: x.consensus_timestamp }));
  const ownerSig = sigs.find((x) => x.key === ownerKey);
  const agentFirst = sigs.find((x) => x.key === agentKey && x.ts === sch.consensus_timestamp);
  const shape = sch.creator_account_id === COSIGN.agent && sch.payer_account_id === COSIGN.treasury && sch.admin_key?.key === agentKey;
  if (!sch.executed_timestamp) { claim(shape, `Schedule ${schId} (${id}): created by the agent, never executed`, `deleted ${sch.deleted}; signatures ${sigs.length}`); continue; }
  // executed: the owner's signature arrived in the same consensus second as execution, after the agent's at creation
  const sameMoment = ownerSig && Number(ownerSig.ts.split('.')[0]) === Number(sch.executed_timestamp.split('.')[0]);
  const waitedMin = ((Number(sch.executed_timestamp) - Number(sch.consensus_timestamp)) / 60).toFixed(1);
  claim(shape && agentFirst && ownerSig && sameMoment,
    `Schedule ${schId} (${id}): the agent signed at creation; it executed only when the owner's key signed`,
    `payer = treasury, admin = agent key; agent signature ${tsIso(sch.consensus_timestamp)}, owner signature ${ownerSig ? tsIso(ownerSig.ts) : 'none'}, executed ${tsIso(sch.executed_timestamp)} (${waitedMin} min waiting for the owner)`);
  // the swap
  const tx = (await getJson(`${MIRROR}/api/v1/transactions?timestamp=${sch.executed_timestamp}`)).transactions?.[0];
  const cr = await getJson(`${MIRROR}/api/v1/contracts/${IDS.router}/results/${sch.executed_timestamp}`);
  const [calls] = router.decodeFunctionData('multicall', cr.function_parameters);
  const [p] = router.decodeFunctionData('exactInput', calls[0]);
  const buy = prop?.from === 'HBAR';
  const recip = buy ? p.recipient : router.decodeFunctionData('unwrapWHBAR', calls[1])[1];
  const [res] = AbiCoder.defaultAbiCoder().decode(['bytes[]'], cr.call_result);
  const outRaw = AbiCoder.defaultAbiCoder().decode(['uint256'], res[0])[0];
  const decOut = buy ? 6 : 8, decIn = buy ? 8 : 6;
  const out = Number(outRaw) / 10 ** decOut, amtIn = Number(p.amountIn) / 10 ** decIn, minOut = Number(p.amountOutMinimum) / 10 ** decOut;
  const tr = (tx?.transfers || []).find((x) => x.account === COSIGN.treasury)?.amount ?? null;
  const fee = Number(tx?.charged_tx_fee ?? NaN);
  // the treasury's HBAR movement in the ledger's own transfer list: a buy pays amountIn + fee; a sell receives amountOut and pays the fee
  const hbarLegOk = tr != null && (buy ? -tr === Number(p.amountIn) + fee : tr === Number(outRaw) - fee);
  claim(tx?.result === 'SUCCESS' && tx.scheduled === true && tx.entity_id === IDS.router && recip.toLowerCase() === longZero(COSIGN.treasury) && hbarLegOk && prop && Math.abs(amtIn - prop.amount) < 1e-9,
    `Swap for ${id}: ${amtIn} ${prop?.from} -> ${out} ${prop?.to} on the SaucerSwap V2 router, paid by and paid to the treasury`,
    `scheduled CONTRACTCALL ${tx?.result} on ${tx?.entity_id}, gas used ${cr.gas_used}; recipient ${recip.toLowerCase() === longZero(COSIGN.treasury) ? 'treasury' : recip}; amountIn = proposed ${prop?.amount}; minimum ${minOut}; treasury HBAR leg ${tr / 1e8} incl. fee ${fee / 1e8}: ${hbarLegOk ? 'matches' : 'MISMATCH'}`);
  // reconciliation, recomputed: ledger output vs the expected output the agent posted before scheduling
  const recs = msgs.filter((m) => m.body?.type === 'reconciliation' && m.body.id === id);
  const lastRec = recs.at(-1)?.body;
  const dev = prop ? ((out - prop.expected_out) / prop.expected_out) * 100 : NaN;
  const corrected = recs.length > 1 ? ` (earlier reading on the trail: ${recs.slice(0, -1).map((r) => `#${r.seq} said ${r.body.actual}`).join(', ')}; corrected by #${recs.at(-1).seq})` : '';
  claim(lastRec && Math.abs(lastRec.actual - out) < 1e-9 && Math.abs(dev - lastRec.deviation_pct) < 0.001 && out >= minOut,
    `Reconciliation for ${id}: the agent's posted result matches the ledger`,
    `expected ${prop?.expected_out} (trail #${msgs.find((m) => m.body?.type === 'proposal' && m.body.id === id)?.seq}), ledger ${out}, recomputed deviation ${(Math.abs(dev) < 5e-4 ? 0 : dev).toFixed(3)}%, trail says ${lastRec?.deviation_pct}%${corrected}`);
  executed.push({ id, at: Number(sch.executed_timestamp) * 1000, hbar: buy ? amtIn : out });
}
claim(executed.length >= 3, `At least 3 model-chosen swaps executed with both keys`, `${executed.length} executed: ${executed.map((e) => e.id).join(', ')}`);

// 6 the policy limits held on what actually executed (amounts from the ledger, times from consensus)
const L = policy.limits;
const per = executed.every((e) => e.hbar <= L.max_per_move_hbar);
const day = executed.every((e) => executed.filter((x) => x.at <= e.at && x.at > e.at - 24 * 3600e3).reduce((s, x) => s + x.hbar, 0) <= L.max_per_day_hbar);
const gaps = executed.slice(1).map((e, i) => (e.at - executed[i].at) / 60e3);
claim(executed.length > 0 && per && day && gaps.every((g) => g >= L.cooldown_minutes),
  `Executed moves stayed inside the policy: <= ${L.max_per_move_hbar} HBAR each (R2), <= ${L.max_per_day_hbar} HBAR per 24 h (R3), >= ${L.cooldown_minutes} min apart (R5)`,
  `HBAR value per move ${executed.map((e) => e.hbar.toFixed(4)).join(', ')}; minutes between moves ${gaps.map((g) => g.toFixed(0)).join(', ')}`);

// 7 refusals: on the record, and never scheduled
const refused = msgs.filter((m) => m.body?.type === 'refused');
const neverScheduled = refused.every((r) => !msgs.some((m) => m.body?.type === 'scheduled' && m.body.id === r.body.id));
claim(refused.length > 0 && neverScheduled,
  `The guard's refusals are on the trail, and nothing was scheduled for them`,
  refused.map((r) => `#${r.seq} ${tsIso(r.ts)} ${r.body.action} ${r.body.amount} ${r.body.from}->${r.body.to} said ${r.body.expected_out}${r.body.live_quote != null ? ` vs quote ${r.body.live_quote}` : ''}: refused ${[].concat(r.body.guard).join(',')} (${r.body.model})`).join('\n      ') || 'none');

// 8 the hourly loop (optional: --loop N)
const holds = msgs.filter((m) => m.body?.by === 'loop' && ['hold', 'proposal', 'refused'].includes(m.body?.type));
if (LOOP_MIN != null) {
  const span = holds.length > 1 ? ((Number(holds.at(-1).ts) - Number(holds[0].ts)) / 3600).toFixed(1) : '0';
  claim(holds.length >= LOOP_MIN, `The agent runs on a schedule: at least ${LOOP_MIN} hourly-loop decisions on the trail`,
    `${holds.length} loop decisions (${holds.filter((m) => m.body.type === 'hold').length} holds) over ${span} h, #${holds[0]?.seq ?? '-'} to #${holds.at(-1)?.seq ?? '-'}`);
} else console.log(`INFO  hourly-loop decisions on the trail so far: ${holds.length} (check with --loop N)`);

// 9 identity (optional: --identity)
if (args.includes('--identity')) {
  const { checkIdentity } = await import('./identity.mjs');
  const c = await checkIdentity();
  claim(c.ok, `The agent has an on-chain identity: HCS-14 UAID in an HCS-11 profile (HCS-1) on account ${COSIGN.agent}`, c.lines.join('\n      '));
}

const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} claims PASS${fails ? `, ${fails} FAIL` : ''}`);
if (!results.length || fails) process.exitCode = 1;

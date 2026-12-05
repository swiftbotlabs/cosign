#!/usr/bin/env node
// Check Cosign's claims against the ledger. Read-only: public Hedera testnet mirror node, no keys, no account, nothing sent.
//   node scripts/verify-claims.mjs                       core claims (treasury key, trail, schedules, swaps, reconciliation, refusals, limits,
//                                                        and any owner rejection on the trail)
//   node scripts/verify-claims.mjs --loop 6 --identity   also: at least 6 loop decisions on the trail, and the agent's HCS-14 identity
//   --reject                                             also: at least one owner rejection on the trail (fails if there is none)
//   --autonomy N / --override N / --risk N               policy v2: at least N autonomous moves (each checked on the ledger, and the
//                                                        allowance cap held on every approved debit), N overrides of the band rule,
//                                                        N paid risk-agent signals (signature and payment checked). v2 records found on
//                                                        the trail are always checked; these flags also require a minimum count.
//   --x402 N                                             at least N risk signals paid over the x402-style endpoint (the payment memo binds
//                                                        the server's nonce the decision names; plus every check of a paid signal)
//   --customer N                                         at least N deposits paid by the separate customer account (its own key and fee,
//                                                        exact amount to the treasury; customer deposits on the trail are always checked)
//   --md                                                 print Markdown instead: every timestamp, id and trail number links to HashScan
//   --md --readme                                        also replace the block between <!-- claims:start --> and <!-- claims:end -->
//                                                        in README.md (refused unless every claim passes)
// Prints PASS/FAIL per claim with the numbers it recomputed; exits 1 if any claim fails (0 checked counts as a fail).
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import { AbiCoder, Interface } from 'ethers';
import { MIRROR, getJson, IDS } from '../src/market.mjs';
import { policyHash } from '../src/policy.mjs';
import { COSIGN } from '../src/identity.mjs';
import { thresholdKey } from '../src/keys.mjs';
import { checkRejection, formatter, mirrorTxId } from '../src/claims.mjs';
import { checkPolicyChain, checkAutonomous, checkAutonomousSell, checkSauceAllowanceUse, checkAllowanceUse, checkAutonomousUnique, checkOverride, checkRiskPayment } from '../src/claims-v2.mjs';
import { checkX402Payment, checkX402v2Payment, checkCustomerDeposit } from '../src/claims-r5.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const LOOP_MIN = opt('--loop') != null ? Number(opt('--loop')) : null;
if (LOOP_MIN != null && !(Number.isInteger(LOOP_MIN) && LOOP_MIN >= 1 && LOOP_MIN <= 1000)) { console.error('usage: --loop <1-1000>'); process.exit(2); }
const MD = args.includes('--md'), README = args.includes('--readme');
if (README && !MD) { console.error('--readme needs --md'); process.exit(2); }
const policy = JSON.parse(fs.readFileSync(new URL('../policy.json', import.meta.url)));
const PH = policyHash(policy);
const policyV2 = JSON.parse(fs.readFileSync(new URL('../policy-v2.json', import.meta.url)));
const policyV3 = JSON.parse(fs.readFileSync(new URL('../policy-v3.json', import.meta.url)));
const KNOWN = { [PH]: 'policy.json', [policyHash(policyV2)]: 'policy-v2.json', [policyHash(policyV3)]: 'policy-v3.json' };
const POLICIES = { [PH]: policy, [policyHash(policyV2)]: policyV2, [policyHash(policyV3)]: policyV3 };
const needN = (k) => { const v = opt(k); if (v == null) return null; const n = Number(v); if (!(Number.isInteger(n) && n >= 1 && n <= 1000)) { console.error(`usage: ${k} <1-1000>`); process.exit(2); } return n; };
const AUTO_MIN = needN('--autonomy'), OVR_MIN = needN('--override'), RISK_MIN = needN('--risk'), X402_MIN = needN('--x402'), X402V2_MIN = needN('--x402v2'), CUST_MIN = needN('--customer');
const results = [];
const DECISION_TYPES = ['proposal', 'refused', 'hold'];
const out = [];
const print = (s) => { if (MD) out.push(s); else console.log(s); };
const notes = []; // Markdown: informational lines go under the numbered list
const note = (text, mdText) => { if (MD) notes.push(mdText); else console.log(text); };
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
const known = { [COSIGN.agent]: 'account', [COSIGN.treasury]: 'account', [COSIGN.trail]: 'topic', [IDS.router]: 'contract' };
const F = formatter({ md: MD, msgs, known });
const { ts: T, ent: E, seq: S, link: L, safe } = F;
const ACC = (id) => E('account', id), TOP = (id) => E('topic', id), SCH = (id) => E('schedule', id);
const claim = (ok, name, detail) => {
  results.push({ ok: !!ok, name, detail });
  if (MD) print(`${results.length}. **${ok ? 'PASS' : 'FAIL'}** ${name}  \n   ${String(detail).split('\n').map((l) => l.trim()).join('  \n   ')}`);
  else print(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
  return !!ok;
};
const startedAt = new Date().toISOString();
if (!MD) print(`Cosign claims, checked against the Hedera testnet mirror node (${MIRROR}) at ${startedAt}\n`);

// 1 the treasury's key
const tk = treas.key?._type === 'ProtobufEncoded' ? thresholdKey(treas.key.key) : null;
const ownerKey = tk?.keys.find((k) => k !== agentKey);
claim(tk && tk.threshold === 2 && tk.keys.length === 2 && tk.keys.includes(agentKey) && ownerKey,
  `Treasury ${ACC(COSIGN.treasury)} needs 2 of 2 keys: the agent's and the owner's`,
  tk ? `threshold ${tk.threshold} of ${tk.keys.length} ECDSA keys; agent key (= account ${ACC(COSIGN.agent)}) ${agentKey?.slice(0, 10)}… is one, owner key ${ownerKey?.slice(0, 10)}… the other` : 'treasury key is not a threshold key');

// 2 the trail: only the agent posts, in order, policy first
const seqOk = msgs.length > 0 && msgs.every((m, i) => m.seq === i + 1);
const allAgent = msgs.length > 0 && msgs.every((m) => m.payer === COSIGN.agent && m.body?.app === 'cosign');
claim(topic.submit_key?.key === agentKey && seqOk && allAgent,
  `Decision trail ${TOP(COSIGN.trail)}: only the agent key can post; ${msgs.length} messages, sequence 1..${msgs.length} without gaps`,
  `submit key = agent key: ${topic.submit_key?.key === agentKey}; contiguous: ${seqOk}; every message paid by ${ACC(COSIGN.agent)} and parses as a Cosign record: ${allAgent}`);
const pol = msgs[0]?.body;
claim(pol?.type === 'policy' && pol.policy_hash === PH && pol.treasury === COSIGN.treasury && pol.threshold === '2of2',
  'The policy in this repo (policy.json) is the one the agent published first on the trail',
  `sha256(canonical policy.json) = ${PH.slice(0, 16)}…; trail ${S(1)} = ${safe(String(pol?.policy_hash).slice(0, 16))}… (${safe(pol?.type)}, treasury ${safe(pol?.treasury)}, ${safe(pol?.threshold)})`);
// every decision cites the policy in force when it was made; any later policy is a file in this repo and signed by the owner key
const chain = checkPolicyChain({ msgs, known: KNOWN, ownerKey });
const later = chain.policies.slice(1);
claim(chain.ok, later.length ? `Every decision on the trail cites the policy in force; each policy change is signed by the owner key` : `Every decision on the trail cites that policy hash`,
  `${chain.decisions.length} decisions (proposals, refusals, holds)` + (later.length
    ? `; policies: ${chain.policies.map((p) => `${S(p.seq)} ${safe(p.file || 'UNKNOWN')} ${safe(String(p.hash).slice(0, 12))}…${p.first ? '' : ` owner signature ${p.signed ? 'valid' : 'INVALID'}`}`).join(', ')}`
    : `, all citing ${PH.slice(0, 12)}…`) + `: ${chain.badDecisions.length ? `MISMATCH at ${chain.badDecisions.map((d) => S(d.seq)).join(', ')}` : 'true'}`);

// 3-5 each schedule the agent created: who signed, when it executed, what the swap paid, and the reconciliation
const router = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function unwrapWHBAR(uint256 amountMinimum, address recipient) payable', 'function refundETH() payable', 'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const longZero = (id) => '0x' + BigInt(id.split('.')[2]).toString(16).padStart(40, '0');
const executed = [];
const schedules = new Map();
const getSchedule = async (id) => { if (!schedules.has(id)) schedules.set(id, await getJson(`${MIRROR}/api/v1/schedules/${id}`)); return schedules.get(id); };
for (const s of msgs.filter((m) => m.body?.type === 'scheduled')) {
  const id = s.body.id, schId = s.body.schedule;
  if (!/^p-[a-z0-9-]{1,40}$/.test(String(id)) || !/^0\.0\.\d+$/.test(String(schId))) { claim(false, `Trail ${S(s.seq)}: a scheduled message with a malformed id`, 'refusing to read it'); continue; }
  const prop = msgs.find((m) => m.body?.type === 'proposal' && m.body.id === id)?.body;
  const sch = await getSchedule(schId);
  const sigs = (sch.signatures || []).map((x) => ({ key: b64hex(x.public_key_prefix), ts: x.consensus_timestamp }));
  const ownerSig = sigs.find((x) => x.key === ownerKey);
  const agentFirst = sigs.find((x) => x.key === agentKey && x.ts === sch.consensus_timestamp);
  const shape = sch.creator_account_id === COSIGN.agent && sch.payer_account_id === COSIGN.treasury && sch.admin_key?.key === agentKey;
  if (!sch.executed_timestamp) { claim(shape, `Schedule ${SCH(schId)} (${id}): created by the agent, never executed`, `deleted ${sch.deleted}; signatures ${sigs.length}`); continue; }
  // executed: the owner's signature arrived in the same consensus second as execution, after the agent's at creation
  const sameMoment = ownerSig && Number(ownerSig.ts.split('.')[0]) === Number(sch.executed_timestamp.split('.')[0]);
  const waitedMin = ((Number(sch.executed_timestamp) - Number(sch.consensus_timestamp)) / 60).toFixed(1);
  claim(shape && agentFirst && ownerSig && sameMoment,
    `Schedule ${SCH(schId)} (${id}): the agent signed at creation; it executed only when the owner's key signed`,
    `payer = treasury, admin = agent key; agent signature ${T(sch.consensus_timestamp)}, owner signature ${ownerSig ? T(ownerSig.ts) : 'none'}, executed ${T(sch.executed_timestamp)} (${waitedMin} min waiting for the owner)`);
  // the swap (a read that fails is a failed claim, not a crash)
  try {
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
    `Swap for ${id}: ${amtIn} ${safe(prop?.from)} -> ${out} ${safe(prop?.to)} on the SaucerSwap V2 router, paid by and paid to the treasury`,
    `scheduled ${L('CONTRACTCALL', `https://hashscan.io/testnet/transaction/${sch.executed_timestamp}`)} ${tx?.result} on ${E('contract', tx?.entity_id)}, gas used ${cr.gas_used}; recipient ${recip.toLowerCase() === longZero(COSIGN.treasury) ? 'treasury' : recip}; amountIn = proposed ${prop?.amount}; minimum ${minOut}; treasury HBAR leg ${tr / 1e8} incl. fee ${fee / 1e8}: ${hbarLegOk ? 'matches' : 'MISMATCH'}`);
  // reconciliation, recomputed: ledger output vs the expected output the agent posted before scheduling
  const recs = msgs.filter((m) => m.body?.type === 'reconciliation' && m.body.id === id);
  const lastRec = recs.at(-1)?.body;
  const dev = prop ? ((out - prop.expected_out) / prop.expected_out) * 100 : NaN;
  const corrected = recs.length > 1 ? ` (earlier reading on the trail: ${recs.slice(0, -1).map((r) => `${S(r.seq)} said ${safe(r.body.actual)}`).join(', ')}; corrected by ${S(recs.at(-1).seq)})` : '';
  claim(lastRec && Math.abs(lastRec.actual - out) < 1e-9 && Math.abs(dev - lastRec.deviation_pct) < 0.001 && out >= minOut,
    `Reconciliation for ${id}: the agent's posted result matches the ledger`,
    `expected ${prop?.expected_out} (trail ${S(msgs.find((m) => m.body?.type === 'proposal' && m.body.id === id)?.seq)}), ledger ${out}, recomputed deviation ${(Math.abs(dev) < 5e-4 ? 0 : dev).toFixed(3)}%, trail says ${safe(lastRec?.deviation_pct)}%${corrected}`);
  executed.push({ id, at: Number(sch.executed_timestamp) * 1000, hbar: buy ? amtIn : out, policy: POLICIES[prop?.policy_hash] || policy });
  } catch (e) { claim(false, `Swap for ${id}: read back from the mirror node`, `could not read or decode it: ${safe(String(e.message).slice(0, 160))}`); }
}
claim(executed.length >= 3, `At least 3 model-chosen swaps executed with both keys`, `${executed.length} executed: ${executed.map((e) => e.id).join(', ')}`);

// 5b autonomous moves (policy v2, R11): the agent's own swap paid the treasury, then one approved repayment of exactly its input
const autos = msgs.filter((m) => m.body?.type === 'autonomous' && m.body.ok === true);
const autoFails = msgs.filter((m) => m.body?.type === 'autonomous' && m.body.ok === false);
const grants = msgs.filter((m) => m.body?.type === 'allowance' && m.body.token === 'HBAR');
const treasuryEvm = longZero(COSIGN.treasury);
const autoExec = [];
for (const a of autos) {
  try {
    const sid = mirrorTxId(a.body.swap_tx), rid = mirrorTxId(a.body.reimburse_tx);
    const swapTx = sid ? (await getJson(`${MIRROR}/api/v1/transactions/${sid}`)).transactions?.find((t) => t.name === 'CONTRACTCALL') : null;
    let result = null;
    if (swapTx) {
      const cr = await getJson(`${MIRROR}/api/v1/contracts/results/${sid}`);
      const [calls] = router.decodeFunctionData('multicall', cr.function_parameters);
      const [p] = router.decodeFunctionData('exactInput', calls[0]);
      const [res] = AbiCoder.defaultAbiCoder().decode(['bytes[]'], cr.call_result);
      result = { recipient: p.recipient, amountInRaw: p.amountIn.toString(), outRaw: AbiCoder.defaultAbiCoder().decode(['uint256'], res[0])[0].toString() };
    }
    const reimb = rid ? (await getJson(`${MIRROR}/api/v1/transactions/${rid}`)).transactions?.find((t) => t.name === 'CRYPTOTRANSFER') : null;
    const pol = POLICIES[chain.hashAt(a.seq)] || policyV2;
    if (a.body.from === 'SAUCE') {
      // policy v3 autonomous sell: swap paid to the agent, then the proceeds to the treasury, then the approved SAUCE repayment
      const pid = mirrorTxId(a.body.proceeds_tx);
      const proceeds = pid ? (await getJson(`${MIRROR}/api/v1/transactions/${pid}`)).transactions?.find((t) => t.name === 'CRYPTOTRANSFER') : null;
      const agentEvm = acctA.evm_address;
      const c = checkAutonomousSell({ msg: a, swap: swapTx ? { tx: swapTx, result } : null, proceeds, reimb, ids: { agent: COSIGN.agent, treasury: COSIGN.treasury, router: IDS.router, sauce: IDS.sauce }, tierMaxHbar: pol.autonomy?.max_move_hbar ?? 0, agentEvm });
      const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
      claim(c.ok, `Autonomous sell for ${safe(a.body.id)}: ${safe(a.body.amount)} SAUCE -> ${safe(a.body.out)} HBAR on the agent key alone; the treasury got the HBAR before it repaid the SAUCE from its allowance`,
        `swap ${swapTx ? L('CONTRACTCALL', `https://hashscan.io/testnet/transaction/${swapTx.consensus_timestamp}`) : 'not found'} ${swapTx ? T(swapTx.consensus_timestamp) : ''} sent by ${ACC(COSIGN.agent)}; ` +
        `proceeds ${proceeds ? L('transfer', `https://hashscan.io/testnet/transaction/${proceeds.consensus_timestamp}`) : 'not found'} ${proceeds ? T(proceeds.consensus_timestamp) : ''}; ` +
        `repaid by ${reimb ? L('approved SAUCE transfer', `https://hashscan.io/testnet/transaction/${reimb.consensus_timestamp}`) : 'no transfer found'} ${reimb ? T(reimb.consensus_timestamp) : ''}; trail ${S(a.seq)}${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
      if (c.ok) autoExec.push({ id: a.body.id, at: Number(swapTx.consensus_timestamp) * 1000, hbar: a.body.out, rid, policy: pol, route: 'autonomous' });
      continue;
    }
    const c = checkAutonomous({ msg: a, swap: swapTx ? { tx: swapTx, result } : null, reimb, ids: { agent: COSIGN.agent, treasury: COSIGN.treasury, router: IDS.router }, tierMaxHbar: pol.autonomy?.max_move_hbar ?? 0, treasuryEvm });
    const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
    claim(c.ok, `Autonomous move for ${safe(a.body.id)}: ${safe(a.body.amount)} HBAR -> ${safe(a.body.out)} SAUCE on the agent key alone, paid to the treasury, then repaid from the allowance`,
      `swap ${swapTx ? L('CONTRACTCALL', `https://hashscan.io/testnet/transaction/${swapTx.consensus_timestamp}`) : 'not found'} ${swapTx ? T(swapTx.consensus_timestamp) : ''} sent by ${ACC(COSIGN.agent)}, recipient ${result ? (String(result.recipient).toLowerCase() === treasuryEvm ? 'treasury' : safe(result.recipient)) : '?'}; ` +
      `repaid by ${reimb ? L('approved transfer', `https://hashscan.io/testnet/transaction/${reimb.consensus_timestamp}`) : 'no transfer found'} ${reimb ? T(reimb.consensus_timestamp) : ''}; trail ${S(a.seq)}${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
    if (c.ok) autoExec.push({ id: a.body.id, at: Number(swapTx.consensus_timestamp) * 1000, hbar: a.body.amount, rid, policy: pol, route: 'autonomous' });
  } catch (e) { claim(false, `Autonomous move for ${safe(a.body.id)}: read back from the mirror node`, `could not read or decode it: ${safe(String(e.message).slice(0, 160))}`); }
}

// 6 the policy limits held on what actually executed (amounts from the ledger, times from consensus)
// limits of the policy each move was proposed under (v1 for the moves before a switch to v2); autonomous moves count toward R3/R5 too
const Lm = policy.limits;
const moves = [...executed, ...autoExec].sort((x, y) => x.at - y.at);
const per = moves.every((e) => e.hbar <= e.policy.limits.max_per_move_hbar);
const day = moves.every((e) => moves.filter((x) => x.at <= e.at && x.at > e.at - 24 * 3600e3).reduce((s, x) => s + x.hbar, 0) <= e.policy.limits.max_per_day_hbar);
const gaps = moves.slice(1).map((e, i) => (e.at - moves[i].at) / 60e3);
const gapsOk = moves.slice(1).every((e, i) => gaps[i] >= e.policy.limits.cooldown_minutes);
claim(executed.length > 0 && per && day && gapsOk,
  `Executed moves stayed inside the policy: <= ${Lm.max_per_move_hbar} HBAR each (R2), <= ${Lm.max_per_day_hbar} HBAR per 24 h (R3), >= ${Lm.cooldown_minutes} min apart (R5)`,
  `HBAR value per move ${moves.map((e) => `${e.hbar.toFixed(4)}${e.route ? ' (autonomous)' : ''}`).join(', ')}; minutes between moves ${gaps.map((g) => g.toFixed(0)).join(', ')}; limits of the policy each move was made under`);

// 7 refusals: on the record, and never scheduled
const refused = msgs.filter((m) => m.body?.type === 'refused');
const neverScheduled = refused.every((r) => !msgs.some((m) => m.body?.type === 'scheduled' && m.body.id === r.body.id));
claim(refused.length > 0 && neverScheduled,
  `The guard's refusals are on the trail, and nothing was scheduled for them`,
  refused.map((r) => `${S(r.seq)} ${T(r.ts)} ${safe(r.body.action)} ${safe(r.body.amount)} ${safe(r.body.from)}->${safe(r.body.to)} said ${safe(r.body.expected_out)}${r.body.live_quote != null ? ` vs quote ${safe(r.body.live_quote)}` : ''}: refused ${safe([].concat(r.body.guard).join(','))} (${safe(r.body.model)})`).join('\n      ') || 'none');

// 7b owner rejections: the agent deleted the schedule, it never executed, the owner never signed, the rejection is on the trail
const rejects = msgs.filter((m) => m.body?.type === 'reject');
for (const rj of rejects) {
  const schId = String(rj.body.schedule || '');
  if (!/^0\.0\.\d+$/.test(schId)) { claim(false, `Owner rejection ${S(rj.seq)}: names no valid schedule`, 'malformed reject message'); continue; }
  const sch = await getSchedule(schId);
  // the delete transaction: from the trail's delete_tx if present, else the agent account's ScheduleDelete for this schedule
  let delTx = null;
  const tid = mirrorTxId(rj.body.delete_tx);
  if (tid) delTx = (await getJson(`${MIRROR}/api/v1/transactions/${tid}`).catch(() => ({}))).transactions?.find((t) => t.name === 'SCHEDULEDELETE') || null;
  if (!delTx) delTx = (await getJson(`${MIRROR}/api/v1/transactions?account.id=${COSIGN.agent}&transactiontype=SCHEDULEDELETE&limit=100&order=desc`)).transactions?.find((t) => t.entity_id === schId) || null;
  const c = checkRejection({ rej: rj, msgs, sch, delTx, ids: { agent: COSIGN.agent, treasury: COSIGN.treasury, agentKey, ownerKey } });
  const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
  claim(c.ok, `Owner rejection of ${safe(rj.body.id)}: schedule ${SCH(schId)} was deleted by the agent and never executed; the rejection is on the trail`,
    `proposal ${c.proposal ? S(c.proposal.seq) : 'missing'}, scheduled ${c.scheduled ? S(c.scheduled.seq) : 'missing'} ${sch?.consensus_timestamp ? T(sch.consensus_timestamp) : ''}; ` +
    `${delTx ? `${L('ScheduleDelete', `https://hashscan.io/testnet/transaction/${delTx.consensus_timestamp}`)} ${delTx.result} ${T(delTx.consensus_timestamp)}` : 'no ScheduleDelete found'}; ` +
    `deleted ${sch?.deleted}, executed ${sch?.executed_timestamp ? T(sch.executed_timestamp) : 'never'}, signatures ${(sch?.signatures || []).length} (owner: ${(sch?.signatures || []).some((x) => b64hex(x.public_key_prefix) === ownerKey) ? 'signed' : 'never'}); ` +
    `reject ${S(rj.seq)} ${T(rj.ts)}${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
}
if (args.includes('--reject')) claim(rejects.length >= 1, 'At least one owner rejection on the trail', `${rejects.length} reject message(s)${rejects.length ? `: ${rejects.map((r) => S(r.seq)).join(', ')}` : ''}`);
else if (!rejects.length) note('INFO  no owner rejection on the trail yet (checked when one exists; --reject requires one)', 'No owner rejection on the trail yet (it is checked when one exists; `--reject` requires one).');

// 7c policy v2: autonomous moves, the allowance cap, overrides, paid risk signals (checked whenever they are on the trail)
if (autoFails.length) note(`INFO  autonomous moves that failed and were posted as failed: ${autoFails.map((m) => `#${m.seq}`).join(', ')}`, `Autonomous moves posted as failed: ${autoFails.map((m) => S(m.seq)).join(', ')}.`);
if (grants.length || autos.length || AUTO_MIN != null) {
  const al = (await getJson(`${MIRROR}/api/v1/accounts/${COSIGN.treasury}/allowances/crypto?spender.id=${COSIGN.agent}`)).allowances?.find((x) => x.spender === COSIGN.agent) || null;
  const debits = [];
  for (let url = `${MIRROR}/api/v1/transactions?account.id=${COSIGN.treasury}&transactiontype=CRYPTOTRANSFER&limit=100&order=asc`, n = 0; url && n < 20; n++) {
    const r = await getJson(url);
    for (const t of r.transactions || []) for (const x of t.transfers || []) if (x.account === COSIGN.treasury && x.amount < 0) debits.push({ ...x, consensus_timestamp: t.consensus_timestamp, transaction_id: t.transaction_id, scheduled: t.scheduled === true, nonce: Number(t.nonce || 0) });
    url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
  }
  const reimbIds = new Set(autos.map((a) => mirrorTxId(a.body.reimburse_tx)).filter(Boolean));
  const c = checkAllowanceUse({ debits, allowance: al, reimbTxIds: reimbIds, tierMaxHbar: policyV2.autonomy.max_move_hbar, capHbar: policyV2.autonomy.max_allowance_hbar, spender: COSIGN.agent });
  const u = checkAutonomousUnique(autos.map((m) => m.body));
  if (!u.ok) c.ok = false, c.checks.push(...u.checks.filter(([, ok]) => !ok));
  const lastGrant = grants.at(-1);
  const grantMatches = !!(al && lastGrant && Math.round(lastGrant.body.amount * 1e8) === al.amount_granted);
  const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
  claim(c.ok && grantMatches, `Autonomy tier: the treasury granted the agent ${al ? al.amount_granted / 1e8 : 0} HBAR on the ledger (cap ${policyV2.autonomy.max_allowance_hbar}); no autonomous move went above it`,
    `allowance ${ACC(COSIGN.treasury)} -> ${ACC(COSIGN.agent)}: granted ${al ? al.amount_granted / 1e8 : 'none'} HBAR ${al?.timestamp?.from ? T(al.timestamp.from) : ''}, left ${al ? al.amount / 1e8 : '-'}; grant on the trail ${lastGrant ? S(lastGrant.seq) : 'missing'} (${grantMatches ? 'matches' : 'MISMATCH'}); ` +
    `${c.approved} approved debit(s) of the treasury, ${c.used_hbar} HBAR since the grant, each <= tier ${policyV2.autonomy.max_move_hbar} HBAR${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
}
const sauceGrants = msgs.filter((m) => m.body?.type === 'allowance' && m.body.token === 'SAUCE' && /the agent/.test(String(m.body.spender || '')));
if (sauceGrants.length) {
  // policy v3: the treasury's SAUCE allowance to the agent, and every approved SAUCE debit of the treasury is a sell's repayment
  const al = (await getJson(`${MIRROR}/api/v1/accounts/${COSIGN.treasury}/allowances/tokens?spender.id=${COSIGN.agent}&token.id=${IDS.sauce}`)).allowances?.find((x) => x.spender === COSIGN.agent) || null;
  const debits = [];
  for (let url = `${MIRROR}/api/v1/transactions?account.id=${COSIGN.treasury}&transactiontype=CRYPTOTRANSFER&limit=100&order=asc`, n = 0; url && n < 20; n++) {
    const r = await getJson(url);
    for (const t of r.transactions || []) for (const x of t.token_transfers || []) if (x.token_id === IDS.sauce && x.account === COSIGN.treasury && Number(x.amount) < 0) debits.push({ ...x, amount: Number(x.amount), consensus_timestamp: t.consensus_timestamp, transaction_id: t.transaction_id, scheduled: t.scheduled === true, nonce: Number(t.nonce || 0) });
    url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
  }
  const reimbIds = new Set(autos.filter((m) => m.body.from === 'SAUCE').map((m) => mirrorTxId(m.body.reimburse_tx)).filter(Boolean));
  const c = checkSauceAllowanceUse({ debits, allowance: al, reimbTxIds: reimbIds, capSauce: policyV3.autonomy.max_allowance_sauce, spender: COSIGN.agent });
  const last = sauceGrants.at(-1);
  const grantMatches = !!(al && Math.round(last.body.amount * 1e6) === al.amount_granted);
  const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
  claim(c.ok && grantMatches, `Autonomy tier (sells): the treasury granted the agent ${al ? al.amount_granted / 1e6 : 0} SAUCE on the ledger (cap ${policyV3.autonomy.max_allowance_sauce}); every SAUCE it drew was a sell's repayment`,
    `allowance ${ACC(COSIGN.treasury)} -> ${ACC(COSIGN.agent)}: granted ${al ? al.amount_granted / 1e6 : 'none'} SAUCE, left ${al ? al.amount / 1e6 : '-'}; grant on the trail ${S(last.seq)}; ${c.approved} approved SAUCE debit(s), ${c.used_sauce} SAUCE since the grant${grantMatches ? '' : '\nFAILED: the newest grant on the trail does not match the ledger'}${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
}
if (AUTO_MIN != null) claim(autoExec.length >= AUTO_MIN, `At least ${AUTO_MIN} autonomous move(s) checked on the ledger`, `${autoExec.length}: ${autoExec.map((e) => e.id).join(', ') || 'none'}`);

const ovr = msgs.filter((m) => m.body?.type === 'override');
let ovrOk = 0;
for (const o of ovr) {
  const c = checkOverride({ msg: o, msgs });
  if (c.ok) ovrOk++;
  const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
  claim(c.ok, `Override ${S(o.seq)} (${safe(o.body.id)}): the model chose ${safe(o.body.model)} where the band rule said ${safe(o.body.band_rule)}`,
    `decision ${c.decision ? S(c.decision.seq) : 'missing'} (${safe(o.body.decision)}), drivers ${safe((o.body.drivers || []).join(', '))}, signals ${safe(JSON.stringify(o.body.signals || {}))}, guard ${safe([].concat(o.body.guard).join(','))}${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
}
if (OVR_MIN != null) claim(ovrOk >= OVR_MIN, `At least ${OVR_MIN} decision(s) where the model overrode the band rule`, `${ovrOk} override(s)`);

const paid = msgs.filter((m) => DECISION_TYPES.includes(m.body?.type) && m.body.paid);
const regMsg = msgs.filter((m) => m.body?.type === 'risk-agent').at(-1);
let riskOk = 0, x402Ok = 0, x402v2Ok = 0;
if (paid.length || regMsg || RISK_MIN != null || X402_MIN != null) {
  const reg = regMsg?.body || null;
  const riskMsgs = new Map();
  if (reg?.topic && /^0\.0\.\d+$/.test(reg.topic)) {
    const t = await getJson(`${MIRROR}/api/v1/topics/${reg.topic}`).catch(() => null);
    claim(!!(t && t.submit_key?.key === reg.public_key), `A second agent: the risk agent ${ACC(reg.account)} publishes signed signals on its own topic ${TOP(reg.topic)}`,
      `registered on the trail ${S(regMsg.seq)}; topic submit key = the risk agent's registered key: ${t?.submit_key?.key === reg.public_key}`);
    for (let url = `${MIRROR}/api/v1/topics/${reg.topic}/messages?limit=100&order=asc`, n = 0; url && n < 20; n++) {
      const r = await getJson(url);
      for (const m of r.messages || []) { let body = null; try { body = JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')); } catch { /* unparsed */ } riskMsgs.set(m.sequence_number, { seq: m.sequence_number, ts: m.consensus_timestamp, payer: m.payer_account_id, body }); }
      url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
    }
  }
  const seenSeq = new Set(), seenTx = new Set();
  for (const d of paid) {
    const pid = mirrorTxId(d.body.paid);
    const pay = pid ? (await getJson(`${MIRROR}/api/v1/transactions/${pid}`).catch(() => ({}))).transactions?.find((t) => t.name === 'CRYPTOTRANSFER') || null : null;
    const seq = Number((/@(\d+)$/.exec(String(d.body.sig?.risk || '')) || [])[1]);
    const viaX = d.body.x402 != null;
    const v2 = d.body.x402 === 'v2';
    const dupTx = seenTx.has(pid); seenTx.add(pid);
    const c = (v2 ? checkX402v2Payment : viaX ? checkX402Payment : checkRiskPayment)({ decision: d, pay, signal: riskMsgs.get(seq) || null, reg, ids: { agent: COSIGN.agent } });
    const dup = seenSeq.has(seq) || dupTx; seenSeq.add(seq);
    if (c.ok && !dup) { riskOk++; if (viaX) x402Ok++; if (v2) x402v2Ok++; }
    const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
    claim(c.ok && !dup, `Risk signal #${safe(seq)} used by ${safe(d.body.id)} was verified and paid for once${v2 ? ', with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price' : viaX ? ', with an x402-style payment (the memo binds the nonce the decision names; the HTTP 402 exchange itself is not on the ledger)' : ''}`,
      `signal ${safe(d.body.sig?.risk)} on ${reg ? TOP(reg.topic) : 'unregistered topic'}; payment ${pay ? L(`${(pay.transfers || []).find((x) => x.account === reg?.account)?.amount / 1e8} HBAR`, `https://hashscan.io/testnet/transaction/${pay.consensus_timestamp}`) : 'not found'} ${pay ? T(pay.consensus_timestamp) : ''}; decision ${S(d.seq)}${dup ? '; DUPLICATE payment for the same signal' : ''}${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
  }
}
if (RISK_MIN != null) claim(riskOk >= RISK_MIN, `At least ${RISK_MIN} risk-agent signal(s) used, verified and paid`, `${riskOk}`);
if (X402V2_MIN != null) claim(x402v2Ok >= X402V2_MIN, `At least ${X402V2_MIN} risk signal(s) paid with standard x402 v2 (exact, hedera:testnet), settled by an x402 facilitator`, `${x402v2Ok}`);
if (X402_MIN != null) claim(x402Ok >= X402_MIN, `At least ${X402_MIN} risk signal(s) paid with an x402-style payment (nonce-bound memo)`, `${x402Ok}`);

// 7d deposits paid by the separate customer account (round 5)
const custDeps = msgs.filter((m) => m.body?.type === 'deposit' && m.body.payer === 'customer');
let custOk = 0;
const custSeen = new Set();
for (const d of custDeps) {
  try {
    const key = mirrorTxId(d.body.tx);
    if (key && custSeen.has(key)) { claim(false, `Deposit ${S(d.seq)}: the same transfer was posted twice`, `${safe(d.body.tx)} already counted`); continue; }
    if (key) custSeen.add(key);
    const tid = mirrorTxId(d.body.tx);
    const tx = tid ? (await getJson(`${MIRROR}/api/v1/transactions/${tid}`)).transactions?.find((t) => t.name === 'CRYPTOTRANSFER') || null : null;
    const account = /^0\.0\.\d+$/.test(String(d.body.from)) ? await getJson(`${MIRROR}/api/v1/accounts/${d.body.from}`) : null;
    if (account?.account) known[account.account] = 'account';
    const c = checkCustomerDeposit({ msg: d, tx, account, ids: { agent: COSIGN.agent, treasury: COSIGN.treasury }, agentKey, ownerKey });
    if (c.ok) custOk++;
    const bad = c.checks.filter(([, ok]) => !ok).map(([n]) => n);
    claim(c.ok, `Deposit ${S(d.seq)}: ${safe(d.body.hbar)} HBAR paid into the treasury by a separate (demo) customer account ${ACC(String(d.body.from))} with its own key and fee, not by the agent account`,
      `${tx ? L('CryptoTransfer', `https://hashscan.io/testnet/transaction/${tx.consensus_timestamp}`) : 'no transfer found'} ${tx ? T(tx.consensus_timestamp) : ''} ${tx?.result || ''}, sent and paid by ${safe(String(tx?.transaction_id || '').split('-')[0])}; customer key ${safe(String(account?.key?.key || '').slice(0, 10))}… (agent ${agentKey?.slice(0, 10)}…, owner ${ownerKey?.slice(0, 10)}…)${bad.length ? `\nFAILED: ${bad.join('; ')}` : ''}`);
  } catch (e) { claim(false, `Deposit ${S(d.seq)} by the customer: read back from the mirror node`, `could not read it: ${safe(String(e.message).slice(0, 160))}`); }
}
if (CUST_MIN != null) claim(custOk >= CUST_MIN, `At least ${CUST_MIN} deposit(s) paid by a separate (demo) customer account`, `${custOk}${custDeps.length ? `: ${custDeps.map((d) => S(d.seq)).join(', ')}` : ''}`);

// 8 the decision loop (optional: --loop N)
const holds = msgs.filter((m) => m.body?.by === 'loop' && ['hold', 'proposal', 'refused'].includes(m.body?.type));
if (LOOP_MIN != null) {
  const span = holds.length > 1 ? ((Number(holds.at(-1).ts) - Number(holds[0].ts)) / 3600).toFixed(1) : '0';
  claim(holds.length >= LOOP_MIN, `The agent runs on a schedule: at least ${LOOP_MIN} loop decisions on the trail`,
    `${holds.length} loop decisions (${holds.filter((m) => m.body.type === 'hold').length} holds) over ${span} h, ${holds[0] ? S(holds[0].seq) : '#-'} ${holds[0] ? T(holds[0].ts) : ''} to ${holds.at(-1) ? S(holds.at(-1).seq) : '#-'} ${holds.at(-1) ? T(holds.at(-1).ts) : ''}`);
} else note(`INFO  loop decisions on the trail so far: ${holds.length} (check with --loop N)`, `Loop decisions on the trail so far: ${holds.length} (checked with \`--loop N\`).`);

// 9 identity (optional: --identity)
if (args.includes('--identity')) {
  const { checkIdentity } = await import('./identity.mjs');
  const c = await checkIdentity();
  if (c.topic) known[c.topic] = 'topic';
  claim(c.ok, `The agent has an on-chain identity: HCS-14 UAID in an HCS-11 profile (HCS-1) on account ${ACC(COSIGN.agent)}`, c.lines.map((l) => F.ids(l)).join('\n      '));
}

const fails = results.filter((r) => !r.ok).length;
const verdict = `${results.length - fails}/${results.length} claims PASS${fails ? `, ${fails} FAIL` : ''}`;
if (!results.length || fails) process.exitCode = 1;
if (!MD) { console.log(`\n${verdict}`); }
else {
  const cmd = ['node scripts/verify-claims.mjs', ...args.filter((a) => a !== '--readme')].join(' ');
  const block = [
    `Output of \`${cmd}\`, run ${startedAt.replace(/\.\d+Z$/, 'Z')} against the public testnet mirror node: **${verdict}**. ` +
    `Every time, id and trail number below links to HashScan (testnet): a time opens the transaction that reached consensus at that moment. ` +
    `Regenerate with \`${cmd} --readme\`.`,
    '', ...out, ...(notes.length ? ['', ...notes.map((n) => `_${n}_`)] : []), '',
  ].join('\n');
  console.log(block);
  if (README) {
    if (!results.length || fails) { console.error('README not changed: not every claim passes'); process.exitCode = 1; }
    else {
      const f = new URL('../README.md', import.meta.url);
      const md = fs.readFileSync(f, 'utf8');
      const a = '<!-- claims:start -->', b = '<!-- claims:end -->';
      const i = md.indexOf(a), j = md.indexOf(b);
      if (i < 0 || j < i) { console.error(`README has no ${a} ... ${b} block`); process.exitCode = 1; }
      else { fs.writeFileSync(f, md.slice(0, i + a.length) + '\n' + block + md.slice(j)); console.error('README claims block updated'); }
    }
  }
}

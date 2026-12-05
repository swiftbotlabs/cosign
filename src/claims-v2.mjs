// Pure checks for the policy v2 claims in scripts/verify-claims.mjs (no network here, so tests can plant bad ledger data):
// the policy chain (every later policy signed by the owner key), autonomous moves (the agent's swap paid the treasury, then an approved
// transfer of exactly the swap's input paid the agent back), the allowance cap held on every approved debit, overrides, and paid risk
// signals (the payment names the signal, the signal verifies against the risk agent's registered key).
import { PublicKey } from '@hiero-ledger/sdk';
import { verifyRisk, riskPaymentMemo } from './risk.mjs';
import { repayMemo, proceedsMemo } from './autonomy.mjs';
import { parseX402Memo } from './x402.mjs';

const DECISION = ['proposal', 'refused', 'hold'];
const b64 = (s) => { try { return Buffer.from(String(s || ''), 'base64').toString('utf8'); } catch { return ''; } };
export const ownerSigOk = (hash, sigHex, ownerKeyHex) => {
  try { return /^[0-9a-f]{64}$/.test(hash) && /^[0-9a-f]{128}$/.test(sigHex) && PublicKey.fromStringECDSA(ownerKeyHex).verify(Buffer.from(hash, 'hex'), Buffer.from(sigHex, 'hex')); }
  catch { return false; }
};

/**
 * @param msgs trail messages [{ seq, body }]; known: { <hash>: <policy file> } from this repo; ownerKey: compressed hex from the treasury key
 * @returns { ok, checks, policies: [{ seq, hash, file, signed }], decisions, badDecisions, hashAt(seq) }
 */
export function checkPolicyChain({ msgs, known, ownerKey }) {
  const pols = msgs.filter((m) => m.body?.type === 'policy').map((m, i) => ({ seq: m.seq, hash: m.body.policy_hash, file: known[m.body.policy_hash] || null,
    signed: i === 0 ? null : ownerSigOk(m.body.policy_hash, m.body.owner_sig, ownerKey), first: i === 0 }));
  const hashAt = (seq) => { let h = null; for (const p of pols) if (p.seq < seq) h = p.hash; return h; };
  const decisions = msgs.filter((m) => DECISION.includes(m.body?.type));
  const badDecisions = decisions.filter((d) => d.body.policy_hash !== hashAt(d.seq));
  const checks = [
    ['the first trail message is a policy from this repo', pols.length > 0 && pols[0].seq === 1 && !!pols[0].file],
    ['every later policy is a policy file in this repo, signed by the owner key', pols.slice(1).every((p) => p.file && p.signed === true)],
    ['every decision cites the policy in force when it was made', decisions.length > 0 && badDecisions.length === 0],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, policies: pols, decisions, badDecisions, hashAt };
}

/**
 * One autonomous move.
 * @param msg the trail message { seq, ts, body: { type: 'autonomous', ok: true, id, amount, out, swap_tx, reimburse_tx } }
 * @param swap { tx (mirror transaction), result: { recipient, amountInRaw, outRaw } decoded from the contract result } or null
 * @param reimb the mirror transaction of the reimbursement, or null
 * @param ids { agent, treasury, router }; tierMaxHbar from the policy in force
 */
export function checkAutonomous({ msg, swap, reimb, ids, tierMaxHbar, treasuryEvm }) {
  const b = msg?.body || {};
  const inRaw = swap?.result ? BigInt(swap.result.amountInRaw) : null;
  const tr = (reimb?.transfers || []);
  const tDebit = tr.find((x) => x.account === ids.treasury), aCredit = tr.find((x) => x.account === ids.agent && x.amount > 0);
  const checks = [
    ['the swap: a successful call to the router, sent and paid by the agent account (no schedule, no owner key)',
      !!(swap?.tx && swap.tx.name === 'CONTRACTCALL' && swap.tx.result === 'SUCCESS' && swap.tx.scheduled === false && swap.tx.entity_id === ids.router
        && String(swap.tx.transaction_id).startsWith(`${ids.agent}-`))],
    ['the swap paid its output to the treasury', !!(swap?.result && String(swap.result.recipient).toLowerCase() === treasuryEvm)],
    ['amount in = the amount on the trail, within the autonomy tier', inRaw != null && Number(inRaw) === Math.round(b.amount * 1e8) && b.amount <= tierMaxHbar + 1e-12],
    ['output on the ledger = output on the trail', !!(swap?.result && Math.abs(Number(swap.result.outRaw) / 1e6 - b.out) < 1e-9)],
    ['then an approved transfer (allowance) of exactly that amount from the treasury to the agent, paid by the agent',
      !!(reimb && reimb.name === 'CRYPTOTRANSFER' && reimb.result === 'SUCCESS' && String(reimb.transaction_id).startsWith(`${ids.agent}-`)
        && tDebit && tDebit.is_approval === true && inRaw != null && BigInt(tDebit.amount) === -inRaw
        // the mirror lists net amounts: the agent (payer) receives the amount minus the fee it paid
        && aCredit && BigInt(aCredit.amount) + BigInt(reimb.charged_tx_fee ?? 0) === inRaw
        && Number(reimb.consensus_timestamp) > Number(swap?.tx?.consensus_timestamp || Infinity))],
    ['the repayment\'s memo names this move and its swap', !!(reimb && b64(reimb.memo_base64) === repayMemo(b.id, b.swap_tx))],
  ];
  return { ok: checks.every(([, ok]) => ok), checks };
}

/**
 * One autonomous SELL (policy v3): the agent's own SAUCE -> WHBAR swap paid to the agent, then the agent's HBAR payment of exactly that
 * output to the treasury, then (only after it) an approved SAUCE transfer of exactly the swap's input from the treasury to the agent.
 * @param swap { tx, result: { recipient, amountInRaw (SAUCE raw), outRaw (tinybar) } }; proceeds, reimb: mirror transactions or null
 * @param ids { agent, treasury, router, sauce }; agentEvm: the agent's EVM address (the swap's recipient)
 */
export function checkAutonomousSell({ msg, swap, proceeds, reimb, ids, tierMaxHbar, agentEvm }) {
  const b = msg?.body || {};
  const inRaw = swap?.result ? BigInt(swap.result.amountInRaw) : null, outRaw = swap?.result ? BigInt(swap.result.outRaw) : null;
  const ptr = proceeds?.transfers || [];
  const tCredit = ptr.find((x) => x.account === ids.treasury && x.amount > 0);
  const tt = reimb?.token_transfers || [];
  const tDebit = tt.find((x) => x.token_id === ids.sauce && x.account === ids.treasury), aCredit = tt.find((x) => x.token_id === ids.sauce && x.account === ids.agent);
  const after = (x, y) => !!(x && y && Number(x.consensus_timestamp) > Number(y.consensus_timestamp));
  const checks = [
    ['the swap: a successful call to the router, sent and paid by the agent account (no schedule, no owner key)',
      !!(swap?.tx && swap.tx.name === 'CONTRACTCALL' && swap.tx.result === 'SUCCESS' && swap.tx.scheduled === false && swap.tx.entity_id === ids.router
        && String(swap.tx.transaction_id).startsWith(`${ids.agent}-`))],
    ['the swap paid its output (WHBAR) to the agent', !!(swap?.result && String(swap.result.recipient).toLowerCase() === String(agentEvm).toLowerCase())],
    ['SAUCE in = the amount on the trail; HBAR out = the output on the trail, within the autonomy tier',
      inRaw != null && Number(inRaw) === Math.round(b.amount * 1e6) && Number(outRaw) === Math.round(b.out * 1e8) && b.out <= tierMaxHbar + 1e-12],
    ['then the agent paid the treasury exactly that output in HBAR', !!(proceeds && proceeds.name === 'CRYPTOTRANSFER' && proceeds.result === 'SUCCESS'
      && String(proceeds.transaction_id).startsWith(`${ids.agent}-`) && tCredit && outRaw != null && BigInt(tCredit.amount) === outRaw && after(proceeds, swap?.tx)
      && b64(proceeds.memo_base64) === proceedsMemo(b.id, b.swap_tx))],
    ['only after that: an approved SAUCE transfer (allowance) of exactly the swap\'s input from the treasury to the agent, paid by the agent',
      !!(reimb && reimb.name === 'CRYPTOTRANSFER' && reimb.result === 'SUCCESS' && String(reimb.transaction_id).startsWith(`${ids.agent}-`)
        && tDebit && tDebit.is_approval === true && inRaw != null && BigInt(tDebit.amount) === -inRaw && aCredit && BigInt(aCredit.amount) === inRaw
        && after(reimb, proceeds) && b64(reimb.memo_base64) === repayMemo(b.id, b.swap_tx))],
  ];
  return { ok: checks.every(([, ok]) => ok), checks };
}

/**
 * The SAUCE allowance cap held (policy v3): every approved SAUCE debit of the treasury is an autonomous sell's repayment on the trail,
 * and since the current grant they add up to exactly granted - remaining.
 * @param debits [{ consensus_timestamp, transaction_id, amount (raw, negative), is_approval }] treasury SAUCE legs; allowance: mirror token allowance or null
 */
export function checkSauceAllowanceUse({ debits, allowance, reimbTxIds, capSauce, spender }) {
  // Scope: approved debits the agent submitted itself: a top-level transfer (nonce 0), paid by the agent, not scheduled. A co-signed
  // router swap (e.g. the 4 Dec sell) pulls SAUCE in a child transfer (nonce > 0) of a scheduled contract call, under the treasury's
  // own router allowance with the owner's signature: not a use of the agent's allowance.
  const approved = debits.filter((d) => d.is_approval === true && d.amount < 0 && (!spender || (String(d.transaction_id).startsWith(`${spender}-`) && d.scheduled !== true && !(d.nonce > 0))));
  const since = allowance ? approved.filter((d) => Number(d.consensus_timestamp) >= Number(allowance.timestamp?.from || 0)) : [];
  const used = since.reduce((s, d) => s - d.amount, 0);
  const checks = [
    ['a SAUCE allowance from the treasury to the agent is on the ledger, within the policy cap', !!(allowance && allowance.amount_granted > 0 && allowance.amount_granted <= Math.round(capSauce * 1e6))],
    ['every approved SAUCE debit of the treasury made by the agent is the repayment of an autonomous sell on the trail', approved.every((d) => reimbTxIds.has(d.transaction_id))],
    ['since the grant, approved SAUCE debits add up to exactly granted - remaining (the network enforced the cap)', !!allowance && used === allowance.amount_granted - allowance.amount],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, approved: approved.length, used_sauce: used / 1e6 };
}

/** No autonomous move is claimed twice: ids, swaps and repayments on the trail are all different (a double repayment cannot hide). */
export function checkAutonomousUnique(bodies) {
  const dup = (k) => { const v = bodies.map((b) => b?.[k]).filter((x) => x != null); return v.length !== new Set(v).size; };
  const checks = [['each autonomous move, its swap, its proceeds and its repayment appear on the trail once', !dup('id') && !dup('swap_tx') && !dup('reimburse_tx') && !dup('proceeds_tx')]];
  return { ok: checks.every(([, ok]) => ok), checks };
}

/**
 * The allowance cap held: every approved debit of the treasury is an autonomous move's reimbursement, each within the tier, and since the
 * current grant they add up to exactly granted - remaining (so nothing else used the allowance).
 * @param debits [{ consensus_timestamp, transaction_id, amount (tinybar, negative), is_approval }] treasury HBAR legs from the mirror
 * @param allowance { amount_granted, amount, timestamp: { from } } (mirror, tinybar) or null; reimbTxIds: Set of mirror tx ids on the trail
 */
export function checkAllowanceUse({ debits, allowance, reimbTxIds, tierMaxHbar, capHbar, spender }) {
  // Same scope as the SAUCE check: only approved debits paid by the spender (the agent) use the agent's allowance.
  const approved = debits.filter((d) => d.is_approval === true && d.amount < 0 && (!spender || (String(d.transaction_id).startsWith(`${spender}-`) && d.scheduled !== true && !(d.nonce > 0))));
  const since = allowance ? approved.filter((d) => Number(d.consensus_timestamp) >= Number(allowance.timestamp?.from || 0)) : [];
  const used = since.reduce((s, d) => s - d.amount, 0);
  const checks = [
    ['an HBAR allowance from the treasury to the agent is on the ledger, within the policy cap', !!(allowance && allowance.amount_granted > 0 && allowance.amount_granted <= Math.round(capHbar * 1e8))],
    ['every approved debit of the treasury made by the agent is the reimbursement of an autonomous move on the trail', approved.every((d) => reimbTxIds.has(d.transaction_id))],
    ['no approved debit is above the autonomy tier', approved.every((d) => -d.amount <= Math.round(tierMaxHbar * 1e8))],
    ['since the grant, approved debits add up to exactly granted - remaining (the network enforced the cap)', !!allowance && used === allowance.amount_granted - allowance.amount && used <= allowance.amount_granted],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, approved: approved.length, used_hbar: used / 1e8 };
}

/** An override: the decision it overrides is on the trail before it, with the same id, and the two answers really differ. */
export function checkOverride({ msg, msgs }) {
  const b = msg?.body || {};
  const dec = msgs.find((m) => DECISION.includes(m.body?.type) && m.body.id === b.id) || null;
  const checks = [
    ['the decision it records is on the trail before it', !!(dec && dec.seq < msg.seq)],
    ['the band rule and the model answered differently, and the model named its signals', !!(b.band_rule && b.model && b.band_rule !== b.model && Array.isArray(b.drivers) && b.drivers.length > 0)],
    ['the decision message carries the same decision and drivers', !!(dec && dec.body.decision === b.decision && JSON.stringify(dec.body.drivers || []) === JSON.stringify(b.drivers || []))],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, decision: dec };
}

/**
 * The payment memo names the signal: the per-signal memo, or the same plus " x402 <nonce>" when it was paid over the x402 endpoint.
 * A decision that says it paid over x402 (body.x402 = nonce) must carry exactly that nonce.
 */
export function memoNamesSignal(memo, topic, seq, x402Nonce) {
  const px = parseX402Memo(memo);
  if (x402Nonce != null) return !!(px && px.topic === topic && px.seq === seq && px.nonce === x402Nonce);
  return memo === riskPaymentMemo(topic, seq) || !!(px && px.topic === topic && px.seq === seq);
}

/**
 * A paid risk signal.
 * @param decision trail message whose body has paid (SDK tx id) and sig.risk "<regime>:<score>@<seq>"
 * @param pay mirror transaction of the payment; signal { seq, payer, body } from the risk topic; reg { account, topic, public_key, price_hbar }
 */
export function checkRiskPayment({ decision, pay, signal, reg, ids }) {
  const m = /^([a-z-]+):(\d+|null)@(\d+)$/.exec(String(decision?.body?.sig?.risk || ''));
  const seq = m ? Number(m[3]) : null;
  const tr = pay?.transfers || [];
  const toRisk = tr.find((x) => x.account === reg?.account && x.amount > 0);
  const checks = [
    ['the decision names the signal it used', seq != null],
    ['the signal is on the risk agent\'s topic, posted by its account, signed by its registered key',
      !!(signal && signal.seq === seq && signal.payer === reg?.account && verifyRisk(signal.body, reg.public_key) && signal.body.regime === m?.[1])],
    ['the signal was published before the decision', !!(signal && Number(signal.ts) < Number(decision?.ts))],
    ['a successful transfer from the agent to the risk agent paid for it, memo naming the signal',
      !!(pay && pay.result === 'SUCCESS' && pay.name === 'CRYPTOTRANSFER' && String(pay.transaction_id).startsWith(`${ids.agent}-`)
        && toRisk && toRisk.amount === Math.round((reg.price_hbar ?? 0.01) * 1e8) && memoNamesSignal(b64(pay.memo_base64), reg.topic, seq, decision?.body?.x402))],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, seq };
}

// Pure checks for the round-5 claims in scripts/verify-claims.mjs (no network here, so tests can plant bad ledger data):
// a risk signal paid over the x402-style endpoint, and a deposit paid by the separate customer account.
import { parseX402Memo } from './x402.mjs';
import { checkRiskPayment } from './claims-v2.mjs';
import { checkSettledV2 } from './x402v2.mjs';

const b64 = (s) => { try { return Buffer.from(String(s || ''), 'base64').toString('utf8'); } catch { return ''; } };

/**
 * A decision that paid for its risk signal over x402: everything checkRiskPayment checks, plus the payment memo binds the server's nonce
 * that the decision names (body.x402), for the signal the decision used.
 */
export function checkX402Payment({ decision, pay, signal, reg, ids }) {
  const base = checkRiskPayment({ decision, pay, signal, reg, ids });
  const nonce = decision?.body?.x402;
  const px = parseX402Memo(b64(pay?.memo_base64));
  const checks = [
    ...base.checks,
    ['the decision names the x402 nonce it paid against', /^[0-9a-f]{32}$/.test(String(nonce ?? ''))],
    ['the payment memo binds that nonce and the signal (x402 settlement on Hedera, verified on the mirror node)',
      !!(px && px.nonce === nonce && px.topic === reg?.topic && px.seq === base.seq)],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, seq: base.seq, nonce };
}

/**
 * A deposit paid by the customer account.
 * @param msg trail message { seq, ts, body: { type: 'deposit', payer: 'customer', from, to, hbar, tx } }
 * @param tx the mirror transaction of the deposit; account the mirror /accounts/<from> answer; ids { agent, treasury }
 * @param agentKey, ownerKey compressed hex keys (the treasury's two keys)
 */
export function checkCustomerDeposit({ msg, tx, account, ids, agentKey, ownerKey }) {
  const b = msg?.body || {};
  const tr = tx?.transfers || [];
  const amt = Math.round(Number(b.hbar) * 1e8);
  const credit = tr.filter((x) => x.account === ids.treasury).reduce((s, x) => s + Number(x.amount), 0);
  const debit = tr.find((x) => x.account === b.from);
  const key = account?.key?.key;
  const checks = [
    ['the trail names the payer: a customer account', b.type === 'deposit' && b.payer === 'customer' && /^0\.0\.\d+$/.test(String(b.from)) && b.to === ids.treasury],
    ['the customer is a separate account: not the agent, not the treasury, and its key is neither treasury key',
      !!(account && account.account === b.from && b.from !== ids.agent && b.from !== ids.treasury && key && key !== agentKey && key !== ownerKey && account.key?._type === 'ECDSA_SECP256K1')],
    ['a successful CryptoTransfer sent and paid for by the customer', !!(tx && tx.result === 'SUCCESS' && tx.name === 'CRYPTOTRANSFER' && String(tx.transaction_id).startsWith(`${b.from}-`))],
    ['the treasury received exactly the amount on the trail, debited from the customer', amt > 0 && credit === amt && !!debit && Number(debit.amount) <= -amt && !tr.some((x) => x.is_approval === true)],
    ['the deposit reached consensus before its trail message', !!(tx && Number(tx.consensus_timestamp) < Number(msg?.ts))],
  ];
  return { ok: checks.every(([, ok]) => ok), checks };
}

/** Fee payers of the x402 facilitators Cosign accepts (blocky402 testnet, from its /supported list on 2026-12-04). */
export const X402_FEE_PAYERS = ['0.0.7162784'];
/**
 * A decision that paid for its risk signal over standard x402 v2 (body.x402 === 'v2'): the signal checks of checkRiskPayment, plus the
 * settled transfer on the ledger: submitted by a known facilitator fee payer, the agent debited exactly the price (the facilitator paid the
 * fee), the risk agent credited exactly the price, SUCCESS, reached consensus before the decision. v2 carries no memo: the decision names
 * the transaction (body.paid) and verify-claims refuses one transaction cited twice.
 */
export function checkX402v2Payment({ decision, pay, signal, reg, ids, feePayers = X402_FEE_PAYERS }) {
  const base = checkRiskPayment({ decision, pay, signal, reg, ids });
  const fp = String(pay?.transaction_id || '').split('-')[0];
  const led = pay ? checkSettledV2({ transactions: [pay] }, { payer: ids.agent, payTo: reg?.account, feePayer: fp, amount: Math.round((reg?.price_hbar ?? 0.01) * 1e8) }) : { ok: false, why: 'not found' };
  const checks = [
    ...base.checks.slice(0, 3),
    ['the decision says it paid over x402 v2', decision?.body?.x402 === 'v2'],
    ['the payment was submitted by a known x402 facilitator fee payer', feePayers.includes(fp)],
    [`the settled transfer: agent -> risk agent, exactly the price, fee paid by the facilitator (${led.ok ? 'ok' : led.why})`, led.ok],
    ['the payment reached consensus before the decision', !!(pay && Number(pay.consensus_timestamp) < Number(decision?.ts))],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, seq: base.seq };
}

// Standard x402 (protocol v2, scheme "exact", network hedera:testnet) in front of the risk agent's signal, settled by an x402 facilitator.
//
//   GET /signal                      -> 402 with a PAYMENT-REQUIRED header (base64 JSON PaymentRequired: x402Version 2, resource, accepts[{
//                                       scheme: "exact", network: "hedera:testnet", asset: "0.0.0" (HBAR), amount (tinybar), payTo = the risk
//                                       agent, maxTimeoutSeconds, extra: { feePayer = the facilitator's fee-paying account, signal = <topic>#<seq> }}])
//   (client) the payer signs a TransferTransaction payer -> payTo of exactly `amount`, whose transaction id (fee payer) is extra.feePayer,
//            with @x402/hedera's ExactHederaScheme; it is NOT submitted by the client
//   GET /signal + PAYMENT-SIGNATURE  -> the server asks the facilitator to /verify and then /settle the payment (the facilitator adds the fee
//                                       payer's signature and submits it to Hedera), then answers 200 with the signed signal named in
//                                       extra.signal and a PAYMENT-RESPONSE header (the facilitator's settlement: success, transaction, payer)
//
// The facilitator never chooses what is sold or to whom it is paid: the server rebuilds the requirements itself and passes those, not the
// client's echo. Each settled transaction id is stored before the 200 (a replay is refused across restarts). The client checks the
// settlement on the public mirror node before it trusts the receipt. Everything that touches the network is injected (mirror,
// facilitator, fetchFn), so test/x402v2.test.mjs runs it offline.
import { Transaction, TransferTransaction, TransactionId, AccountId, Hbar, Client } from '@hiero-ledger/sdk';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { encodePaymentRequiredHeader, decodePaymentRequiredHeader, encodePaymentSignatureHeader, decodePaymentSignatureHeader,
  encodePaymentResponseHeader, decodePaymentResponseHeader } from '@x402/core/http';
import { verifyRisk, RISK_PRICE_HBAR, RISK_VALID_MIN } from './risk.mjs';
import { checkSignalMsg } from './x402.mjs';

export const X402_V2 = 2;
export const NETWORK_V2 = 'hedera:testnet';
export const HBAR_ASSET = '0.0.0';
export const PRICE_TINYBAR = Math.round(RISK_PRICE_HBAR * 1e8);
export const MAX_SIG_HEADER = 8192;
const ACCT = /^0\.0\.\d{1,12}$/;
const SIG = /^(0\.0\.\d{1,12})#(\d{1,12})$/;
const SDK_TXID = /^0\.0\.\d{1,12}@\d{1,12}\.\d{1,9}$/;

/** SDK transaction id "0.0.x@sec.nanos" -> mirror id "0.0.x-sec-nanos" (other forms pass through). */
export const mirrorIdV2 = (id) => { const s = String(id); return SDK_TXID.test(s) ? s.replace('@', '-').replace(/\.(\d+)$/, '-$1') : s; };
/** The transaction id inside a base64 Hedera transaction (null if it does not parse). */
export function txIdOf(b64) {
  try { const t = Transaction.fromBytes(Buffer.from(String(b64), 'base64')); const id = t.transactionId?.toString(); return SDK_TXID.test(String(id)) ? id : null; } catch { return null; }
}

/** The requirements this server sells one signal under (the only ones it ever passes to the facilitator). */
export function requirementsV2({ payTo, feePayer, seq, topic, priceTinybar = PRICE_TINYBAR, maxTimeoutSeconds = 180 }) {
  return { scheme: 'exact', network: NETWORK_V2, asset: HBAR_ASSET, amount: String(priceTinybar), payTo, maxTimeoutSeconds,
    extra: { feePayer, signal: `${topic}#${seq}` } };
}

/**
 * The client's signer for @x402/hedera's ExactHederaScheme, on this repo's SDK: the same transfer the package's createClientHederaSigner
 * builds (payer -> payTo, exactly `amount` HBAR, transaction id = the facilitator's fee payer), signed by the payer only.
 */
export function cosignHederaSigner({ accountId, privateKey, client = null }) {
  if (!ACCT.test(String(accountId))) throw new Error('bad payer account');
  return {
    accountId: String(accountId),
    async createPartiallySignedTransferTransaction(req) {
      if (req.network !== NETWORK_V2 || req.asset !== HBAR_ASSET) throw new Error('only HBAR on hedera:testnet');
      if (!ACCT.test(String(req.extra?.feePayer)) || req.extra.feePayer === accountId) throw new Error('bad fee payer');
      const amount = BigInt(req.amount); if (amount <= 0n) throw new Error('amount must be positive');
      const tx = new TransferTransaction()
        .addHbarTransfer(AccountId.fromString(accountId), Hbar.fromTinybars((-amount).toString()))
        .addHbarTransfer(AccountId.fromString(req.payTo), Hbar.fromTinybars(amount.toString()))
        .setTransactionId(TransactionId.generate(AccountId.fromString(req.extra.feePayer)))
        ;
      const c = client || Client.forTestnet(); // only node ids are read to freeze; nothing is sent
      try { tx.freezeWith(c); const signed = await tx.sign(privateKey); return Buffer.from(signed.toBytes()).toString('base64'); }
      finally { if (!client) c.close(); }
    },
  };
}

/**
 * Server side, transport-free: handle({ method, path, headers }) -> { status, headers, body }.
 * @param cfg { account, topic, public_key } the risk agent (public values)
 * @param feePayer the facilitator's fee-paying account (from its /supported for exact + hedera:testnet)
 * @param facilitator { verify(payload, requirements), settle(payload, requirements) } (an @x402/core HTTPFacilitatorClient)
 * @param mirror { newestSignal(), signalAt(seq) } ; store { has(txId), add(txId, info) }
 */
export function createGateV2({ cfg, feePayer, facilitator, mirror, store, resource, priceTinybar = PRICE_TINYBAR, maxTimeoutSeconds = 180, now = () => Date.now(),
  newestCacheMs = 10_000 }) {
  if (!ACCT.test(String(cfg?.account)) || !ACCT.test(String(cfg?.topic)) || !/^0[23][0-9a-f]{64}$/.test(String(cfg?.public_key))) throw new Error('bad risk agent config');
  if (!ACCT.test(String(feePayer)) || feePayer === cfg.account) throw new Error('bad facilitator fee payer');
  const resourceInfo = { url: resource, description: `Cosign risk agent: one signed regime signal from topic ${cfg.topic}`, mimeType: 'application/json' };
  const json = (status, body, headers = {}) => ({ status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body });
  const busy = new Set();
  let newest = { at: -Infinity, m: null };
  const newestSignal = async () => { if (now() - newest.at > newestCacheMs) newest = { at: now(), m: await mirror.newestSignal() }; return newest.m; };
  const req = (seq) => requirementsV2({ payTo: cfg.account, feePayer, seq, topic: cfg.topic, priceTinybar, maxTimeoutSeconds });
  const paymentRequired = (error, seq) => {
    const pr = { x402Version: X402_V2, error, resource: resourceInfo, accepts: seq == null ? [] : [req(seq)] };
    return json(402, pr, { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(pr) });
  };

  async function challenge() {
    const c = checkSignalMsg(await newestSignal(), cfg, now());
    if (!c.ok) return json(503, { x402Version: X402_V2, error: `no signal for sale: ${c.why}` });
    return paymentRequired('PAYMENT-SIGNATURE header is required', c.seq);
  }

  async function paid(header) {
    if (header.length > MAX_SIG_HEADER) return paymentRequired('PAYMENT-SIGNATURE too large');
    let p; try { p = decodePaymentSignatureHeader(header); } catch { return paymentRequired('malformed PAYMENT-SIGNATURE header'); }
    const a = p?.accepted, sig = SIG.exec(String(a?.extra?.signal || ''));
    if (p?.x402Version !== X402_V2 || !a || typeof p.payload?.transaction !== 'string') return paymentRequired('not an x402 v2 exact payment');
    if (!sig || sig[1] !== cfg.topic) return paymentRequired('the payment names no signal of this risk agent');
    const seq = Number(sig[2]), mine = req(seq);
    // the client's echo must be exactly what this server offers; the facilitator only ever sees the server's own copy
    for (const k of ['scheme', 'network', 'asset', 'amount', 'payTo']) if (String(a[k]) !== String(mine[k])) return paymentRequired(`accepted.${k} is not what this server asked for`);
    if (a.extra.feePayer !== feePayer) return paymentRequired('accepted.extra.feePayer is not the facilitator fee payer');
    const txId = txIdOf(p.payload.transaction);
    if (!txId || !txId.startsWith(`${feePayer}@`)) return paymentRequired('the payment transaction id is not paid by the facilitator fee payer');
    if (store.has(txId)) return paymentRequired('payment already used');
    if (busy.has(txId)) return json(409, { x402Version: X402_V2, error: 'this payment is being settled; retry in a few seconds' });
    busy.add(txId);
    try {
      // the signal sold must be on the risk topic, signed by the risk agent and still fresh, BEFORE any money moves
      const s = checkSignalMsg(await mirror.signalAt(seq), cfg, now(), RISK_VALID_MIN);
      if (!s.ok) { const n = checkSignalMsg(await newestSignal(), cfg, now()); return paymentRequired(`signal ${cfg.topic}#${seq} is not for sale: ${s.why}`, n.ok ? n.seq : null); }
      const pl = { x402Version: X402_V2, resource: resourceInfo, accepted: mine, payload: { transaction: p.payload.transaction } };
      let v; try { v = await facilitator.verify(pl, mine); } catch (e) { v = { isValid: false, invalidReason: String(e?.invalidReason || e?.message || e).slice(0, 120) }; }
      if (!v?.isValid) return paymentRequired(`facilitator refused the payment: ${String(v?.invalidReason || 'invalid').slice(0, 120)}`);
      let st; try { st = await facilitator.settle(pl, mine); } catch (e) { st = { success: false, errorReason: String(e?.errorReason || e?.message || e).slice(0, 120) }; }
      if (!st?.success) return json(402, { x402Version: X402_V2, error: `settlement failed: ${String(st?.errorReason || 'unknown').slice(0, 120)}`, transaction: txId });
      await store.add(txId, { seq, payer: st.payer || v.payer || null, settled: st.transaction || txId, at: new Date(now()).toISOString() }); // on disk before the 200
      const receipt = { success: true, transaction: st.transaction || txId, network: NETWORK_V2, payer: st.payer || v.payer, amount: mine.amount };
      return json(200, { x402Version: X402_V2, signal: s.body, topic: cfg.topic, seq: s.seq, consensus_timestamp: s.ts, account: cfg.account, public_key: cfg.public_key },
        { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(receipt) });
    } finally { busy.delete(txId); }
  }

  return {
    async handle({ method, path, headers = {} }) {
      try {
        if (String(path || '').split('?')[0] !== '/signal') return json(404, { error: 'not found' });
        if (method !== 'GET') return json(405, { error: 'GET only' }, { allow: 'GET' });
        const h = headers['payment-signature'];
        if (h == null || h === '') return await challenge();
        return await paid(String(Array.isArray(h) ? h[0] : h));
      } catch { return json(500, { error: 'internal error' }); }
    },
  };
}

/**
 * Client side (Cosign): GET -> 402 (PAYMENT-REQUIRED) -> sign one transfer with @x402/hedera's ExactHederaScheme -> GET + PAYMENT-SIGNATURE
 * -> the signed signal + PAYMENT-RESPONSE. Refuses anything but the registered risk agent, HBAR on hedera:testnet, the policy price and a
 * fee payer other than the payer. `markPaid(topicSeq, txId)` runs before the signed payment leaves (never paid twice); `settled(txId)` reads
 * the transaction on the mirror node and must confirm it before the receipt is trusted.
 * @returns { ok: true, regime, score, basis, seq, ts, age_min, topic, account, x402 } | { ok: false, why, paid?, topicSeq?, requirements? }
 */
export async function fetchSignalX402v2({ url, cfg, signer = null, alreadyPaid = () => false, markPaid = () => {}, beforePay = null, onLedger = null,
  settled = null, fetchFn = fetch, now = () => Date.now(), maxPriceTinybar = PRICE_TINYBAR, log = () => {} }) {
  if (!/^https?:\/\/[^\s]{1,200}$/.test(String(url))) return { ok: false, why: 'bad COSIGN_RISK_URL' };
  const get = async (headers = {}) => {
    const r = await fetchFn(url, { headers, redirect: 'error', signal: AbortSignal.timeout(60000) });
    const text = await r.text(); if (text.length > 64 * 1024) throw new Error('x402 answer too large');
    let body = null; try { body = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body, header: (k) => r.headers.get(k) };
  };
  let first; try { first = await get(); } catch (e) { return { ok: false, why: `x402 server unreachable: ${String(e.message).slice(0, 60)}` }; }
  if (first.status !== 402) return { ok: false, why: `expected 402, got ${first.status}` };
  let pr; try { pr = decodePaymentRequiredHeader(String(first.header('payment-required') || '')); } catch { return { ok: false, why: 'no PAYMENT-REQUIRED header (not x402 v2)' }; }
  if (pr?.x402Version !== X402_V2) return { ok: false, why: 'not x402 v2' };
  const req = (pr.accepts || []).find((a) => a?.scheme === 'exact' && a.network === NETWORK_V2 && a.asset === HBAR_ASSET);
  if (!req) return { ok: false, why: 'no exact / hedera:testnet / HBAR option offered' };
  const amount = Number(req.amount), sig = SIG.exec(String(req.extra?.signal || ''));
  if (req.payTo !== cfg.account) return { ok: false, why: `payTo ${String(req.payTo).slice(0, 20)} is not the registered risk agent` };
  if (!(Number.isInteger(amount) && amount > 0 && amount <= maxPriceTinybar)) return { ok: false, why: `price ${String(req.amount).slice(0, 20)} tinybar above the policy price ${maxPriceTinybar}` };
  if (!sig || sig[1] !== cfg.topic) return { ok: false, why: 'the requirements name no signal of the registered risk topic' };
  if (!ACCT.test(String(req.extra?.feePayer))) return { ok: false, why: 'no facilitator fee payer' };
  const seq = Number(sig[2]), topicSeq = `${cfg.topic}#${seq}`;
  const requirements = { resource: pr.resource?.url, payTo: req.payTo, amount: req.amount, feePayer: req.extra.feePayer, signal: topicSeq, x402Version: X402_V2 };
  if (alreadyPaid(topicSeq)) return { ok: false, why: `signal ${topicSeq} was paid for already`, already: true, topicSeq, requirements };
  if (!signer) return { ok: false, why: 'dry: payment requirements read, nothing signed', dry: true, topicSeq, requirements };
  if (req.extra.feePayer === signer.accountId) return { ok: false, why: 'the fee payer is the payer', topicSeq, requirements };
  if (!beforePay) return { ok: false, why: 'no pre-payment check of the signal: not paying', topicSeq, requirements };
  let pre; try { pre = await beforePay(seq); } catch (e) { pre = { ok: false, why: String(e.message).slice(0, 60) }; }
  if (!pre?.ok) return { ok: false, why: `signal ${topicSeq} not paid: ${String(pre?.why || 'pre-payment check failed').slice(0, 80)}`, topicSeq, requirements };
  let created; try { created = await new ExactHederaScheme(signer).createPaymentPayload(X402_V2, req); } catch (e) { return { ok: false, why: `payment not signed: ${String(e.message).slice(0, 80)}`, topicSeq }; }
  const txId = txIdOf(created?.payload?.transaction);
  if (!txId || !txId.startsWith(`${req.extra.feePayer}@`)) return { ok: false, why: 'signed payment has an unexpected transaction id', topicSeq };
  await markPaid(topicSeq, txId);
  const header = encodePaymentSignatureHeader({ x402Version: X402_V2, resource: pr.resource, accepted: req, payload: created.payload });
  let last; try { last = await get({ 'PAYMENT-SIGNATURE': header }); } catch (e) { last = { status: 0, body: { error: String(e.message).slice(0, 60) } }; }
  log('x402 v2 payment sent', txId, topicSeq, '->', last.status);
  const paid = { tx: txId, topicSeq, version: X402_V2, feePayer: req.extra.feePayer };
  // whatever the answer, money moved only if the transaction is on the ledger: read it there
  const onChain = settled ? await settled(txId).catch((e) => ({ ok: false, why: String(e.message).slice(0, 60) })) : { ok: false, why: 'no ledger check' };
  if (last.status !== 200) return onChain.ok ? { ok: false, why: `paid, signal not delivered: ${last.status} ${String(last.body?.error || '').slice(0, 80)}`, paid: { ...paid, ledger: onChain }, topicSeq }
    : { ok: false, why: `not paid: ${last.status} ${String(last.body?.error || '').slice(0, 80)} (${String(onChain.why || '').slice(0, 40)})`, topicSeq, unpaid: txId };
  if (!onChain.ok) return { ok: false, why: `receipt says paid, the ledger does not show it: ${String(onChain.why).slice(0, 60)}`, topicSeq, unpaid: txId };
  let receipt = null; try { receipt = decodePaymentResponseHeader(String(last.header('payment-response') || '')); } catch { /* checked below */ }
  if (!(receipt?.success === true && receipt.transaction === txId)) return { ok: false, why: 'PAYMENT-RESPONSE missing, not a success, or names another transaction', paid: { ...paid, ledger: onChain }, topicSeq };
  const b = last.body || {};
  if (b.seq !== seq || b.topic !== cfg.topic || !verifyRisk(b.signal, cfg.public_key)) return { ok: false, why: 'delivered signal is not the one paid for, or its signature does not verify', paid, topicSeq };
  if (onLedger && !(await onLedger(seq, b.signal))) return { ok: false, why: 'delivered signal differs from the one on the risk topic', paid, topicSeq };
  const age = (now() / 1000 - Number(String(b.consensus_timestamp).split('.')[0])) / 60;
  return { ok: true, regime: b.signal.regime, score: b.signal.score, basis: b.signal.basis, seq, ts: b.consensus_timestamp, age_min: Math.round(age), topic: cfg.topic, account: cfg.account,
    x402: { ...paid, url, requirements, receipt, ledger: onChain } };
}

/**
 * The ledger check of one settled payment (pure; the caller read /api/v1/transactions/<mirror id>): SUCCESS, a plain CryptoTransfer whose
 * transaction id is the fee payer's, the payer debited exactly the price (the fee payer paid the fee), payTo credited exactly the price,
 * no token or allowance transfers.
 */
export function checkSettledV2(body, { payer, payTo, feePayer, amount = PRICE_TINYBAR }) {
  const parents = (body?.transactions || []).filter((t) => (t.nonce ?? 0) === 0 && !t.scheduled);
  const t = parents.find((x) => x.result === 'SUCCESS') || parents[0];
  if (!t) return { ok: false, why: 'payment not on the mirror node' };
  const net = (acct) => (t.transfers || []).filter((x) => x.account === acct).reduce((s, x) => s + Number(x.amount), 0);
  const checks = [
    [t.result === 'SUCCESS', `result ${String(t.result).slice(0, 40)}`],
    [t.name === 'CRYPTOTRANSFER', 'not a plain CryptoTransfer'],
    [String(t.transaction_id).startsWith(`${feePayer}-`), 'not submitted by the facilitator fee payer'],
    [net(payer) === -amount, `the payer's net is ${net(payer)} tinybar, not -${amount} (the fee payer must pay the fee)`],
    [net(payTo) === amount, `payTo received ${net(payTo)} tinybar, not ${amount}`],
    [!(t.transfers || []).some((x) => x.is_approval === true), 'an allowance transfer'],
    [!(t.token_transfers || []).length && !(t.nft_transfers || []).length, 'token transfers'],
  ];
  const bad = checks.find(([ok]) => !ok);
  return bad ? { ok: false, why: bad[1] } : { ok: true, consensus: t.consensus_timestamp, tx: t.transaction_id };
}

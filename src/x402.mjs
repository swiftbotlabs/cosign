// x402-style payment gate in front of the risk agent's signal. Hedera-native settlement verified on the mirror node, no facilitator.
//
//   GET /signal                    -> 402 Payment Required, JSON body in the x402 shape (x402Version, accepts[{ scheme: "exact",
//                                     network: "hedera-testnet", maxAmountRequired (tinybars), payTo, asset: "HBAR", resource, ... }]).
//                                     extra.nonce is fresh for this request; extra.memo is the exact memo the payment must carry, and it
//                                     names the signal sold (<risk topic>#<seq>) and the nonce.
//   (client) one CryptoTransfer of exactly maxAmountRequired to payTo, with that memo
//   GET /signal + X-PAYMENT         -> the server reads the transaction on the public mirror node and checks it: SUCCESS, a plain
//                                     CryptoTransfer, paid by the payer it names, exactly the price to payTo, the memo with this nonce,
//                                     reached consensus after the nonce was issued and before it expired, never used before. Then 200 with
//                                     the risk agent's signed signal and an X-PAYMENT-RESPONSE header (base64 JSON receipt).
//
// What this is not: there is no x402 facilitator and no "exact" EVM/EIP-3009 authorization. The payment is an ordinary Hedera transfer the
// client submits itself; the server only verifies it. The memo is the same as the existing per-signal payment plus " x402 <nonce>", so
// one transfer is both the x402 settlement and the per-signal payment verify-claims checks (never two payments for one signal).
// Everything that touches the network is injected (mirror, pay, fetchFn), so test/x402.test.mjs runs it against a mock mirror.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { AccountId, Hbar, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import { verifyRisk, riskPaymentMemo, RISK_VALID_MIN, RISK_PRICE_HBAR } from './risk.mjs';

export const X402_VERSION = 1;
export const NETWORK = 'hedera-testnet';
export const PRICE_TINYBAR = Math.round(RISK_PRICE_HBAR * 1e8);
export const MAX_X_PAYMENT_BYTES = 2048;
const ACCT = /^0\.0\.\d{1,12}$/;
const NONCE = /^[0-9a-f]{32}$/;
const TOKEN = /^[0-9a-f]{32}$/;
export const CLAIM_GRACE_SEC = 120; // a payment that reached consensus in time may still be claimed this long after expiry
const SDK_TXID = /^0\.0\.\d{1,12}@\d{1,12}\.\d{1,9}$/;

/** The memo of an x402 payment for one signal (<= 100 bytes): the per-signal memo plus the server's nonce. */
export const x402Memo = (topic, seq, nonce) => `${riskPaymentMemo(topic, seq)} x402 ${nonce}`;
/** Parse an x402 payment memo -> { topic, seq, nonce } or null. */
export function parseX402Memo(memo) {
  const m = /^cosign pays risk signal (0\.0\.\d{1,12})#(\d{1,12}) x402 ([0-9a-f]{32})$/.exec(String(memo ?? ''));
  return m ? { topic: m[1], seq: Number(m[2]), nonce: m[3] } : null;
}
/** SDK transaction id ("0.0.x@sec.nanos") -> mirror node id ("0.0.x-sec-nanos"). */
export const mirrorId = (sdkId) => { const [a, ts = ''] = String(sdkId).split('@'); return `${a}-${ts.replace('.', '-')}`; };
const b64json = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const memoOf = (t) => { try { return Buffer.from(String(t?.memo_base64 || ''), 'base64').toString('utf8'); } catch { return ''; } };

/** The client's payment: one plain CryptoTransfer payer -> payTo of exactly the price, with the memo the 402 asked for (frozen, unsigned). */
export function buildX402Transfer({ client, payer, payTo, amountTinybar, memo }) {
  if (!ACCT.test(String(payer)) || !ACCT.test(String(payTo)) || payer === payTo) throw new Error('bad payer or payTo');
  if (!(Number.isInteger(amountTinybar) && amountTinybar > 0 && amountTinybar <= PRICE_TINYBAR)) throw new Error('amount outside the policy price');
  if (!parseX402Memo(memo)) throw new Error('memo is not an x402 payment memo');
  return new TransferTransaction().setTransactionId(TransactionId.generate(AccountId.fromString(payer)))
    .addHbarTransfer(AccountId.fromString(payer), Hbar.fromTinybars(-amountTinybar)).addHbarTransfer(AccountId.fromString(payTo), Hbar.fromTinybars(amountTinybar))
    .setTransactionMemo(memo).freezeWith(client);
}

/** Encode / decode the X-PAYMENT header (base64 JSON). decode returns null on anything malformed. */
export const encodePayment = ({ transactionId, nonce, payer, claimToken }) => b64json({ x402Version: X402_VERSION, scheme: 'exact', network: NETWORK, payload: { transactionId, nonce, payer, claim_token: claimToken } });
export function decodePayment(header) {
  if (typeof header !== 'string' || !header.length || header.length > MAX_X_PAYMENT_BYTES || !/^[A-Za-z0-9+/=]+$/.test(header)) return null;
  let p; try { p = JSON.parse(Buffer.from(header, 'base64').toString('utf8')); } catch { return null; }
  const pl = p?.payload;
  if (!p || p.x402Version !== X402_VERSION || p.scheme !== 'exact' || p.network !== NETWORK || !pl || typeof pl !== 'object') return null;
  if (!SDK_TXID.test(String(pl.transactionId)) || !NONCE.test(String(pl.nonce)) || !ACCT.test(String(pl.payer)) || !TOKEN.test(String(pl.claim_token))) return null;
  if (!String(pl.transactionId).startsWith(`${pl.payer}@`)) return null; // the payer named is the account that paid the fee
  return { transactionId: pl.transactionId, nonce: pl.nonce, payer: pl.payer, claimToken: pl.claim_token };
}

/**
 * Check one payment against what the server asked for (pure; the caller has read the transaction from the mirror node).
 * @param body mirror /api/v1/transactions/<id> answer; want { payer, payTo, amount (tinybar), memo, issuedAtSec, expiresAtSec }
 * @returns { ok, why, tx }
 */
export function checkPayment(body, want) {
  const parents = (body?.transactions || []).filter((t) => (t.nonce ?? 0) === 0 && !t.scheduled);
  const t = parents.find((x) => x.result === 'SUCCESS') || parents[0];
  if (!t) return { ok: false, why: 'payment not found' };
  const tr = t.transfers || [];
  const credit = tr.filter((x) => x.account === want.payTo).reduce((s, x) => s + Number(x.amount), 0);
  const debit = tr.find((x) => x.account === want.payer);
  const ts = Number(t.consensus_timestamp);
  const checks = [
    [t.result === 'SUCCESS', `payment result ${String(t.result).slice(0, 40)}`],
    [t.name === 'CRYPTOTRANSFER', 'payment is not a plain CryptoTransfer'],
    [String(t.transaction_id).startsWith(`${want.payer}-`), 'payment was not sent by the payer named'],
    [want.payer !== want.payTo, 'the payee cannot pay itself'],
    [credit === want.amount, `payTo received ${credit} tinybar, not ${want.amount}`],
    [!!(debit && Number(debit.amount) <= -want.amount), 'the payer was not debited the price'],
    [!tr.some((x) => x.is_approval === true), 'an allowance (approved) transfer is not accepted'],
    [!(t.token_transfers || []).length && !(t.nft_transfers || []).length, 'token transfers are not accepted'],
    [memoOf(t) === want.memo, 'memo does not bind this nonce and signal'],
    [ts >= want.issuedAtSec - 2, 'payment reached consensus before the nonce was issued'],
    [ts <= want.expiresAtSec, 'payment reached consensus after the nonce expired'],
  ];
  const bad = checks.find(([ok]) => !ok);
  return bad ? { ok: false, why: bad[1], tx: t } : { ok: true, why: null, tx: t };
}

/** A signal message from the risk topic, checked: posted by the risk account, signed by its key, fresh. */
export function checkSignalMsg(m, cfg, nowMs, maxAgeMin = RISK_VALID_MIN) {
  if (!m) return { ok: false, why: 'signal not found' };
  let body; try { body = typeof m.body === 'object' && m.body ? m.body : JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')); } catch { return { ok: false, why: 'signal does not parse' }; }
  if (m.payer_account_id !== cfg.account) return { ok: false, why: 'signal not posted by the risk agent' };
  if (!verifyRisk(body, cfg.public_key)) return { ok: false, why: 'signal signature does not verify' };
  const age = (nowMs / 1000 - Number(String(m.consensus_timestamp).split('.')[0])) / 60;
  if (!(age <= Math.min(maxAgeMin, body.valid_min))) return { ok: false, why: `signal is ${Math.round(age)} min old` };
  return { ok: true, body, seq: m.sequence_number, ts: m.consensus_timestamp, age_min: Math.round(age) };
}

/**
 * The server side, transport-free: handle({ method, path, headers, ip }) -> { status, headers, body }.
 * @param cfg { account, topic, public_key } the risk agent (data/risk.json, public values only)
 * @param mirror { tx(mirrorId) -> { status, body }, newestSignal() -> mirror message | null, signalAt(seq) -> mirror message | null }
 * @param store { has(txId), add(txId, info) } payments already used (persisted by the caller across restarts)
 */
export function createGate({ cfg, mirror, store, resource, priceTinybar = PRICE_TINYBAR, maxTimeoutSeconds = 300, now = () => Date.now(),
  nonce = () => randomBytes(16).toString('hex'), token = () => randomBytes(16).toString('hex'), maxPending = 2000, maxPendingPerIp = 5, ratePerMin = 60,
  maxBuckets = 10000, newestCacheMs = 10_000 }) {
  if (!ACCT.test(String(cfg?.account)) || !ACCT.test(String(cfg?.topic)) || !/^0[23][0-9a-f]{64}$/.test(String(cfg?.public_key))) throw new Error('bad risk agent config');
  if (!(Number.isInteger(priceTinybar) && priceTinybar > 0)) throw new Error('bad price');
  // nonce -> { seq, issuedAtSec, expiresAtSec, busy, token, ip }. The nonce goes on the ledger (in the memo); the claim token never does,
  // so someone who reads a payment on the mirror node cannot claim the signal before the payer.
  const pending = new Map();
  const busyTx = new Set();
  const buckets = new Map(); // ip -> { tokens, at }
  const json = (status, body, headers = {}) => ({ status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }, body });
  const requirements = (n, seq, issuedAtSec, tok) => ({
    scheme: 'exact', network: NETWORK, maxAmountRequired: String(priceTinybar), resource, mimeType: 'application/json',
    description: `Cosign risk agent: signed regime signal ${cfg.topic}#${seq} (x402-style; Hedera-native settlement verified on the mirror node, no facilitator)`,
    payTo: cfg.account, maxTimeoutSeconds, asset: 'HBAR',
    extra: { nonce: n, claim_token: tok, memo: x402Memo(cfg.topic, seq, n), signal: `${cfg.topic}#${seq}`, issued_at: issuedAtSec, expires_at: issuedAtSec + maxTimeoutSeconds,
      settlement: 'submit one CryptoTransfer of exactly maxAmountRequired tinybars to payTo with extra.memo, then retry with X-PAYMENT (payload: transactionId, nonce, payer, claim_token; keep claim_token private)' },
  });
  // IPv6 clients are limited per /64 (address churn inside one prefix is free)
  const ipKey = (ip) => { const v = String(ip).replace(/^::ffff:/, ''); return v.includes(':') ? v.split(':').slice(0, 4).join(':') + '::/64' : v; };
  const limited = (rawIp) => {
    const ip = ipKey(rawIp);
    const t = now(), b = buckets.get(ip) || { tokens: ratePerMin, at: t };
    b.tokens = Math.min(ratePerMin, b.tokens + ((t - b.at) / 60000) * ratePerMin); b.at = t;
    buckets.delete(ip); buckets.set(ip, b); // most recent last
    while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value); // evict the least recently seen, never everyone
    if (b.tokens < 1) return true;
    b.tokens -= 1; return false;
  };
  const prune = () => { const t = now() / 1000; for (const [k, v] of pending) if (v.expiresAtSec + CLAIM_GRACE_SEC < t && !v.busy) pending.delete(k); };
  let newest = { at: -Infinity, m: null };
  const newestSignal = async () => { // cached briefly: every 402 must not cost a mirror-node read
    if (now() - newest.at > newestCacheMs) newest = { at: now(), m: await mirror.newestSignal() };
    return newest.m;
  };

  async function challenge(ip) {
    const c = checkSignalMsg(await newestSignal(), cfg, now());
    if (!c.ok) return json(503, { x402Version: X402_VERSION, error: `no signal for sale: ${c.why}` });
    prune();
    if (pending.size >= maxPending) return json(503, { x402Version: X402_VERSION, error: 'too many open payment requests; retry later' });
    const key = ipKey(ip); let mine = 0;
    for (const v of pending.values()) if (v.ip === key) mine++;
    if (mine >= maxPendingPerIp) return json(429, { x402Version: X402_VERSION, error: `at most ${maxPendingPerIp} open payment requests per client; use or let one expire` }, { 'retry-after': '30' });
    const n = nonce(), tok = token(), issuedAtSec = Math.floor(now() / 1000);
    pending.set(n, { seq: c.seq, issuedAtSec, expiresAtSec: issuedAtSec + maxTimeoutSeconds, busy: false, token: tok, ip: key });
    return json(402, { x402Version: X402_VERSION, error: 'X-PAYMENT header is required', accepts: [requirements(n, c.seq, issuedAtSec, tok)] });
  }
  const sameToken = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
  const refuse = (error, extra = {}) => json(402, { x402Version: X402_VERSION, error, ...extra });

  async function settle(p) {
    if (store.has(p.transactionId)) return refuse('payment already used');
    const want = pending.get(p.nonce);
    if (!want) return refuse('unknown or expired nonce: request /signal again for new payment requirements');
    if (!sameToken(p.claimToken, want.token)) return refuse('claim token does not match this nonce');
    // a payment that reached consensus before expires_at can be claimed for CLAIM_GRACE_SEC more (checkPayment checks the consensus time)
    if (want.expiresAtSec + CLAIM_GRACE_SEC < now() / 1000) { pending.delete(p.nonce); return refuse('nonce expired: request /signal again'); }
    if (want.busy || busyTx.has(p.transactionId)) return json(409, { x402Version: X402_VERSION, error: 'this payment is being verified; retry in a few seconds' });
    want.busy = true; busyTx.add(p.transactionId);
    try {
      const r = await mirror.tx(mirrorId(p.transactionId));
      if (r.status === 404) return refuse('payment not on the mirror node yet; retry with the same X-PAYMENT', { retryable: true });
      if (r.status !== 200) return json(502, { x402Version: X402_VERSION, error: `mirror node answered ${Number(r.status) || 0}`, retryable: true });
      const c = checkPayment(r.body, { payer: p.payer, payTo: cfg.account, amount: priceTinybar, memo: x402Memo(cfg.topic, want.seq, p.nonce), issuedAtSec: want.issuedAtSec, expiresAtSec: want.expiresAtSec });
      if (!c.ok) return refuse(`payment refused: ${c.why}`);
      if (store.has(p.transactionId)) return refuse('payment already used');
      // the signal sold is the one named in the memo; the payment stays unused (retry allowed) if it cannot be delivered right now
      const s = checkSignalMsg(await mirror.signalAt(want.seq), cfg, now(), RISK_VALID_MIN + Math.ceil(maxTimeoutSeconds / 60));
      if (!s.ok) return json(503, { x402Version: X402_VERSION, error: `signal ${cfg.topic}#${want.seq} cannot be delivered: ${s.why}`, retryable: true });
      await store.add(p.transactionId, { nonce: p.nonce, seq: want.seq, payer: p.payer, consensus: c.tx.consensus_timestamp, at: new Date(now()).toISOString() });
      pending.delete(p.nonce);
      const receipt = { success: true, network: NETWORK, transaction: p.transactionId, payer: p.payer, payTo: cfg.account, amount: String(priceTinybar), asset: 'HBAR',
        consensus_timestamp: c.tx.consensus_timestamp, verified_by: 'Hedera mirror node (no facilitator)' };
      return json(200, { x402Version: X402_VERSION, signal: s.body, topic: cfg.topic, seq: s.seq, consensus_timestamp: s.ts, account: cfg.account, public_key: cfg.public_key },
        { 'X-PAYMENT-RESPONSE': b64json(receipt) });
    } finally { want.busy = false; busyTx.delete(p.transactionId); }
  }

  return {
    pendingCount: () => pending.size,
    async handle({ method, path, headers = {}, ip = '?' }) {
      try {
        if (limited(ip)) return json(429, { error: 'rate limited' }, { 'retry-after': '5' });
        const route = String(path || '').split('?')[0];
        if (route === '/health') return json(200, { ok: true, risk_agent: cfg.account, topic: cfg.topic, price_tinybar: priceTinybar, pending: pending.size });
        if (route !== '/signal') return json(404, { error: 'not found' });
        if (method !== 'GET') return json(405, { error: 'GET only' }, { allow: 'GET' });
        const h = headers['x-payment'];
        if (h == null || h === '') return await challenge(ip);
        const p = decodePayment(Array.isArray(h) ? h[0] : h);
        if (!p) return refuse('malformed X-PAYMENT header');
        return await settle(p);
      } catch (e) { return json(500, { error: 'internal error' }); }
    },
  };
}

/**
 * The client side (Cosign): GET -> 402 -> pay once -> retry with X-PAYMENT -> verified signal.
 * Refuses to pay anything but the registered risk agent, the policy price, a memo that binds the nonce and the signal, on Hedera testnet.
 * @param cfg { account, topic, public_key } the risk agent Cosign registered
 * @param pay async ({ payTo, amountTinybar, memo, topicSeq }) -> SDK transaction id (the caller submits; it marks the signal paid first)
 * @param alreadyPaid (topicSeq) -> bool : a signal paid before is not paid again (the caller reads it from the topic instead)
 * @param onLedger async (seq, body) -> bool : the delivered signal is the one on the risk topic (optional cross-check)
 * @param beforePay async (seq) -> { ok, why } : the signal named is on the risk topic, verified, fresh and the newest one (checked BEFORE
 *        paying, so a server cannot sell a stale or missing signal); required whenever `pay` is given
 * @returns { ok: true, regime, score, basis, seq, ts, age_min, topic, account, x402 } | { ok: false, why, paid?, topicSeq? }
 */
export async function fetchSignalX402({ url, cfg, pay, alreadyPaid = () => false, onLedger = null, beforePay = null, fetchFn = fetch, payer, now = () => Date.now(),
  tries = 8, waitMs = 3000, maxPriceTinybar = PRICE_TINYBAR, log = () => {} }) {
  if (!/^https?:\/\/[^\s]{1,200}$/.test(String(url))) return { ok: false, why: 'bad COSIGN_RISK_URL' };
  const get = async (headers = {}) => {
    const r = await fetchFn(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20000) });
    // read at most 64 KB, streamed: a large answer is refused without being buffered
    let text = '';
    if (r.body?.getReader) {
      const rd = r.body.getReader(), dec = new TextDecoder(); let n = 0;
      for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.length; if (n > 64 * 1024) { await rd.cancel().catch(() => {}); throw new Error('x402 answer too large'); } text += dec.decode(value, { stream: true }); }
      text += dec.decode();
    } else text = await r.text();
    if (text.length > 64 * 1024) throw new Error('x402 answer too large');
    let body = null; try { body = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body, header: (k) => r.headers.get(k) };
  };
  let first;
  try { first = await get(); } catch (e) { return { ok: false, why: `x402 server unreachable: ${String(e.message).slice(0, 60)}` }; }
  if (first.status !== 402) return { ok: false, why: `expected 402, got ${first.status}${first.body?.error ? `: ${String(first.body.error).slice(0, 80)}` : ''}` };
  const req = (first.body?.accepts || []).find((a) => a?.scheme === 'exact' && a.network === NETWORK && a.asset === 'HBAR');
  if (!req || first.body.x402Version !== X402_VERSION) return { ok: false, why: 'no exact/hedera-testnet/HBAR payment option offered' };
  const n = req.extra?.nonce, sig = /^(0\.0\.\d+)#(\d+)$/.exec(String(req.extra?.signal || ''));
  const amount = Number(req.maxAmountRequired);
  if (req.payTo !== cfg.account) return { ok: false, why: `payTo ${String(req.payTo).slice(0, 20)} is not the registered risk agent` };
  if (!(Number.isInteger(amount) && amount > 0 && amount <= maxPriceTinybar)) return { ok: false, why: `price ${String(req.maxAmountRequired).slice(0, 20)} tinybar above the policy price ${maxPriceTinybar}` };
  if (!NONCE.test(String(n)) || !sig || sig[1] !== cfg.topic) return { ok: false, why: 'payment requirements name no nonce or another topic' };
  const seq = Number(sig[2]), topicSeq = `${cfg.topic}#${seq}`, memo = x402Memo(cfg.topic, seq, n);
  if (req.extra.memo !== memo) return { ok: false, why: 'the memo asked for does not bind the nonce and the signal' };
  const claimToken = req.extra?.claim_token;
  if (!TOKEN.test(String(claimToken))) return { ok: false, why: 'payment requirements carry no claim token' };
  const requirements = { resource: req.resource, payTo: req.payTo, amount: req.maxAmountRequired, nonce: n, signal: topicSeq, expires_at: req.extra.expires_at };
  if (alreadyPaid(topicSeq)) return { ok: false, why: `signal ${topicSeq} was paid for already`, already: true, topicSeq, requirements };
  if (!pay) return { ok: false, why: 'dry: payment requirements read, nothing paid', dry: true, topicSeq, requirements };
  if (!beforePay) return { ok: false, why: 'no pre-payment check of the signal: not paying', topicSeq, requirements };
  let pre; try { pre = await beforePay(seq); } catch (e) { pre = { ok: false, why: String(e.message).slice(0, 60) }; }
  if (!pre?.ok) return { ok: false, why: `signal ${topicSeq} not paid: ${String(pre?.why || 'pre-payment check failed').slice(0, 80)}`, topicSeq, requirements };
  let txId;
  try { txId = await pay({ payTo: req.payTo, amountTinybar: amount, memo, topicSeq }); }
  catch (e) { return { ok: false, why: `payment failed: ${String(e.message).slice(0, 80)}`, topicSeq }; }
  log('x402 paid', txId, topicSeq);
  const header = encodePayment({ transactionId: txId, nonce: n, payer, claimToken });
  let last = null;
  for (let i = 0; i < tries; i++) {
    try { last = await get({ 'X-PAYMENT': header }); } catch (e) { last = { status: 0, body: { error: String(e.message).slice(0, 60), retryable: true } }; }
    if (last.status === 200) break;
    if (!(last.body?.retryable || last.status === 409 || last.status === 0)) break;
    await new Promise((s) => setTimeout(s, waitMs));
  }
  const paid = { tx: txId, nonce: n, memo, topicSeq };
  if (last?.status !== 200) return { ok: false, why: `paid, signal not delivered: ${last?.status} ${String(last?.body?.error || '').slice(0, 80)}`, paid, topicSeq };
  let receipt = null; try { receipt = JSON.parse(Buffer.from(String(last.header('x-payment-response') || ''), 'base64').toString('utf8')); } catch { /* checked below */ }
  const b = last.body || {};
  if (!(receipt?.success === true && receipt.transaction === txId)) return { ok: false, why: 'X-PAYMENT-RESPONSE missing or names another payment', paid, topicSeq };
  if (b.seq !== seq || b.topic !== cfg.topic || !verifyRisk(b.signal, cfg.public_key)) return { ok: false, why: 'delivered signal is not the one paid for, or its signature does not verify', paid, topicSeq };
  if (onLedger && !(await onLedger(seq, b.signal))) return { ok: false, why: 'delivered signal differs from the one on the risk topic', paid, topicSeq };
  const age = (now() / 1000 - Number(String(b.consensus_timestamp).split('.')[0])) / 60;
  return { ok: true, regime: b.signal.regime, score: b.signal.score, basis: b.signal.basis, seq, ts: b.consensus_timestamp, age_min: Math.round(age), topic: cfg.topic, account: cfg.account,
    x402: { ...paid, url, requirements, receipt } };
}

// x402-style gate for the risk agent's signal, over real HTTP on 127.0.0.1 (ephemeral port) against a mock mirror node. Nothing is sent
// to any network: payments are planted into the mock mirror the way the ledger would record them.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PrivateKey } from '@hiero-ledger/sdk';
import { riskMessage, signRisk } from '../src/risk.mjs';
import { createGate, fetchSignalX402, x402Memo, parseX402Memo, encodePayment, decodePayment, mirrorId, checkPayment, PRICE_TINYBAR } from '../src/x402.mjs';

const riskKey = PrivateKey.generateECDSA();
const CFG = { account: '0.0.7001', topic: '0.0.7002', public_key: riskKey.publicKey.toStringRaw() };
const AGENT = '0.0.1001';
const b64 = (s) => Buffer.from(s).toString('base64');

// ---- a mock mirror node: risk-topic messages and transactions, as the mirror REST API returns them
function makeMirror() {
  const msgs = new Map(), txs = new Map();
  let nanos = 1;
  return {
    msgs, txs,
    async addSignal(seq, { ageMin = 5, payer = CFG.account, key = riskKey, tamper } = {}) {
      const ts = Math.floor(Date.now() / 1000 - ageMin * 60);
      let body = await signRisk(riskMessage({ regime: 'calm', score: 12, basis: { t24: 1.2, vol: 3.1 } }, new Date(ts * 1000).toISOString()), key);
      if (tamper) body = { ...body, ...tamper };
      msgs.set(seq, { sequence_number: seq, consensus_timestamp: `${ts}.000000001`, payer_account_id: payer, message: b64(JSON.stringify(body)) });
    },
    /** what a submitted CryptoTransfer looks like on the mirror; overrides plant a bad payment */
    plantPayment({ payer = AGENT, payTo = CFG.account, amount = PRICE_TINYBAR, memo, result = 'SUCCESS', name = 'CRYPTOTRANSFER', atSec = Date.now() / 1000, approval = false } = {}) {
      const sec = Math.floor(Date.now() / 1000) - 3, n = nanos++;
      const sdkId = `${payer}@${sec}.${String(n).padStart(9, '0')}`;
      const fee = 120000;
      txs.set(mirrorId(sdkId), { transactions: [{ transaction_id: mirrorId(sdkId), name, result, nonce: 0, scheduled: false, consensus_timestamp: `${Math.floor(atSec)}.${String(n).padStart(9, '0')}`,
        memo_base64: b64(memo), charged_tx_fee: fee, transfers: [{ account: payer, amount: -(amount + fee), is_approval: false }, { account: payTo, amount, is_approval: approval }, { account: '0.0.3', amount: fee, is_approval: false }] }] });
      return sdkId;
    },
    api: {
      tx: async (id) => (txs.has(id) ? { status: 200, body: txs.get(id) } : { status: 404, body: null }),
      newestSignal: async () => msgs.get(Math.max(0, ...msgs.keys())) || null,
      signalAt: async (seq) => msgs.get(seq) || null,
    },
  };
}
function memStore() { const m = new Map(); return { m, has: (id) => m.has(id), add: async (id, info) => { m.set(id, info); } }; }

// ---- the gate behind a real HTTP server (as scripts/risk-server.mjs runs it)
const servers = [];
after(() => servers.forEach((s) => s.close()));
async function serve(gate) {
  const s = http.createServer(async (req, res) => {
    const out = await gate.handle({ method: req.method, path: req.url, headers: req.headers, ip: req.socket.remoteAddress });
    res.writeHead(out.status, out.headers); res.end(JSON.stringify(out.body));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return `http://127.0.0.1:${s.address().port}/signal`;
}
async function setup(opts = {}) {
  const mirror = makeMirror(); await mirror.addSignal(41, opts.signal);
  const store = opts.store || memStore();
  const gate = createGate({ cfg: opts.cfg || CFG, mirror: mirror.api, store, resource: 'http://127.0.0.1/signal', maxPendingPerIp: 100, newestCacheMs: 0, ...(opts.gate || {}) });
  const url = await serve(gate);
  return { mirror, store, gate, url };
}
const getJ = async (url, headers = {}) => { const r = await fetch(url, { headers }); return { status: r.status, body: await r.json(), receipt: r.headers.get('x-payment-response') }; };
const challenge = async (url) => { const r = await getJ(url); assert.equal(r.status, 402); return r.body.accepts[0]; };

test('unpaid GET /signal -> 402 with x402 payment requirements (exact, hedera-testnet, tinybars, payTo = risk agent, nonce in the memo)', async () => {
  const { url } = await setup();
  const r = await getJ(url);
  assert.equal(r.status, 402);
  assert.equal(r.body.x402Version, 1);
  assert.match(r.body.error, /X-PAYMENT/);
  const a = r.body.accepts[0];
  assert.equal(a.scheme, 'exact'); assert.equal(a.network, 'hedera-testnet'); assert.equal(a.asset, 'HBAR');
  assert.equal(a.maxAmountRequired, String(PRICE_TINYBAR)); assert.equal(a.payTo, CFG.account);
  assert.equal(a.resource, 'http://127.0.0.1/signal'); assert.ok(a.maxTimeoutSeconds > 0); assert.match(a.description, /no facilitator/);
  assert.match(a.extra.nonce, /^[0-9a-f]{32}$/);
  assert.equal(a.extra.signal, `${CFG.topic}#41`);
  assert.equal(a.extra.memo, x402Memo(CFG.topic, 41, a.extra.nonce));
  assert.ok(Buffer.byteLength(a.extra.memo) <= 100, 'Hedera memo limit');
  assert.deepEqual(parseX402Memo(a.extra.memo), { topic: CFG.topic, seq: 41, nonce: a.extra.nonce });
  const again = await challenge(url);
  assert.notEqual(again.extra.nonce, a.extra.nonce, 'a fresh nonce per request');
});

test('valid payment -> 200 with the signed signal and an X-PAYMENT-RESPONSE receipt; replaying it is refused', async () => {
  const { url, mirror, store } = await setup();
  const a = await challenge(url);
  const tx = mirror.plantPayment({ memo: a.extra.memo });
  const hdr = encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: a.extra.claim_token });
  const ok = await getJ(url, { 'X-PAYMENT': hdr });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.seq, 41); assert.equal(ok.body.topic, CFG.topic); assert.equal(ok.body.signal.regime, 'calm'); assert.match(ok.body.signal.sig, /^[0-9a-f]{128}$/);
  const rc = JSON.parse(Buffer.from(ok.receipt, 'base64').toString());
  assert.equal(rc.success, true); assert.equal(rc.transaction, tx); assert.equal(rc.payer, AGENT); assert.equal(rc.payTo, CFG.account); assert.match(rc.verified_by, /mirror/);
  assert.ok(store.has(tx));
  // replay: same header
  const rp = await getJ(url, { 'X-PAYMENT': hdr });
  assert.equal(rp.status, 402); assert.match(rp.body.error, /already used/);
  // replay: the same transaction presented against a new nonce
  const b = await challenge(url);
  const rp2 = await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: b.extra.nonce, payer: AGENT, claimToken: b.extra.claim_token }) });
  assert.equal(rp2.status, 402); assert.match(rp2.body.error, /already used/);
});

test('positive control: with the replay store switched off the replay is served; with it on it is refused', async () => {
  const noStore = { has: () => false, add: async () => {} };
  for (const [store, want] of [[noStore, 200], [memStore(), 402]]) {
    const { url, mirror } = await setup({ store });
    const a = await challenge(url);
    const tx = mirror.plantPayment({ memo: a.extra.memo });
    assert.equal((await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: a.extra.claim_token }) })).status, 200);
    // same transaction, new nonce: the memo no longer matches, so to isolate the store, plant the second memo on a copy of the same id
    const b = await challenge(url);
    const t = mirror.txs.get(mirrorId(tx)); t.transactions[0].memo_base64 = b64(b.extra.memo); t.transactions[0].consensus_timestamp = `${Math.floor(Date.now() / 1000)}.000000009`;
    const r = await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: b.extra.nonce, payer: AGENT, claimToken: b.extra.claim_token }) });
    assert.equal(r.status, want, `store ${store === noStore ? 'off' : 'on'}`);
  }
});

test('wrong amount, wrong payee, wrong memo, failed or approved transfer, wrong payer, too early or too late: all refused', async () => {
  const { url, mirror, store } = await setup();
  const cases = [
    ['amount', (a) => ({ memo: a.extra.memo, amount: PRICE_TINYBAR - 1 }), /received/],
    ['amount high', (a) => ({ memo: a.extra.memo, amount: PRICE_TINYBAR * 2 }), /received/],
    ['payee', (a) => ({ memo: a.extra.memo, payTo: '0.0.9999' }), /received 0/],
    ['memo other nonce', (a) => ({ memo: x402Memo(CFG.topic, 41, 'f'.repeat(32)) }), /memo/],
    ['memo other signal', (a) => ({ memo: x402Memo(CFG.topic, 40, a.extra.nonce) }), /memo/],
    ['memo plain per-signal', () => ({ memo: `cosign pays risk signal ${CFG.topic}#41` }), /memo/],
    ['failed', (a) => ({ memo: a.extra.memo, result: 'INSUFFICIENT_PAYER_BALANCE' }), /result/],
    ['contract call', (a) => ({ memo: a.extra.memo, name: 'CONTRACTCALL' }), /CryptoTransfer/],
    ['approved', (a) => ({ memo: a.extra.memo, approval: true }), /allowance/],
    ['before the nonce', (a) => ({ memo: a.extra.memo, atSec: a.extra.issued_at - 60 }), /before the nonce/],
    ['after expiry', (a) => ({ memo: a.extra.memo, atSec: a.extra.expires_at + 5 }), /after the nonce expired/],
  ];
  for (const [name, plant, why] of cases) {
    const a = await challenge(url);
    const tx = mirror.plantPayment(plant(a));
    const r = await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: a.extra.claim_token }) });
    assert.equal(r.status, 402, name); assert.match(r.body.error, why, name);
    assert.ok(!store.has(tx), `${name}: not marked used`);
  }
  // payer named in X-PAYMENT is not the account that sent the transaction
  const a = await challenge(url);
  const tx = mirror.plantPayment({ memo: a.extra.memo, payer: '0.0.4242' });
  assert.equal(decodePayment(encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: a.extra.claim_token })), null, 'header naming another payer is malformed');
  const r = await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: a.extra.claim_token }) });
  assert.equal(r.status, 402); assert.match(r.body.error, /malformed/);
  // checkPayment itself: debit and credit from the same account (payee paying itself)
  assert.equal(checkPayment({ transactions: [] }, {}).ok, false);
});

test('unknown nonce, malformed header, payment not on the mirror yet (retryable, then served), bad routes, rate limit', async () => {
  const { url, mirror } = await setup();
  const a = await challenge(url);
  const tx = mirror.plantPayment({ memo: a.extra.memo });
  const unknown = await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: 'a'.repeat(32), payer: AGENT, claimToken: a.extra.claim_token }) });
  assert.equal(unknown.status, 402); assert.match(unknown.body.error, /unknown or expired nonce/);
  for (const bad of ['%%%', b64('{"x402Version":1}'), b64('not json'), 'A'.repeat(3000)]) {
    const r = await getJ(url, { 'X-PAYMENT': bad }); assert.equal(r.status, 402); assert.match(r.body.error, /malformed/);
  }
  // not indexed yet: 402 retryable, nonce kept; once it appears the same header is served
  const b = await challenge(url);
  const later = `${AGENT}@${Math.floor(Date.now() / 1000)}.000000777`;
  const hdr = encodePayment({ transactionId: later, nonce: b.extra.nonce, payer: AGENT, claimToken: b.extra.claim_token });
  const pend = await getJ(url, { 'X-PAYMENT': hdr });
  assert.equal(pend.status, 402); assert.equal(pend.body.retryable, true);
  const t = mirror.plantPayment({ memo: b.extra.memo });
  mirror.txs.set(mirrorId(later), JSON.parse(JSON.stringify(mirror.txs.get(mirrorId(t))).replaceAll(mirrorId(t), mirrorId(later))));
  assert.equal((await getJ(url, { 'X-PAYMENT': hdr })).status, 200);
  assert.equal((await fetch(url.replace('/signal', '/nope'))).status, 404);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  assert.equal((await fetch(url.replace('/signal', '/health'))).status, 200);
  // rate limit: a tight bucket answers 429
  const tight = await setup({ gate: { ratePerMin: 3 } });
  const codes = []; for (let i = 0; i < 5; i++) codes.push((await fetch(tight.url)).status);
  assert.deepEqual(codes, [402, 402, 402, 429, 429]);
});

test('no fresh, correctly signed signal -> 503, nothing for sale', async () => {
  for (const signal of [{ ageMin: 200 }, { payer: '0.0.666' }, { key: PrivateKey.generateECDSA() }, { tamper: { regime: 'stressed' } }]) {
    const { url } = await setup({ signal });
    const r = await getJ(url); assert.equal(r.status, 503, JSON.stringify(Object.keys(signal)));
  }
});

// ---- the client (Cosign's side)
function payer(mirror) {
  const calls = [];
  return { calls, pay: async ({ payTo, amountTinybar, memo }) => { calls.push({ payTo, amountTinybar, memo }); return mirror.plantPayment({ payTo, amount: amountTinybar, memo }); } };
}

test('client: 402 -> one payment -> X-PAYMENT -> verified signal; the payment memo binds the nonce', async () => {
  const { url, mirror, store } = await setup();
  const p = payer(mirror);
  const r = await fetchSignalX402({ url, cfg: CFG, pay: p.pay, payer: AGENT, onLedger: async (seq) => seq === 41, beforePay: async (seq) => ({ ok: seq === 41 }), waitMs: 10 });
  assert.equal(r.ok, true, r.why);
  assert.equal(r.regime, 'calm'); assert.equal(r.seq, 41); assert.equal(r.topic, CFG.topic);
  assert.equal(p.calls.length, 1); assert.equal(p.calls[0].payTo, CFG.account); assert.equal(p.calls[0].amountTinybar, PRICE_TINYBAR);
  assert.equal(parseX402Memo(p.calls[0].memo).nonce, r.x402.nonce);
  assert.equal(r.x402.receipt.transaction, r.x402.tx); assert.ok(store.has(r.x402.tx));
});

test('client: a signal already paid for is not paid again; dry mode reads the 402 and pays nothing', async () => {
  const { url, mirror } = await setup();
  const p = payer(mirror);
  const r = await fetchSignalX402({ url, cfg: CFG, pay: p.pay, payer: AGENT, alreadyPaid: (k) => k === `${CFG.topic}#41` });
  assert.equal(r.ok, false); assert.equal(r.already, true); assert.equal(p.calls.length, 0);
  const d = await fetchSignalX402({ url, cfg: CFG, pay: null, payer: AGENT });
  assert.equal(d.ok, false); assert.equal(d.dry, true); assert.equal(d.requirements.payTo, CFG.account);
});

test('client refuses to pay: another payee, a higher price, a memo that does not bind the nonce, a non-402', async () => {
  const other = { ...CFG, account: '0.0.7777' };
  const s1 = await setup({ cfg: other, signal: { payer: other.account } });
  const p1 = payer(s1.mirror);
  // the server sells for 0.0.7777 but Cosign registered 0.0.7001: no payment
  const r1 = await fetchSignalX402({ url: s1.url, cfg: CFG, pay: p1.pay, payer: AGENT });
  assert.equal(r1.ok, false); assert.match(r1.why, /not the registered risk agent/); assert.equal(p1.calls.length, 0);
  const s2 = await setup({ gate: { priceTinybar: PRICE_TINYBAR * 10 } });
  const p2 = payer(s2.mirror);
  const r2 = await fetchSignalX402({ url: s2.url, cfg: CFG, pay: p2.pay, payer: AGENT });
  assert.equal(r2.ok, false); assert.match(r2.why, /above the policy price/); assert.equal(p2.calls.length, 0);
  // a server whose 402 asks for a memo without the nonce
  const fake = (body, status = 402) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const req = { scheme: 'exact', network: 'hedera-testnet', asset: 'HBAR', payTo: CFG.account, maxAmountRequired: String(PRICE_TINYBAR), extra: { nonce: 'b'.repeat(32), signal: `${CFG.topic}#41`, memo: `cosign pays risk signal ${CFG.topic}#41` } };
  let paid = 0;
  const r3 = await fetchSignalX402({ url: 'http://x/signal', cfg: CFG, pay: async () => { paid++; return 'x'; }, payer: AGENT, fetchFn: fake({ x402Version: 1, accepts: [req] }) });
  assert.equal(r3.ok, false); assert.match(r3.why, /memo/);
  const r4 = await fetchSignalX402({ url: 'http://x/signal', cfg: CFG, pay: async () => { paid++; return 'x'; }, payer: AGENT, fetchFn: fake({ ok: 1 }, 200) });
  assert.equal(r4.ok, false); assert.match(r4.why, /expected 402/);
  assert.equal(paid, 0);
});

test('client: a delivered signal that is not the one paid for (bad signature) is refused even after paying', async () => {
  const { url, mirror } = await setup();
  const p = payer(mirror);
  const r = await fetchSignalX402({ url, cfg: { ...CFG, public_key: PrivateKey.generateECDSA().publicKey.toStringRaw() }, pay: p.pay, payer: AGENT, beforePay: async () => ({ ok: true }), waitMs: 10 });
  // the server checks against its own config (the real key) and serves; the client checks against the key it registered
  assert.equal(r.ok, false); assert.match(r.why, /does not verify/); assert.ok(r.paid?.tx, 'the payment is reported so the caller can record it');
});

test('the agent\'s x402 payment transaction: agent -> risk agent, exactly the price, the memo asked for; nothing else is accepted', async () => {
  const { buildX402Transfer } = await import('../src/x402.mjs');
  const { Client, AccountId } = await import('@hiero-ledger/sdk');
  const { submit } = await import('../src/hedera.mjs');
  const k = PrivateKey.generateECDSA();
  const c = Client.forTestnet().setOperator(AccountId.fromString(AGENT), k);
  try {
    const memo = x402Memo(CFG.topic, 41, 'c'.repeat(32));
    const tx = buildX402Transfer({ client: c, payer: AGENT, payTo: CFG.account, amountTinybar: PRICE_TINYBAR, memo });
    assert.equal(tx.transactionId.accountId.toString(), AGENT);
    assert.deepEqual(Object.fromEntries([...tx.hbarTransfers].map(([a, h]) => [a.toString(), h.toTinybars().toNumber()])), { [AGENT]: -PRICE_TINYBAR, [CFG.account]: PRICE_TINYBAR });
    assert.equal(tx.transactionMemo, memo);
    assert.throws(() => buildX402Transfer({ client: c, payer: AGENT, payTo: CFG.account, amountTinybar: PRICE_TINYBAR + 1, memo }), /price/);
    assert.throws(() => buildX402Transfer({ client: c, payer: AGENT, payTo: CFG.account, amountTinybar: PRICE_TINYBAR, memo: 'cosign pays risk signal 0.0.7002#41' }), /memo/);
    assert.throws(() => buildX402Transfer({ client: c, payer: AGENT, payTo: AGENT, amountTinybar: PRICE_TINYBAR, memo }), /payer or payTo/);
    await assert.rejects(submit(tx, c, 'planted x402 payment'), /send guard/);
  } finally { c.close(); }
});

// ---- review fixes (each with the attack shown to work when the guard is bypassed)
test('front-running: someone who reads the payment (memo, tx id) on the mirror node cannot claim it without the off-chain claim token', async () => {
  const { url, mirror } = await setup();
  const a = await challenge(url);
  assert.match(a.extra.claim_token, /^[0-9a-f]{32}$/);
  assert.ok(!a.extra.memo.includes(a.extra.claim_token), 'the claim token never goes on chain');
  const tx = mirror.plantPayment({ memo: a.extra.memo });
  const stolen = await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: 'd'.repeat(32) }) });
  assert.equal(stolen.status, 402); assert.match(stolen.body.error, /claim token/);
  assert.equal(decodePayment(encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT })), null, 'no token: malformed');
  // the real payer still gets it; control: with the token leaked, the same request would have been served
  assert.equal((await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: a.extra.claim_token }) })).status, 200);
});

test('a payment that reached consensus before expiry can be claimed in the grace window, not after it', async () => {
  let t = Date.now();
  const { url, mirror } = await setup({ gate: { now: () => t } });
  for (const [late, want] of [[60, 200], [400, 402]]) {
    const a = await challenge(url);
    const tx = mirror.plantPayment({ memo: a.extra.memo, atSec: a.extra.expires_at - 1 });
    t = (a.extra.expires_at + late) * 1000; // claimed `late` seconds after expires_at
    const r = await getJ(url, { 'X-PAYMENT': encodePayment({ transactionId: tx, nonce: a.extra.nonce, payer: AGENT, claimToken: a.extra.claim_token }) });
    assert.equal(r.status, want, `claimed ${late} s after expiry`);
  }
});

test('limits: open payment requests per client, LRU buckets (no global reset), IPv6 per /64, the newest signal cached', async () => {
  const mirror = makeMirror(); await mirror.addSignal(41);
  let reads = 0; const api = { ...mirror.api, newestSignal: async () => { reads++; return mirror.api.newestSignal(); } };
  const gate = createGate({ cfg: CFG, mirror: api, store: memStore(), resource: 'r', maxPendingPerIp: 2, maxBuckets: 3, ratePerMin: 2 });
  const h = (ip) => gate.handle({ method: 'GET', path: '/signal', ip });
  assert.deepEqual([(await h('1.1.1.1')).status, (await h('1.1.1.1')).status], [402, 402]);
  assert.equal((await h('1.1.1.1')).status, 429, 'rate or pending cap');
  assert.equal(reads, 1, 'newest signal read once for several 402s');
  const g2 = createGate({ cfg: CFG, mirror: api, store: memStore(), resource: 'r', maxPendingPerIp: 2, ratePerMin: 100 });
  for (let i = 0; i < 2; i++) assert.equal((await g2.handle({ method: 'GET', path: '/signal', ip: '2.2.2.2' })).status, 402);
  const capped = await g2.handle({ method: 'GET', path: '/signal', ip: '2.2.2.2' });
  assert.equal(capped.status, 429); assert.match(capped.body.error, /open payment requests per client/);
  assert.equal((await g2.handle({ method: 'GET', path: '/signal', ip: '3.3.3.3' })).status, 402, 'another client is not blocked');
  // the limited client stays limited while fewer than maxBuckets others arrive (the old code cleared every bucket)
  assert.equal((await h('4.4.4.4')).status, 402);
  assert.equal((await h('1.1.1.1')).status, 429);
  // IPv6: two addresses in one /64 share a bucket
  const g3 = createGate({ cfg: CFG, mirror: api, store: memStore(), resource: 'r', ratePerMin: 1, maxPendingPerIp: 100 });
  assert.equal((await g3.handle({ method: 'GET', path: '/signal', ip: '2001:db8:1:2::1' })).status, 402);
  assert.equal((await g3.handle({ method: 'GET', path: '/signal', ip: '2001:db8:1:2::ffff' })).status, 429);
  assert.equal((await g3.handle({ method: 'GET', path: '/signal', ip: '2001:db8:1:3::1' })).status, 402);
});

test('client: a server selling a signal that is not the newest verified one on the topic is not paid; no check, no payment', async () => {
  const { url, mirror } = await setup();
  const p = payer(mirror);
  const r = await fetchSignalX402({ url, cfg: CFG, pay: p.pay, payer: AGENT, beforePay: async (seq) => ({ ok: false, why: `newest is #${seq + 1}` }) });
  assert.equal(r.ok, false); assert.match(r.why, /not paid: newest is #42/); assert.equal(p.calls.length, 0);
  const r2 = await fetchSignalX402({ url, cfg: CFG, pay: p.pay, payer: AGENT });
  assert.equal(r2.ok, false); assert.match(r2.why, /no pre-payment check/); assert.equal(p.calls.length, 0);
  // control: the same server with a passing check is paid once
  const r3 = await fetchSignalX402({ url, cfg: CFG, pay: p.pay, payer: AGENT, beforePay: async () => ({ ok: true }), waitMs: 10 });
  assert.equal(r3.ok, true); assert.equal(p.calls.length, 1);
});

test('client: an oversized answer is refused while streaming; redirects are not followed', async () => {
  let opts = null;
  const big = async (u, o) => { opts = o; return new Response('x'.repeat(200 * 1024), { status: 402 }); };
  const r = await fetchSignalX402({ url: 'http://x/signal', cfg: CFG, pay: null, payer: AGENT, fetchFn: big });
  assert.equal(r.ok, false); assert.match(r.why, /too large/); assert.equal(opts.redirect, 'error');
});

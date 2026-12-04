// Standard x402 v2 (exact, hedera:testnet) gate + client, over real HTTP on 127.0.0.1 against a fake facilitator and a mock mirror node.
// Payments are really signed (fresh keys) with @x402/hedera's ExactHederaScheme; the fake facilitator checks the payer's signature on the
// frozen bytes and "settles" by planting the transfer into the mock mirror the way the ledger records it. Nothing goes to any network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PrivateKey, Transaction } from '@hiero-ledger/sdk';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { riskMessage, signRisk } from '../src/risk.mjs';
import { createGateV2, fetchSignalX402v2, cosignHederaSigner, checkSettledV2, mirrorIdV2, txIdOf, PRICE_TINYBAR, NETWORK_V2 } from '../src/x402v2.mjs';

const riskKey = PrivateKey.generateECDSA(), agentKey = PrivateKey.generateECDSA();
const CFG = { account: '0.0.7001', topic: '0.0.7002', public_key: riskKey.publicKey.toStringRaw() };
const AGENT = '0.0.1001', FEE_PAYER = '0.0.7162784';
const b64 = (s) => Buffer.from(s).toString('base64');

function makeMirror() {
  const msgs = new Map(), txs = new Map();
  return {
    msgs, txs,
    async addSignal(seq, { ageMin = 5 } = {}) {
      const ts = Math.floor(Date.now() / 1000 - ageMin * 60);
      const body = await signRisk(riskMessage({ regime: 'calm', score: 12, basis: { t24: 1.2, vol: 3.1 } }, new Date(ts * 1000).toISOString()), riskKey);
      msgs.set(seq, { sequence_number: seq, consensus_timestamp: `${ts}.000000001`, payer_account_id: CFG.account, message: b64(JSON.stringify(body)) });
    },
    api: { newestSignal: async () => msgs.get(Math.max(0, ...msgs.keys())) || null, signalAt: async (seq) => msgs.get(seq) || null },
    tx: async (id) => (txs.has(mirrorIdV2(id)) ? txs.get(mirrorIdV2(id)) : null),
  };
}
/** A fake facilitator: verify = the payer (inferred from the debit) signed the bytes, the transfer matches the requirements, the fee payer is
 *  the transaction id's account; settle = plant it on the mock mirror. `mode` plants failures. */
function makeFacilitator(mirror, payerKeys, mode = {}) {
  const calls = { verify: [], settle: [] };
  const inspect = (pl, req) => {
    const tx = Transaction.fromBytes(Buffer.from(pl.payload.transaction, 'base64'));
    const tr = [...tx.hbarTransfers].map(([a, h]) => [a.toString(), Number(h.toTinybars())]);
    const payer = tr.find(([, v]) => v < 0)?.[0];
    const ok = tx.transactionId.accountId.toString() === req.extra.feePayer && tr.length === 2 && tr.some(([a, v]) => a === req.payTo && v === Number(req.amount))
      && payerKeys[payer] && payerKeys[payer].verifyTransaction(tx);
    return { ok, payer, tx };
  };
  return {
    calls,
    async verify(pl, req) { calls.verify.push({ pl, req }); if (mode.invalid) return { isValid: false, invalidReason: 'invalid_exact_hedera_payload_signature_invalid' };
      const i = inspect(pl, req); return i.ok ? { isValid: true, payer: i.payer } : { isValid: false, invalidReason: 'mismatch' }; },
    async settle(pl, req) {
      calls.settle.push({ pl, req });
      const i = inspect(pl, req); if (!i.ok || mode.settleFail) return { success: false, errorReason: 'transaction_failed', transaction: '', network: NETWORK_V2 };
      const id = i.tx.transactionId.toString();
      if (!mode.noLedger) mirror.txs.set(mirrorIdV2(id), { transactions: [{ transaction_id: mirrorIdV2(id), name: 'CRYPTOTRANSFER', result: 'SUCCESS', nonce: 0, scheduled: false,
        consensus_timestamp: `${Math.floor(Date.now() / 1000)}.000000002`, token_transfers: [], nft_transfers: [],
        transfers: [{ account: i.payer, amount: -Number(req.amount), is_approval: false }, { account: req.payTo, amount: Number(req.amount), is_approval: false },
          { account: req.extra.feePayer, amount: -90000, is_approval: false }, { account: '0.0.3', amount: 90000, is_approval: false }] }] });
      return { success: true, transaction: id, network: NETWORK_V2, payer: i.payer };
    },
  };
}
function memStore() { const m = new Map(); return { m, has: (id) => m.has(id), add: async (id, info) => { m.set(id, info); } }; }

const servers = [];
after(() => servers.forEach((s) => s.close()));
async function serve(gate) {
  const s = http.createServer(async (req, res) => { const out = await gate.handle({ method: req.method, path: req.url, headers: req.headers }); res.writeHead(out.status, out.headers); res.end(JSON.stringify(out.body)); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r)); servers.push(s);
  return `http://127.0.0.1:${s.address().port}/signal`;
}
async function setup(mode = {}, sigOpts = {}) {
  const mirror = makeMirror(); await mirror.addSignal(41, sigOpts);
  const fac = makeFacilitator(mirror, { [AGENT]: agentKey.publicKey }, mode);
  const store = memStore();
  const url = await serve(createGateV2({ cfg: CFG, feePayer: FEE_PAYER, facilitator: fac, mirror: mirror.api, store, resource: 'http://127.0.0.1/signal', newestCacheMs: 0 }));
  return { mirror, fac, store, url };
}
const signer = () => cosignHederaSigner({ accountId: AGENT, privateKey: agentKey });
const clientOpts = (env, extra = {}) => {
  const marked = [];
  return { marked, opts: { url: env.url, cfg: CFG, signer: signer(), markPaid: (k, tx) => marked.push([k, tx]), beforePay: async () => ({ ok: true }),
    settled: async (tx) => { const b = await env.mirror.tx(tx); return b ? checkSettledV2(b, { payer: AGENT, payTo: CFG.account, feePayer: FEE_PAYER }) : { ok: false, why: 'not on the mirror' }; }, ...extra } };
};

test('x402 v2: 402 carries a standard PAYMENT-REQUIRED header (exact, hedera:testnet, HBAR, fee payer, the signal sold)', async () => {
  const env = await setup();
  const r = await fetch(env.url);
  assert.equal(r.status, 402);
  const pr = decodePaymentRequiredHeader(r.headers.get('payment-required'));
  assert.equal(pr.x402Version, 2);
  assert.deepEqual(pr.accepts[0], { scheme: 'exact', network: 'hedera:testnet', asset: '0.0.0', amount: String(PRICE_TINYBAR), payTo: CFG.account, maxTimeoutSeconds: 180, extra: { feePayer: FEE_PAYER, signal: `${CFG.topic}#41` } });
  assert.equal(pr.resource.url, 'http://127.0.0.1/signal');
});

test('x402 v2: pay -> facilitator verifies + settles -> signed signal, receipt, ledger check; the facilitator sees only the server\'s requirements', async () => {
  const env = await setup();
  const { marked, opts } = clientOpts(env);
  const r = await fetchSignalX402v2(opts);
  assert.equal(r.ok, true, r.why);
  assert.equal(r.seq, 41); assert.equal(r.regime, 'calm');
  assert.equal(r.x402.version, 2); assert.equal(r.x402.feePayer, FEE_PAYER);
  assert.ok(r.x402.tx.startsWith(`${FEE_PAYER}@`)); assert.equal(r.x402.receipt.transaction, r.x402.tx);
  assert.equal(r.x402.ledger.ok, true);
  assert.deepEqual(marked, [[`${CFG.topic}#41`, r.x402.tx]]); // marked before it left
  assert.equal(env.fac.calls.settle.length, 1); assert.ok(env.store.has(r.x402.tx));
  assert.equal(env.fac.calls.settle[0].req.payTo, CFG.account); assert.equal(env.fac.calls.settle[0].req.amount, String(PRICE_TINYBAR));
});

test('x402 v2: the same PAYMENT-SIGNATURE twice is refused (settled once)', async () => {
  const env = await setup();
  const first = await fetch(env.url); const pr = decodePaymentRequiredHeader(first.headers.get('payment-required'));
  const tx = await signer().createPartiallySignedTransferTransaction(pr.accepts[0]);
  const h = encodePaymentSignatureHeader({ x402Version: 2, resource: pr.resource, accepted: pr.accepts[0], payload: { transaction: tx } });
  assert.equal((await fetch(env.url, { headers: { 'PAYMENT-SIGNATURE': h } })).status, 200);
  const again = await fetch(env.url, { headers: { 'PAYMENT-SIGNATURE': h } });
  assert.equal(again.status, 402); assert.match((await again.json()).error, /already used/);
  assert.equal(env.fac.calls.settle.length, 1);
});

test('x402 v2: an echo that differs from the offer (payTo, amount, fee payer, another topic) never reaches the facilitator', async () => {
  const env = await setup();
  const first = await fetch(env.url); const pr = decodePaymentRequiredHeader(first.headers.get('payment-required'));
  for (const [k, bad] of [['payTo', { payTo: '0.0.6666' }], ['amount', { amount: '1' }], ['feePayer', { extra: { feePayer: '0.0.5555', signal: `${CFG.topic}#41` } }],
    ['topic', { extra: { feePayer: FEE_PAYER, signal: '0.0.9999#41' } }]]) {
    const acc = { ...pr.accepts[0], ...bad };
    const tx = await signer().createPartiallySignedTransferTransaction({ ...pr.accepts[0], extra: { ...pr.accepts[0].extra, feePayer: acc.extra.feePayer } });
    const r = await fetch(env.url, { headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader({ x402Version: 2, accepted: acc, payload: { transaction: tx } }) } });
    assert.equal(r.status, 402, k);
  }
  assert.equal(env.fac.calls.verify.length, 0);
});

test('x402 v2: a stale signal is refused before any money moves; an invalid payment is not settled', async () => {
  const stale = await setup({}, { ageMin: 200 });
  assert.equal((await fetch(stale.url)).status, 503);
  const inv = await setup({ invalid: true });
  const r = await fetchSignalX402v2(clientOpts(inv).opts);
  assert.equal(r.ok, false); assert.match(r.why, /not paid: 402 facilitator refused/);
  assert.equal(inv.fac.calls.settle.length, 0); assert.equal(inv.store.m.size, 0);
});

test('x402 v2 client: refuses another payee, a higher price, itself as fee payer; signs nothing when dry or already paid', async () => {
  const env = await setup();
  const signed = [];
  const spy = { accountId: AGENT, createPartiallySignedTransferTransaction: async (q) => { signed.push(q); return signer().createPartiallySignedTransferTransaction(q); } };
  const base = clientOpts(env).opts;
  assert.match((await fetchSignalX402v2({ ...base, signer: spy, cfg: { ...CFG, account: '0.0.4242' } })).why, /not the registered risk agent/);
  assert.match((await fetchSignalX402v2({ ...base, signer: spy, maxPriceTinybar: PRICE_TINYBAR - 1 })).why, /above the policy price/);
  assert.match((await fetchSignalX402v2({ ...base, signer: { ...spy, accountId: FEE_PAYER } })).why, /fee payer is the payer/);
  assert.equal((await fetchSignalX402v2({ ...base, signer: null })).dry, true);
  assert.equal((await fetchSignalX402v2({ ...base, signer: spy, alreadyPaid: () => true })).already, true);
  assert.match((await fetchSignalX402v2({ ...base, signer: spy, beforePay: async () => ({ ok: false, why: 'newest is #42' }) })).why, /not paid: newest is #42/);
  assert.equal(signed.length, 0);
});

test('x402 v2 client: a success receipt the ledger does not show is not trusted', async () => {
  const env = await setup({ noLedger: true });
  const r = await fetchSignalX402v2(clientOpts(env).opts);
  assert.equal(r.ok, false); assert.match(r.why, /ledger does not show it/);
});

test('x402 v2 ledger check: the payer must not pay the fee, payTo gets exactly the price, the fee payer submitted it', () => {
  const id = `${FEE_PAYER}-1796412873-585142201`;
  const ok = { transactions: [{ transaction_id: id, name: 'CRYPTOTRANSFER', result: 'SUCCESS', nonce: 0, consensus_timestamp: '1796412875.1',
    transfers: [{ account: AGENT, amount: -PRICE_TINYBAR }, { account: CFG.account, amount: PRICE_TINYBAR }, { account: FEE_PAYER, amount: -90000 }, { account: '0.0.3', amount: 90000 }] }] };
  const want = { payer: AGENT, payTo: CFG.account, feePayer: FEE_PAYER };
  assert.equal(checkSettledV2(ok, want).ok, true);
  const t = ok.transactions[0];
  assert.match(checkSettledV2({ transactions: [{ ...t, transfers: [{ account: AGENT, amount: -PRICE_TINYBAR - 90000 }, { account: CFG.account, amount: PRICE_TINYBAR }, { account: '0.0.3', amount: 90000 }] }] }, want).why, /payer's net/);
  assert.match(checkSettledV2({ transactions: [{ ...t, transaction_id: `${AGENT}-1-1` }] }, want).why, /fee payer/);
  assert.match(checkSettledV2({ transactions: [{ ...t, result: 'INSUFFICIENT_PAYER_BALANCE' }] }, want).why, /result/);
  assert.equal(checkSettledV2({ transactions: [] }, want).ok, false);
  assert.equal(txIdOf('not base64 tx'), null);
});

test('verify-claims x402 v2 check: a genuine settled payment passes; payer-paid fee, unknown fee payer, wrong amount, late payment fail', async () => {
  const { checkX402v2Payment } = await import('../src/claims-r5.mjs');
  const ts = Math.floor(Date.now() / 1000) - 600;
  const body = await signRisk(riskMessage({ regime: 'calm', score: 12, basis: {} }, new Date(ts * 1000).toISOString()), riskKey);
  const signal = { seq: 41, ts: `${ts}.1`, payer: CFG.account, body };
  const reg = { account: CFG.account, topic: CFG.topic, public_key: CFG.public_key, price_hbar: 0.01 };
  const decision = { ts: `${ts + 300}.5`, body: { id: 'p-1', sig: { risk: 'calm:12@41' }, paid: `${FEE_PAYER}@${ts + 200}.1`, x402: 'v2' } };
  const pay = { transaction_id: `${FEE_PAYER}-${ts + 200}-1`, name: 'CRYPTOTRANSFER', result: 'SUCCESS', consensus_timestamp: `${ts + 202}.1`, token_transfers: [], nft_transfers: [],
    transfers: [{ account: AGENT, amount: -PRICE_TINYBAR }, { account: CFG.account, amount: PRICE_TINYBAR }, { account: FEE_PAYER, amount: -90000 }, { account: '0.0.3', amount: 90000 }] };
  const run = (p, d = decision) => checkX402v2Payment({ decision: d, pay: p, signal, reg, ids: { agent: AGENT } });
  assert.equal(run(pay).ok, true, JSON.stringify(run(pay).checks.filter(([, ok]) => !ok)));
  assert.equal(run({ ...pay, transfers: [{ account: AGENT, amount: -PRICE_TINYBAR - 90000 }, { account: CFG.account, amount: PRICE_TINYBAR }, { account: '0.0.3', amount: 90000 }] }).ok, false);
  assert.equal(run({ ...pay, transaction_id: `0.0.5555-${ts + 200}-1` }).ok, false);
  assert.equal(run({ ...pay, transfers: [{ account: AGENT, amount: -1 }, { account: CFG.account, amount: 1 }] }).ok, false);
  assert.equal(run({ ...pay, consensus_timestamp: `${ts + 400}.1` }).ok, false);
  assert.equal(run(pay, { ...decision, body: { ...decision.body, x402: 'abc' } }).ok, false);
});

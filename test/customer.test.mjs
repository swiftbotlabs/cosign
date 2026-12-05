// Customer account (customer-setup, deposit --from customer) and the round-5 claim checks (x402 payment, customer deposit), with planted
// bad ledger data. Keys are throwaway; nothing is sent (the send guard refuses without COSIGN_LIVE=1).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrivateKey, Client, AccountId, TransferTransaction } from '@hiero-ledger/sdk';
import { readCustomerSecret, buildCustomerDeposit, createCustomer } from '../src/customer.mjs';
import { checkCustomerDeposit, checkX402Payment } from '../src/claims-r5.mjs';
import { checkRiskPayment, memoNamesSignal } from '../src/claims-v2.mjs';
import { riskMessage, signRisk, riskPaymentMemo } from '../src/risk.mjs';
import { x402Memo } from '../src/x402.mjs';
import { submit } from '../src/hedera.mjs';

const TMP = fileURLToPath(new URL('./.tmp-customer/', import.meta.url));
fs.rmSync(TMP, { recursive: true, force: true }); fs.mkdirSync(TMP, { recursive: true, mode: 0o700 });
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const CUSTOMER = '0.0.8008', TREASURY = '0.0.5005', AGENT = '0.0.1001';
const customerKey = PrivateKey.generateECDSA(), agentKey = PrivateKey.generateECDSA();
const client = Client.forTestnet().setOperator(AccountId.fromString(CUSTOMER), customerKey);
after(() => client.close());
const signers = (tx) => [...tx._signedTransactions.list[0].sigMap.sigPair].map((p) => Buffer.from(p.pubKeyPrefix).toString('hex'));
const b64 = (s) => Buffer.from(s).toString('base64');

test('customer deposit: the customer pays the fee, signs alone, and only HBAR customer -> treasury moves', async () => {
  const tx = await buildCustomerDeposit({ client, customerKey, customer: CUSTOMER, treasury: TREASURY, hbar: 10 });
  assert.ok(tx instanceof TransferTransaction);
  assert.equal(tx.transactionId.accountId.toString(), CUSTOMER, 'the customer is the payer of the transaction');
  const t = Object.fromEntries([...tx.hbarTransfers].map(([a, h]) => [a.toString(), h.toTinybars().toString()]));
  assert.deepEqual(t, { [CUSTOMER]: '-1000000000', [TREASURY]: '1000000000' });
  assert.deepEqual(signers(tx), [customerKey.publicKey.toStringRaw()], 'only the customer key signed');
  assert.ok(!signers(tx).includes(agentKey.publicKey.toStringRaw()));
  assert.match(tx.transactionMemo, /customer payment/);
  for (const hbar of [0, -1, 10.01, NaN]) await assert.rejects(buildCustomerDeposit({ client, customerKey, customer: CUSTOMER, treasury: TREASURY, hbar }), /deposit must be/);
  await assert.rejects(buildCustomerDeposit({ client, customerKey, customer: TREASURY, treasury: TREASURY, hbar: 1 }), /bad customer/);
  await assert.rejects(submit(tx, client, 'planted deposit'), /send guard/);
});

test('customer key file: mode 600 only, no symlink, complete; never printed', () => {
  const good = path.join(TMP, 'good.env');
  fs.writeFileSync(good, `CUSTOMER_KEY=${customerKey.toStringRaw()}\nCUSTOMER_ACCOUNT=${CUSTOMER}\n`, { mode: 0o600 });
  const r = readCustomerSecret(good);
  assert.equal(r.account, CUSTOMER); assert.equal(r.key.publicKey.toStringRaw(), customerKey.publicKey.toStringRaw());
  const open = path.join(TMP, 'open.env'); fs.writeFileSync(open, fs.readFileSync(good), { mode: 0o644 }); fs.chmodSync(open, 0o644);
  assert.throws(() => readCustomerSecret(open), /mode 600/);
  const link = path.join(TMP, 'link.env'); fs.symlinkSync(good, link);
  assert.throws(() => readCustomerSecret(link), /symlink/);
  const noAcct = path.join(TMP, 'noacct.env'); fs.writeFileSync(noAcct, `CUSTOMER_KEY=${customerKey.toStringRaw()}\n`, { mode: 0o600 });
  assert.throws(() => readCustomerSecret(noAcct), /CUSTOMER_ACCOUNT/);
  assert.equal(readCustomerSecret(noAcct, { needAccount: false }).account, null);
  try { readCustomerSecret(open); } catch (e) { assert.ok(!String(e.message).includes(customerKey.toStringRaw().slice(0, 16)), 'errors never carry the key'); }
});

test('customer-setup: dry sends nothing; live writes the key (600) first, then the account; reruns never make a second account', async () => {
  const file = path.join(TMP, 'setup.env');
  let sends = 0;
  const send = async (tx, c, label) => { sends++; assert.equal(label, 'customer account create'); assert.equal(tx.initialBalance.toTinybars().toString(), '2000000000'); return { receipt: { accountId: AccountId.fromString(CUSTOMER) }, txId: '0.0.1001@1.1' }; };
  const dry = await createCustomer({ opClient: client, fund: 20, findByKey: async () => null, send, file, live: false });
  assert.equal(dry.account, null); assert.match(dry.dry, /would create/); assert.equal(sends, 0); assert.ok(!fs.existsSync(file));
  await assert.rejects(createCustomer({ opClient: client, fund: 51, findByKey: async () => null, send, file, live: true }), /fund must be/);
  const r = await createCustomer({ opClient: client, fund: 20, findByKey: async () => null, send, file, live: true });
  assert.equal(r.account, CUSTOMER); assert.equal(sends, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(readCustomerSecret(file).account, CUSTOMER);
  const again = await createCustomer({ opClient: client, fund: 20, findByKey: async () => { throw new Error('not needed'); }, send, file, live: true });
  assert.equal(again.account, CUSTOMER); assert.equal(sends, 1, 'no second account');
  // crash between the account and the append: the rerun finds the account by its key and appends it, without sending
  const cut = path.join(TMP, 'cut.env');
  fs.writeFileSync(cut, `CUSTOMER_KEY=${customerKey.toStringRaw()}\n`, { mode: 0o600 });
  const res = await createCustomer({ opClient: client, fund: 20, findByKey: async (pub) => (pub === customerKey.publicKey.toStringRaw() ? '0.0.8009' : null), send, file: cut, live: true });
  assert.equal(res.account, '0.0.8009'); assert.match(res.resumed, /mirror/); assert.equal(sends, 1);
});

// ---- claim checks with planted lies
const OWNER_KEY = '02' + 'b'.repeat(64), AGENT_KEY = '03' + 'a'.repeat(64), CUST_KEY = '02' + 'c'.repeat(64);
const goodDeposit = () => ({
  msg: { seq: 60, ts: '1796400100.000000001', body: { type: 'deposit', payer: 'customer', from: CUSTOMER, to: TREASURY, hbar: 10, tx: `${CUSTOMER}@1796400000.000000001` } },
  tx: { name: 'CRYPTOTRANSFER', result: 'SUCCESS', transaction_id: `${CUSTOMER}-1796400000-000000001`, consensus_timestamp: '1796400005.000000001',
    transfers: [{ account: CUSTOMER, amount: -1000120000 }, { account: TREASURY, amount: 1000000000 }, { account: '0.0.3', amount: 120000 }] },
  account: { account: CUSTOMER, key: { _type: 'ECDSA_SECP256K1', key: CUST_KEY } },
  ids: { agent: AGENT, treasury: TREASURY }, agentKey: AGENT_KEY, ownerKey: OWNER_KEY,
});
test('customer deposit claim: passes on the real shape; each planted lie fails', () => {
  assert.equal(checkCustomerDeposit(goodDeposit()).ok, true);
  const lies = {
    'paid by the agent': (d) => { d.msg.body.from = AGENT; d.account.account = AGENT; d.tx.transaction_id = `${AGENT}-1796400000-000000001`; d.tx.transfers[0].account = AGENT; },
    'customer key = agent key': (d) => { d.account.key.key = AGENT_KEY; },
    'customer key = owner key': (d) => { d.account.key.key = OWNER_KEY; },
    'threshold-key customer': (d) => { d.account.key._type = 'ProtobufEncoded'; },
    'fee paid by someone else': (d) => { d.tx.transaction_id = `${AGENT}-1796400000-000000001`; },
    'amount differs': (d) => { d.tx.transfers[1].amount = 900000000; },
    'failed transfer': (d) => { d.tx.result = 'INSUFFICIENT_ACCOUNT_BALANCE'; },
    'posted before consensus': (d) => { d.msg.ts = '1796400001.000000001'; },
    'not marked customer': (d) => { d.msg.body.payer = 'operator'; },
    'no transaction': (d) => { d.tx = null; },
  };
  for (const [name, plant] of Object.entries(lies)) { const d = goodDeposit(); plant(d); assert.equal(checkCustomerDeposit(d).ok, false, name); }
});

test('x402 payment claim: memo binds the nonce the decision names; the plain per-signal memo still passes the old check', async () => {
  const rk = PrivateKey.generateECDSA();
  const reg = { account: '0.0.7001', topic: '0.0.7002', public_key: rk.publicKey.toStringRaw(), price_hbar: 0.01 };
  const body = await signRisk(riskMessage({ regime: 'calm', score: 10, basis: { t24: 1 } }), rk);
  const signal = { seq: 5, ts: '1796400000.000000001', payer: reg.account, body };
  const nonce = 'e'.repeat(32);
  const mk = (memo, x402 = nonce) => ({
    decision: { seq: 70, ts: '1796400200.000000001', body: { type: 'hold', sig: { risk: 'calm:10@5' }, paid: `${AGENT}@1796400100.000000001`, ...(x402 ? { x402 } : {}) } },
    pay: { name: 'CRYPTOTRANSFER', result: 'SUCCESS', transaction_id: `${AGENT}-1796400100-000000001`, memo_base64: b64(memo),
      transfers: [{ account: AGENT, amount: -1120000 }, { account: reg.account, amount: 1000000 }] },
    signal, reg, ids: { agent: AGENT },
  });
  assert.equal(checkX402Payment(mk(x402Memo(reg.topic, 5, nonce))).ok, true);
  assert.equal(checkX402Payment(mk(x402Memo(reg.topic, 5, 'f'.repeat(32)))).ok, false, 'another nonce');
  assert.equal(checkX402Payment(mk(x402Memo(reg.topic, 4, nonce))).ok, false, 'another signal');
  assert.equal(checkX402Payment(mk(riskPaymentMemo(reg.topic, 5))).ok, false, 'plain memo is not an x402 payment');
  assert.equal(checkX402Payment(mk(x402Memo(reg.topic, 5, nonce), null)).ok, false, 'decision names no nonce');
  // old per-signal payments keep passing; an x402 memo also names its signal; a decision claiming x402 needs that exact nonce
  assert.equal(checkRiskPayment(mk(riskPaymentMemo(reg.topic, 5), null)).ok, true);
  assert.equal(checkRiskPayment(mk(x402Memo(reg.topic, 5, nonce), null)).ok, true);
  assert.equal(checkRiskPayment(mk(x402Memo(reg.topic, 5, 'f'.repeat(32)))).ok, false);
  assert.equal(memoNamesSignal(riskPaymentMemo(reg.topic, 5), reg.topic, 5, nonce), false);
  assert.equal(memoNamesSignal(`${riskPaymentMemo(reg.topic, 5)} x402 ZZ`, reg.topic, 5, null), false);
});

test('customer-setup resume reads the ledger for the saved creation: unknown -> refused, success -> that account, failed -> created again', async () => {
  let sends = 0;
  const send = async () => { sends++; return { receipt: { accountId: AccountId.fromString('0.0.8100') }, txId: 'x' }; };
  const withTx = (name) => { const f = path.join(TMP, name); fs.writeFileSync(f, `CUSTOMER_KEY=${customerKey.toStringRaw()}\nCUSTOMER_CREATE_TX=0.0.1001@1796400000.000000001\n`, { mode: 0o600 }); return f; };
  const never = async () => { throw new Error('findByKey must not decide when a creation id is saved'); };
  await assert.rejects(createCustomer({ opClient: client, fund: 20, findByKey: never, ledger: async () => ({ state: 'unknown' }), send, file: withTx('u.env'), live: true }), /cannot tell yet/);
  assert.equal(sends, 0);
  const ok = await createCustomer({ opClient: client, fund: 20, findByKey: never, ledger: async () => ({ state: 'done', result: 'SUCCESS', tx: { entity_id: '0.0.8101' } }), send, file: withTx('s.env'), live: true });
  assert.equal(ok.account, '0.0.8101'); assert.equal(sends, 0); assert.equal(readCustomerSecret(path.join(TMP, 's.env')).account, '0.0.8101');
  const f = withTx('f.env');
  const again = await createCustomer({ opClient: client, fund: 20, findByKey: never, ledger: async () => ({ state: 'done', result: 'INSUFFICIENT_PAYER_BALANCE' }), send, file: f, live: true });
  assert.equal(again.account, '0.0.8100'); assert.equal(sends, 1);
  // the new creation id was saved before sending (it is the last one in the file)
  assert.ok(readCustomerSecret(f).createTx && readCustomerSecret(f).createTx !== '0.0.1001@1796400000.000000001');
});

test('the creation id is written to the key file before the creation is sent (a crash during the send is recoverable)', async () => {
  const file = path.join(TMP, 'order.env');
  let seen = null;
  const send = async (tx) => { seen = readCustomerSecret(file, { needAccount: false }).createTx; assert.equal(seen, tx.transactionId.toString()); throw new Error('timeout'); };
  await assert.rejects(createCustomer({ opClient: client, fund: 5, findByKey: async () => null, ledger: async () => ({ state: 'unknown' }), send, file, live: true }), /timeout/);
  assert.match(seen, /^0\.0\.8008@/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('refund: treasury -> customer HBAR, signed by both keys, agent pays the fee, no approval; caps and bad ids refused', async () => {
  const { buildTreasuryPayment } = await import('../src/customer.mjs');
  const { PrivateKey: PK, Client: C, AccountId: A, TransferTransaction: TT } = await import('@hiero-ledger/sdk');
  const agentKey = PK.generateECDSA(), ownerKey = PK.generateECDSA();
  const c = C.forTestnet().setOperator(A.fromString('0.0.1001'), agentKey);
  try {
    const tx = await buildTreasuryPayment({ client: c, agentKey, ownerKey, treasury: '0.0.5005', to: '0.0.7007', hbar: 14 });
    assert.ok(tx instanceof TT);
    const m = new Map([...tx.hbarTransfers].map(([k, v]) => [k.toString(), v.toTinybars().toString()]));
    assert.equal(m.get('0.0.5005'), '-1400000000'); assert.equal(m.get('0.0.7007'), '1400000000'); assert.equal(m.size, 2);
    assert.ok(tx.hbarTransfersList.every((t) => t.isApproved === false), 'no approved (allowance) leg');
    assert.equal(tx.transactionId.accountId.toString(), '0.0.1001', 'the agent pays the fee');
    const sig = [...tx._signedTransactions.list[0].sigMap.sigPair].map((p) => Buffer.from(p.pubKeyPrefix).toString('hex'));
    assert.ok(sig.includes(agentKey.publicKey.toStringRaw()) && sig.includes(ownerKey.publicKey.toStringRaw()), 'both keys signed');
    await assert.rejects(buildTreasuryPayment({ client: c, agentKey, ownerKey, treasury: '0.0.5005', to: '0.0.7007', hbar: 20.01 }), /0-20/);
    await assert.rejects(buildTreasuryPayment({ client: c, agentKey, ownerKey, treasury: '0.0.5005', to: '0.0.5005', hbar: 1 }), /bad/);
    await assert.rejects(buildTreasuryPayment({ client: c, agentKey, ownerKey: null, treasury: '0.0.5005', to: '0.0.7007', hbar: 1 }), /owner key/);
  } finally { c.close(); }
});

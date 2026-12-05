// A separate customer account that pays into the treasury (deposit --from customer), so a deposit on the trail is money from someone
// other than the agent. `customer-setup` makes it once: a new ECDSA key (written to ~/agent/secrets/hedera_customer.env, mode 600, never
// printed), an account funded by the operator account, its id in data/state.json. The customer's own key signs its deposits and its own
// account pays the fee; the agent only posts the deposit on the trail.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountCreateTransaction, AccountId, Client, Hbar, PrivateKey, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';

export const CUSTOMER_ENV_FILE = () => process.env.CUSTOMER_ENV_FILE || path.join(os.homedir(), 'agent/secrets/hedera_customer.env');
export const MAX_FUND_HBAR = 50, MAX_DEPOSIT_HBAR = 10;
const ACCT = /^0\.0\.\d{1,12}$/;

/** Read the customer key file: refuses a symlink, a file other users can read, or an incomplete file. Never prints the key. */
export function readCustomerSecret(file = CUSTOMER_ENV_FILE(), { needAccount = true } = {}) {
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error('customer key file is a symlink: refused');
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (e) { throw new Error(e.code === 'ELOOP' ? 'customer key file is a symlink: refused' : `customer key file: ${e.code || 'unreadable'}`); }
  let text;
  try {
    const st = fs.fstatSync(fd); // checks on the file actually opened
    if (!st.isFile()) throw new Error('customer key file is not a regular file');
    if ((st.mode & 0o077) !== 0) throw new Error('customer key file must be mode 600');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error('customer key file is not owned by this user');
    if (st.size > 4096) throw new Error('customer key file too large');
    text = fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
  const env = Object.fromEntries(text.split('\n').map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
  if (!/^[0-9a-f]{64}$/.test(env.CUSTOMER_KEY || '')) throw new Error('customer key file has no valid CUSTOMER_KEY');
  if (needAccount && !ACCT.test(env.CUSTOMER_ACCOUNT || '')) throw new Error('customer key file has no CUSTOMER_ACCOUNT');
  return { key: PrivateKey.fromStringECDSA(env.CUSTOMER_KEY), account: env.CUSTOMER_ACCOUNT || null, createTx: /^0\.0\.\d{1,12}@\d{1,12}\.\d{1,9}$/.test(env.CUSTOMER_CREATE_TX || '') ? env.CUSTOMER_CREATE_TX : null };
}

/** The customer's deposit: its own transaction id (it pays the fee), its own key signs, HBAR from the customer to the treasury only. */
export async function buildCustomerDeposit({ client, customerKey, customer, treasury, hbar, memo }) {
  if (!ACCT.test(String(customer)) || !ACCT.test(String(treasury)) || customer === treasury) throw new Error('bad customer or treasury id');
  if (!(Number.isFinite(hbar) && hbar > 0 && hbar <= MAX_DEPOSIT_HBAR)) throw new Error(`deposit must be 0-${MAX_DEPOSIT_HBAR} HBAR`);
  const amt = Hbar.fromTinybars(Math.round(hbar * 1e8));
  const tx = new TransferTransaction()
    .setTransactionId(TransactionId.generate(AccountId.fromString(customer)))
    .addHbarTransfer(AccountId.fromString(customer), amt.negated()).addHbarTransfer(AccountId.fromString(treasury), amt)
    .setTransactionMemo(String(memo || 'Cosign: customer payment into the treasury').slice(0, 100))
    .freezeWith(client);
  await tx.sign(customerKey);
  return tx;
}

export const MAX_REFUND_HBAR = 20;
/**
 * A payment OUT of the treasury (e.g. a refund to a customer): a plain HBAR transfer treasury -> recipient. The treasury is 2-of-2, so
 * both keys sign (the owner co-signs every outflow that is not the agent's capped tier); the agent's account pays the fee. No approval
 * flag: it does not touch the agent's allowances.
 */
export async function buildTreasuryPayment({ client, agentKey, ownerKey, treasury, to, hbar, memo }) {
  if (!ACCT.test(String(to)) || !ACCT.test(String(treasury)) || to === treasury) throw new Error('bad treasury or recipient id');
  if (!(Number.isFinite(hbar) && hbar > 0 && hbar <= MAX_REFUND_HBAR)) throw new Error(`payment must be 0-${MAX_REFUND_HBAR} HBAR`);
  if (!ownerKey) throw new Error('the owner key is needed: the treasury is 2-of-2');
  const amt = Hbar.fromTinybars(Math.round(hbar * 1e8));
  const tx = new TransferTransaction()
    .setTransactionId(TransactionId.generate(client.operatorAccountId))
    .addHbarTransfer(AccountId.fromString(treasury), amt.negated()).addHbarTransfer(AccountId.fromString(to), amt)
    .setTransactionMemo(String(memo || 'Cosign: payment from the treasury (owner co-signed)').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey); await tx.sign(ownerKey);
  return tx;
}

/** A client whose operator is the customer (so the agent's key never signs the customer's payment). */
export function customerClient(account, key) {
  const c = Client.forTestnet().setOperator(AccountId.fromString(account), key); c.setDefaultMaxTransactionFee(new Hbar(1));
  return c;
}

/**
 * customer-setup: idempotent and crash-safe. Order: key file first (wx: never overwritten), then the creation's transaction id
 * (CUSTOMER_CREATE_TX, written BEFORE it is sent), then the account, then CUSTOMER_ACCOUNT. A rerun reads the ledger first: the saved
 * creation succeeded -> its account is used; still unknown -> refused (try later); failed or never reached consensus -> created again.
 * @param opClient the operator's client (pays the creation and the initial balance); findByKey async (pubHex) -> account id | null
 * @param ledger async (sdkTxId) -> { state: 'done'|'absent'|'unknown', result, tx } (src/autonomy.mjs ledgerTx)
 * @param send submit(tx, client, label) from src/hedera.mjs (the send guard)
 */
export async function createCustomer({ opClient, fund, findByKey, ledger, send, file = CUSTOMER_ENV_FILE(), live }) {
  if (!(Number.isFinite(fund) && fund > 0 && fund <= MAX_FUND_HBAR)) throw new Error(`fund must be 0-${MAX_FUND_HBAR} HBAR`);
  let key, account = null;
  if (fs.existsSync(file) || (() => { try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; } })()) {
    let createTx;
    ({ key, account, createTx } = readCustomerSecret(file, { needAccount: false }));
    if (account) return { account, resumed: 'already created' };
    if (createTx) {
      const r = await ledger(createTx);
      if (r.state === 'unknown') throw new Error(`the ledger cannot tell yet whether ${createTx} created the account; try again in a few minutes`);
      if (r.state === 'done' && r.result === 'SUCCESS') {
        account = /^0\.0\.\d+$/.test(String(r.tx?.entity_id)) ? r.tx.entity_id : await findByKey(key.publicKey.toStringRaw());
        if (!account) throw new Error(`${createTx} succeeded but the account is not readable yet; try again`);
        fs.appendFileSync(file, `CUSTOMER_ACCOUNT=${account}\n`); return { account, resumed: 'creation found on the ledger' };
      }
      // failed or never reached consensus: safe to create (below)
    } else {
      account = await findByKey(key.publicKey.toStringRaw());
      if (account) { fs.appendFileSync(file, `CUSTOMER_ACCOUNT=${account}\n`); return { account, resumed: 'found on the mirror node by its key' }; }
    }
  }
  if (!live) return { account: null, dry: `would create a key, an account funded with ${fund} HBAR by the operator, and write ${file} (mode 600)` };
  if (!key) {
    key = PrivateKey.generateECDSA();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `CUSTOMER_KEY=${key.toStringRaw()}\n`, { mode: 0o600, flag: 'wx' });
  }
  const tx = new AccountCreateTransaction().setTransactionId(TransactionId.generate(opClient.operatorAccountId))
    .setKeyWithoutAlias(key.publicKey).setInitialBalance(new Hbar(fund)).setAccountMemo('Cosign demo customer');
  fs.appendFileSync(file, `CUSTOMER_CREATE_TX=${tx.transactionId.toString()}\n`); // saved before it is sent
  const a = await send(tx, opClient, 'customer account create');
  account = a.receipt.accountId.toString();
  fs.appendFileSync(file, `CUSTOMER_ACCOUNT=${account}\n`);
  return { account, created_tx: a.txId };
}

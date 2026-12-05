// Autonomy tier (policy v2, R11): small HBAR -> SAUCE moves the agent runs on its own key, bounded by an HBAR allowance the treasury
// granted it ON THE LEDGER. Order of a move (the treasury never pays for a swap that did not deliver):
//   1. the agent calls the SaucerSwap V2 router from its own account (value = amount, gas paid by the agent), recipient = the treasury,
//      so the SAUCE lands in the treasury;
//   2. only after that swap succeeded, the agent pays itself back exactly `amount` from the treasury with an APPROVED transfer
//      (CryptoTransfer with isApproval), which the network allows only up to the allowance left. Above it the transfer fails.
// The allowance itself is granted once with both keys (the treasury's 2-of-2): the owner signs it, and can revoke it the same way.
// Nothing here submits unless COSIGN_LIVE=1 (send guard in src/hedera.mjs). Builders return frozen, signed transactions for tests.
// Sells (policy v3, SAUCE -> HBAR), the same "agent fronts, treasury pays back after delivery" order:
//   1. the agent swaps SAUCE from its OWN float for WHBAR paid to itself (no unwrap step: the router's unwrapWHBAR costs ~765k gas);
//   2. the agent pays the treasury the swap's output in native HBAR (a plain transfer from the agent; memo names the move and the swap);
//   3. only after that payment succeeded, the agent pays itself back exactly `amount` SAUCE from the treasury with an APPROVED token
//      transfer, which the network allows only up to the SAUCE allowance the treasury granted it (2-of-2). The WHBAR stays with the agent.
import {
  AccountAllowanceApproveTransaction, AccountId, ContractExecuteTransaction, ContractId, Hbar, TokenAssociateTransaction, TokenId, TransferTransaction, TransactionId,
} from '@hiero-ledger/sdk';
import { Interface } from 'ethers';
import { IDS, longZero, MIRROR, getJson, ethCall, pathFor, DEC } from './market.mjs';
import { buyCalldata } from './hedera.mjs';

const tinybars = (hbar) => BigInt(Math.round(hbar * 1e8));

/** Grant (or with 0, revoke) the agent's HBAR allowance on the treasury. Signed by both keys: the treasury is 2-of-2. */
export async function buildAllowanceGrant({ client, agentKey, ownerKey, treasury, spender, hbar, maxHbar }) {
  if (!(hbar >= 0 && hbar <= maxHbar)) throw new Error(`allowance ${hbar} HBAR outside 0..${maxHbar} (policy cap)`);
  if (!ownerKey) throw new Error('the owner key is needed: the treasury is 2-of-2');
  const tx = new AccountAllowanceApproveTransaction()
    .approveHbarAllowance(AccountId.fromString(treasury), AccountId.fromString(spender), Hbar.fromTinybars(tinybars(hbar).toString()))
    .freezeWith(client);
  await tx.sign(agentKey); await tx.sign(ownerKey);
  return tx;
}

/** Step 1: the agent's own swap call, paying out to the treasury (or, for `float`, to the agent itself: recipient). */
export async function buildAutonomousBuy({ client, agentKey, treasury, proposal, liveQuoteRaw, gas, deadlineSec = Math.floor(Date.now() / 1000) + 600, recipientEvm }) {
  if (proposal.from !== 'HBAR' || proposal.to !== 'SAUCE') throw new Error('the autonomy tier is HBAR -> SAUCE only');
  const amountInRaw = tinybars(proposal.amount);
  const minOutRaw = (BigInt(liveQuoteRaw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
  const tx = new ContractExecuteTransaction()
    .setTransactionId(TransactionId.generate(client.operatorAccountId))
    .setContractId(ContractId.fromString(IDS.router)).setGas(gas)
    .setPayableAmount(Hbar.fromTinybars(amountInRaw.toString()))
    .setFunctionParameters(Buffer.from(buyCalldata({ to: 'SAUCE', amountInRaw, minOutRaw, recipient: recipientEvm || longZero(treasury), deadlineSec }).slice(2), 'hex'))
    .setTransactionMemo(String(proposal.memo || 'Cosign autonomous buy').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return { tx, amountInRaw, minOutRaw };
}

/** Step 2: the agent pays itself back from the treasury's allowance (approved transfer; the agent is the payer and the spender). */
export async function buildReimburse({ client, agentKey, treasury, agent, amountInRaw, memo }) {
  const amt = Hbar.fromTinybars(BigInt(amountInRaw).toString());
  const tx = new TransferTransaction()
    .setTransactionId(TransactionId.generate(AccountId.fromString(agent)))
    .addApprovedHbarTransfer(AccountId.fromString(treasury), amt.negated())
    .addHbarTransfer(AccountId.fromString(agent), amt)
    .setTransactionMemo(String(memo || 'Cosign reimburse').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return tx;
}

// ---------------- autonomous sells (policy v3) ----------------
const routerIface = new Interface([
  'function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const sauceRaw = (sauce) => BigInt(Math.round(sauce * 10 ** DEC.SAUCE));
/** SAUCE -> WHBAR paid to `recipient` (the agent), wrapped in multicall so the result decodes like every other swap (bytes[]). */
export function autoSellCalldata({ amountInRaw, minOutRaw, recipient, deadlineSec }) {
  const swap = routerIface.encodeFunctionData('exactInput', [{ path: pathFor('SAUCE', 'HBAR'), recipient, deadline: BigInt(deadlineSec), amountIn: amountInRaw, amountOutMinimum: minOutRaw }]);
  return routerIface.encodeFunctionData('multicall', [[swap]]);
}

/** Grant (or with 0, revoke) the agent's SAUCE allowance on the treasury. Signed by both keys: the treasury is 2-of-2. */
export async function buildSauceAllowanceGrant({ client, agentKey, ownerKey, treasury, spender, sauce, maxSauce }) {
  if (!(sauce >= 0 && sauce <= maxSauce)) throw new Error(`SAUCE allowance ${sauce} outside 0..${maxSauce} (policy cap)`);
  if (!ownerKey) throw new Error('the owner key is needed: the treasury is 2-of-2');
  const tx = new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(TokenId.fromString(IDS.sauce), AccountId.fromString(treasury), AccountId.fromString(spender), Number(sauceRaw(sauce)))
    .freezeWith(client);
  await tx.sign(agentKey); await tx.sign(ownerKey);
  return tx;
}

/** One-time agent setup for sells, the agent's own key only: associate SAUCE and WHBAR, and let the router spend the agent's SAUCE. */
export async function buildAgentSellSetup({ client, agentKey, agent, routerSauce, associate = ['SAUCE', 'WHBAR'] }) {
  if (!(routerSauce > 0 && routerSauce <= 1000)) throw new Error('router allowance on the agent\'s SAUCE: 1-1000');
  const ids = { SAUCE: IDS.sauce, WHBAR: IDS.whbar };
  const txs = [];
  if (associate.length) {
    const a = new TokenAssociateTransaction().setAccountId(AccountId.fromString(agent)).setTokenIds(associate.map((t) => TokenId.fromString(ids[t]))).freezeWith(client);
    await a.sign(agentKey); txs.push(['associate', a]);
  }
  const r = new AccountAllowanceApproveTransaction()
    .approveTokenAllowance(TokenId.fromString(IDS.sauce), AccountId.fromString(agent), AccountId.fromString(IDS.router), Number(sauceRaw(routerSauce)))
    .freezeWith(client);
  await r.sign(agentKey); txs.push(['router-allowance', r]);
  return txs;
}

/** Sell step 1: the agent swaps `amount` SAUCE of its own float; the WHBAR goes to the agent. */
export async function buildAutonomousSell({ client, agentKey, agentEvm, proposal, liveQuoteRaw, gas, deadlineSec = Math.floor(Date.now() / 1000) + 600 }) {
  if (proposal.from !== 'SAUCE' || proposal.to !== 'HBAR') throw new Error('an autonomous sell is SAUCE -> HBAR only');
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(agentEvm))) throw new Error('agent EVM address needed');
  const amountInRaw = sauceRaw(proposal.amount);
  const minOutRaw = (BigInt(liveQuoteRaw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
  const tx = new ContractExecuteTransaction()
    .setTransactionId(TransactionId.generate(client.operatorAccountId))
    .setContractId(ContractId.fromString(IDS.router)).setGas(gas)
    .setFunctionParameters(Buffer.from(autoSellCalldata({ amountInRaw, minOutRaw, recipient: agentEvm, deadlineSec }).slice(2), 'hex'))
    .setTransactionMemo(String(proposal.memo || 'Cosign autonomous sell').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return { tx, amountInRaw, minOutRaw };
}

/** Sell step 2: the agent pays the treasury the swap's output in native HBAR (agent key only, from the agent's own balance). */
export async function buildProceedsPayment({ client, agentKey, agent, treasury, tinybar, memo }) {
  const t = BigInt(tinybar);
  if (!(t > 0n)) throw new Error('proceeds must be positive');
  const amt = Hbar.fromTinybars(t.toString());
  const tx = new TransferTransaction()
    .setTransactionId(TransactionId.generate(AccountId.fromString(agent)))
    .addHbarTransfer(AccountId.fromString(agent), amt.negated())
    .addHbarTransfer(AccountId.fromString(treasury), amt)
    .setTransactionMemo(String(memo || 'Cosign proceeds').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return tx;
}

/** Sell step 3: the agent pays itself back `amountInRaw` SAUCE from the treasury's SAUCE allowance (approved token transfer). */
export async function buildSauceReimburse({ client, agentKey, treasury, agent, amountInRaw, memo }) {
  const raw = Number(BigInt(amountInRaw));
  if (!(raw > 0 && Number.isSafeInteger(raw))) throw new Error('bad SAUCE amount');
  const tok = TokenId.fromString(IDS.sauce);
  const tx = new TransferTransaction()
    .setTransactionId(TransactionId.generate(AccountId.fromString(agent)))
    .addApprovedTokenTransfer(tok, AccountId.fromString(treasury), -raw)
    .addTokenTransfer(tok, AccountId.fromString(agent), raw)
    .setTransactionMemo(String(memo || 'Cosign reimburse').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return tx;
}

/** The agent's SAUCE allowance on the treasury: { granted_sauce, remaining_sauce, since } or null. */
export async function readSauceAllowance({ treasury, agent }) {
  const r = await getJson(`${MIRROR}/api/v1/accounts/${treasury}/allowances/tokens?spender.id=${agent}&token.id=${IDS.sauce}`, undefined, 3);
  const a = (r.allowances || []).find((x) => x.owner === treasury && x.spender === agent && x.token_id === IDS.sauce);
  if (!a) return null;
  return { granted_sauce: Number(a.amount_granted) / 10 ** DEC.SAUCE, remaining_sauce: Number(a.amount) / 10 ** DEC.SAUCE, since: a.timestamp?.from ?? null };
}

/** The agent's own float for sells: SAUCE it holds and its router allowance on that SAUCE. */
export async function readAgentFloat({ agent }) {
  const [t, a] = await Promise.all([
    getJson(`${MIRROR}/api/v1/accounts/${agent}/tokens?token.id=${IDS.sauce}`, undefined, 3),
    getJson(`${MIRROR}/api/v1/accounts/${agent}/allowances/tokens?spender.id=${IDS.router}&token.id=${IDS.sauce}`, undefined, 3),
  ]);
  const bal = (t.tokens || []).find((x) => x.token_id === IDS.sauce);
  const al = (a.allowances || []).find((x) => x.token_id === IDS.sauce && x.spender === IDS.router);
  return { sauce: bal ? Number(bal.balance) / 10 ** DEC.SAUCE : 0, associated: !!bal, router_allowance_sauce: al ? Number(al.amount) / 10 ** DEC.SAUCE : 0 };
}

export const proceedsMemo = (id, swapTx) => `Cosign ${id}: proceeds ${swapTx}`.slice(0, 100);
/** Successful proceeds payments of sell <id>: agent -> treasury HBAR transfers whose memo names the move (pure filter). */
export function proceedsIn(txs, { id, treasury, agent, tinybar }) {
  const pre = `Cosign ${id}: proceeds`;
  return (txs || []).filter((t) => t.name === 'CRYPTOTRANSFER' && t.result === 'SUCCESS'
    && Buffer.from(String(t.memo_base64 || ''), 'base64').toString('utf8').startsWith(pre)
    && (t.transfers || []).some((x) => x.account === treasury && x.amount > 0 && (tinybar == null || BigInt(x.amount) === BigInt(tinybar)))
    && (t.transfers || []).some((x) => x.account === agent && x.amount < 0));
}
/** Successful SAUCE repayments of sell <id>: approved token debits of the treasury whose memo names the move (pure filter). */
export function sauceRepaymentsIn(txs, { id, treasury, raw }) {
  const pre = `Cosign ${id}: repay`;
  return (txs || []).filter((t) => t.name === 'CRYPTOTRANSFER' && t.result === 'SUCCESS'
    && Buffer.from(String(t.memo_base64 || ''), 'base64').toString('utf8').startsWith(pre)
    && (t.token_transfers || []).some((x) => x.token_id === IDS.sauce && x.account === treasury && Number(x.amount) < 0 && x.is_approval === true
      && (raw == null || BigInt(x.amount) === -BigInt(raw))));
}

/** A sell's two payments in their only allowed order: the repayment step runs only when the proceeds step returned 'ok'. */
export async function proceedsThenRepay(proceedsStep, repayStep) {
  const pr = await proceedsStep();
  if (pr !== 'ok') return { pr, rp: null };
  return { pr, rp: await repayStep() };
}

/** Mirror transaction id ("0.0.x-sec-nanos") -> SDK form ("0.0.x@sec.nanos"), the form the trail and verify-claims use. */
export const sdkTxId = (mirrorId) => { const m = /^(0\.0\.\d+)-(\d+)-(\d+)$/.exec(String(mirrorId)); return m ? `${m[1]}@${m[2]}.${m[3]}` : String(mirrorId); };

/**
 * Send one step of an autonomous move at most once (pure control flow; the ledger, the send and the save are injected so tests can plant
 * every case). Order: the saved id is read on the ledger first; then the ledger is searched for a matching transfer; only if neither shows
 * one, a new transaction is built, its id saved, and sent. A saved id the ledger reports absent is NOT rebuilt (a lagging mirror must not
 * cause a second payment): the step is marked failed and the operator decides. Returns 'ok' | 'failed:<why>'; throws while unknown.
 * @param A the move's record (mutated: <key>_tx, <key>_ok, <key>_failed); deps { settle(id), find(), build(), send(tx), persist() }
 */
export async function sendOnceCore(A, key, { settle, find, build, send, persist }) {
  if (A[`${key}_ok`]) return 'ok';
  let savedAbsent = false;
  if (A[`${key}_tx`]) {
    const r = await settle(A[`${key}_tx`]);
    if (r.state === 'unknown') throw new Error(`the ledger cannot tell yet whether ${key} ${A[`${key}_tx`]} ran; try again in a few minutes`);
    if (r.state === 'done' && r.result === 'SUCCESS') { A[`${key}_ok`] = true; persist(); return 'ok'; }
    if (r.state === 'absent' && !A[`${key}_failed`]) savedAbsent = true;
  }
  const found = await find(); // throws if the ledger cannot be read: nothing is sent then
  if (found.length) { A[`${key}_ok`] = true; A[`${key}_tx`] = sdkTxId(found[0].transaction_id); persist(); return 'ok'; }
  if (savedAbsent) { A[`${key}_failed`] = 'saved transaction not on the ledger: not re-sent, operator decides'; persist(); }
  if (A[`${key}_failed`]) return `failed:${A[`${key}_failed`]}`;
  const tx = await build();
  A[`${key}_tx`] = tx.transactionId.toString(); persist();
  try { await send(tx); A[`${key}_ok`] = true; persist(); return 'ok'; }
  catch (e) {
    const r = await settle(A[`${key}_tx`]);
    if (r.state === 'done' && r.result === 'SUCCESS') { A[`${key}_ok`] = true; persist(); return 'ok'; }
    if (r.state === 'unknown') throw new Error(`${key} ${A[`${key}_tx`]} sent, outcome not on the ledger yet (${String(e.message).slice(0, 80)})`);
    A[`${key}_failed`] = r.state === 'absent' ? 'never reached consensus' : r.result; persist();
    return `failed:${A[`${key}_failed`]}`;
  }
}
/** Scan the treasury's transfers since `sinceTs` with a pure filter. Throws if the mirror cannot be read (callers then send nothing). */
export async function scanTreasury({ treasury, sinceTs, filter }) {
  const out = []; let url = `${MIRROR}/api/v1/transactions?account.id=${treasury}&transactiontype=CRYPTOTRANSFER&timestamp=gte:${sinceTs}&order=asc&limit=100`;
  for (let page = 0; url && page < 20; page++) {
    const r = await getJson(url, undefined, 3);
    out.push(...filter(r.transactions));
    url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
  }
  if (url) throw new Error('too many treasury transfers to scan');
  return out;
}

/** The agent's HBAR allowance on the treasury, from the mirror node: { granted_hbar, remaining_hbar, since } or null. */
export async function readAllowance({ treasury, agent }) {
  const r = await getJson(`${MIRROR}/api/v1/accounts/${treasury}/allowances/crypto?spender.id=${agent}`, undefined, 3);
  const a = (r.allowances || []).find((x) => x.owner === treasury && x.spender === agent);
  if (!a) return null;
  return { granted_hbar: Number(a.amount_granted) / 1e8, remaining_hbar: Number(a.amount) / 1e8, since: a.timestamp?.from ?? null };
}

/**
 * Gas estimate (mirror node, read-only) for the exact autonomous buy: sent by the agent, paid out to the treasury. Paying out to the agent
 * itself would add a token auto-association and estimate ~1.02M; to the treasury (already associated) it estimates ~217k. null on failure.
 */
export async function estimateAutonomousGas({ fromEvm, treasury, amount = 1 }) {
  try {
    const amountInRaw = tinybars(amount);
    const data = buyCalldata({ to: 'SAUCE', amountInRaw, minOutRaw: 1n, recipient: longZero(treasury), deadlineSec: Math.floor(Date.now() / 1000) + 600 });
    const r = await ethCall({ from: fromEvm, to: longZero(IDS.router), data, value: Number(amountInRaw), gas: 1_500_000, estimate: true });
    const est = Number(BigInt(r.result));
    return est > 0 && est < 15_000_000 ? est : null;
  } catch { return null; }
}

/** SDK transaction id ("0.0.x@sec.nanos") -> mirror node id ("0.0.x-sec-nanos"). */
export const mirrorTxId = (sdkId) => { const [a, ts = ''] = String(sdkId).replace(/\?.*/, '').split('@'); return `${a}-${ts.replace('.', '-')}`; };
export const repayMemo = (id, swapTx) => `Cosign ${id}: repay ${swapTx}`.slice(0, 100);

/**
 * What the ledger says about one transaction id, from a mirror /transactions/<id> answer (pure, for tests).
 * 'done' with its result (the parent, nonce 0; SUCCESS wins over a DUPLICATE copy), 'absent' only once its valid window has certainly
 * passed (valid start + 180 s + 60 s margin), else 'unknown': the caller must not act on 'unknown'.
 * @param httpStatus mirror HTTP status (0 = no answer); body parsed JSON or null
 */
export function classifyLedgerTx({ sdkId, httpStatus, body, nowMs }) {
  if (httpStatus === 200 && Array.isArray(body?.transactions)) {
    const parents = body.transactions.filter((t) => (t.nonce ?? 0) === 0 && !t.scheduled);
    const ok = parents.find((t) => t.result === 'SUCCESS');
    const t = ok || parents[0];
    if (t) return { state: 'done', result: t.result, tx: t };
  }
  if (httpStatus === 404) {
    const start = Number(String(sdkId).split('@')[1]) * 1000;
    if (Number.isFinite(start) && nowMs > start + 240_000) return { state: 'absent' };
  }
  return { state: 'unknown' };
}
export async function ledgerTx(sdkId, { nowMs = Date.now() } = {}) {
  try {
    const r = await fetch(`${MIRROR}/api/v1/transactions/${mirrorTxId(sdkId)}`, { signal: AbortSignal.timeout(20000) });
    const body = r.status === 200 ? await r.json() : null;
    return classifyLedgerTx({ sdkId, httpStatus: r.status, body, nowMs });
  } catch { return { state: 'unknown' }; }
}
/** Poll until the ledger knows (done or absent), up to waitMs. */
export async function settleTx(sdkId, { waitMs = 300_000, everyMs = 8000 } = {}) {
  const end = Date.now() + waitMs;
  for (;;) {
    const r = await ledgerTx(sdkId);
    if (r.state !== 'unknown' || Date.now() > end) return r;
    await new Promise((s) => setTimeout(s, everyMs));
  }
}
/**
 * Successful repayments of move <id> already on the ledger: approved debits of the treasury since the swap whose memo names the move.
 * Throws if the mirror cannot be read (the caller must then not repay). Pure filter: repaymentsIn.
 */
export function repaymentsIn(txs, { id, treasury }) {
  const pre = `Cosign ${id}: repay`;
  return (txs || []).filter((t) => t.name === 'CRYPTOTRANSFER' && t.result === 'SUCCESS'
    && Buffer.from(String(t.memo_base64 || ''), 'base64').toString('utf8').startsWith(pre)
    && (t.transfers || []).some((x) => x.account === treasury && x.amount < 0 && x.is_approval === true));
}
export async function findRepayments({ id, treasury, sinceTs }) {
  const out = []; let url = `${MIRROR}/api/v1/transactions?account.id=${treasury}&transactiontype=CRYPTOTRANSFER&timestamp=gte:${sinceTs}&order=asc&limit=100`;
  for (let page = 0; url && page < 20; page++) {
    const r = await getJson(url, undefined, 3); // throws on failure: fail closed
    out.push(...repaymentsIn(r.transactions, { id, treasury }));
    url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
  }
  if (url) throw new Error('too many treasury transfers to scan for repayments');
  return out;
}

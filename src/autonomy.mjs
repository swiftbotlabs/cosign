// Autonomy tier (policy v2, R11): small HBAR -> SAUCE moves the agent runs on its own key, bounded by an HBAR allowance the treasury
// granted it ON THE LEDGER. Order of a move (the treasury never pays for a swap that did not deliver):
//   1. the agent calls the SaucerSwap V2 router from its own account (value = amount, gas paid by the agent), recipient = the treasury,
//      so the SAUCE lands in the treasury;
//   2. only after that swap succeeded, the agent pays itself back exactly `amount` from the treasury with an APPROVED transfer
//      (CryptoTransfer with isApproval), which the network allows only up to the allowance left. Above it the transfer fails.
// The allowance itself is granted once with both keys (the treasury's 2-of-2): the owner signs it, and can revoke it the same way.
// Nothing here submits unless COSIGN_LIVE=1 (send guard in src/hedera.mjs). Builders return frozen, signed transactions for tests.
import {
  AccountAllowanceApproveTransaction, AccountId, ContractExecuteTransaction, ContractId, Hbar, TransferTransaction,
} from '@hiero-ledger/sdk';
import { IDS, longZero, MIRROR, getJson, ethCall } from './market.mjs';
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

/** Step 1: the agent's own swap call, paying out to the treasury. */
export async function buildAutonomousBuy({ client, agentKey, treasury, proposal, liveQuoteRaw, gas, deadlineSec = Math.floor(Date.now() / 1000) + 600 }) {
  if (proposal.from !== 'HBAR' || proposal.to !== 'SAUCE') throw new Error('the autonomy tier is HBAR -> SAUCE only');
  const amountInRaw = tinybars(proposal.amount);
  const minOutRaw = (BigInt(liveQuoteRaw) * BigInt(Math.round((1 - proposal.max_slippage) * 1e6))) / 1_000_000n;
  const tx = new ContractExecuteTransaction()
    .setContractId(ContractId.fromString(IDS.router)).setGas(gas)
    .setPayableAmount(Hbar.fromTinybars(amountInRaw.toString()))
    .setFunctionParameters(Buffer.from(buyCalldata({ to: 'SAUCE', amountInRaw, minOutRaw, recipient: longZero(treasury), deadlineSec }).slice(2), 'hex'))
    .setTransactionMemo(String(proposal.memo || 'Cosign autonomous buy').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return { tx, amountInRaw, minOutRaw };
}

/** Step 2: the agent pays itself back from the treasury's allowance (approved transfer; the agent is the payer and the spender). */
export async function buildReimburse({ client, agentKey, treasury, agent, amountInRaw, memo }) {
  const amt = Hbar.fromTinybars(BigInt(amountInRaw).toString());
  const tx = new TransferTransaction()
    .addApprovedHbarTransfer(AccountId.fromString(treasury), amt.negated())
    .addHbarTransfer(AccountId.fromString(agent), amt)
    .setTransactionMemo(String(memo || 'Cosign reimburse').slice(0, 100))
    .freezeWith(client);
  await tx.sign(agentKey);
  return tx;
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

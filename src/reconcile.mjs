// After an executed swap: compare what the agent said would happen with what the ledger says happened.
// Reads only the mirror node. A deviation beyond tolerance pauses the agent (no new proposals until the owner resumes).
import { MIRROR, getJson, TOKEN, DEC } from './market.mjs';

/** Pure check, unit-tested. expected/actual in human token units. */
export function compare({ expected, minimum, actual, tolerance = 0.01 }) {
  if (!(actual >= 0)) return { ok: false, reason: 'no actual amount on the ledger', deviation_pct: null };
  const deviation = expected > 0 ? (actual - expected) / expected : 0;
  if (actual < minimum) return { ok: false, reason: `received ${actual} < minimum ${minimum}`, deviation_pct: +(deviation * 100).toFixed(3) };
  if (Math.abs(deviation) > tolerance) return { ok: false, reason: `deviation ${(deviation * 100).toFixed(2)}% > ${tolerance * 100}%`, deviation_pct: +(deviation * 100).toFixed(3) };
  return { ok: true, reason: 'within tolerance', deviation_pct: +(deviation * 100).toFixed(3) };
}

/** Token amount the treasury received in the scheduled transaction, from the mirror node's token transfers. */
export async function receivedInTx({ scheduledTxId, treasury, token }) {
  const [acct, ts] = scheduledTxId.replace(/\?scheduled.*/, '').split('@');
  const id = `${acct}-${ts.replace('.', '-')}`;
  for (let i = 0; i < 15; i++) {
    const j = await getJson(`${MIRROR}/api/v1/transactions/${id}?scheduled=true`).catch(() => null);
    const tx = j?.transactions?.[0];
    if (tx) {
      const tokenId = TOKEN[token];
      const credit = (tx.token_transfers || []).filter((t) => t.token_id === tokenId && t.account === treasury).reduce((s, t) => s + Number(t.amount), 0);
      return { result: tx.result, received: credit / 10 ** DEC[token], consensus: tx.consensus_timestamp, raw: credit };
    }
    await new Promise((s) => setTimeout(s, 2000));
  }
  throw new Error(`scheduled tx ${id} not on the mirror node after 30 s`);
}

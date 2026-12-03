// After an executed swap: compare what the agent said would happen with what the ledger says happened.
// Reads only the mirror node. A deviation beyond tolerance pauses the agent (no new proposals until the owner resumes).
import { AbiCoder } from 'ethers';
import { MIRROR, getJson, DEC } from './market.mjs';

/** Pure check, unit-tested. expected/actual in human token units. */
export function compare({ expected, minimum, actual, tolerance = 0.01 }) {
  if (!(actual >= 0)) return { ok: false, reason: 'no actual amount on the ledger', deviation_pct: null };
  const deviation = expected > 0 ? (actual - expected) / expected : 0;
  if (actual < minimum) return { ok: false, reason: `received ${actual} < minimum ${minimum}`, deviation_pct: +(deviation * 100).toFixed(3) };
  if (Math.abs(deviation) > tolerance) return { ok: false, reason: `deviation ${(deviation * 100).toFixed(2)}% > ${tolerance * 100}%`, deviation_pct: +(deviation * 100).toFixed(3) };
  return { ok: true, reason: 'within tolerance', deviation_pct: +(deviation * 100).toFixed(3) };
}

/**
 * What the swap actually returned, read from the ledger: the mirror node's contract result for the scheduled call, whose output is
 * the router's multicall return (bytes[]; the first entry is exactInput's amountOut). HTS transfers made inside the contract are child
 * records, so the parent transaction's token_transfers list is empty: reading that gave a false 0 on 12-03 (the swap had paid 53.29 SAUCE).
 * Polls up to ~90 s because the mirror node indexes contract results a little after consensus.
 */
const iso = (ts) => (ts ? new Date(Number(String(ts).split('.')[0]) * 1000).toISOString() : null);
export async function receivedInTx({ scheduledTxId, token }) {
  const [acct, ts] = scheduledTxId.replace(/\?scheduled.*/, '').split('@');
  const id = `${acct}-${ts.replace('.', '-')}`;
  for (let i = 0; i < 30; i++) {
    const r = await getJson(`${MIRROR}/api/v1/contracts/results/${id}`, undefined, 2).catch(() => null);
    if (r && r.result) {
      if (r.result !== 'SUCCESS') return { result: r.result, received: 0, raw: 0n, consensus: r.timestamp, executed_at: iso(r.timestamp), gas_used: r.gas_used };
      if (r.call_result && r.call_result !== '0x') {
        const [results] = AbiCoder.defaultAbiCoder().decode(['bytes[]'], r.call_result);
        const raw = AbiCoder.defaultAbiCoder().decode(['uint256'], results[0])[0];
        return { result: 'SUCCESS', received: Number(raw) / 10 ** DEC[token], raw, consensus: r.timestamp, executed_at: iso(r.timestamp), gas_used: r.gas_used };
      }
    }
    await new Promise((s) => setTimeout(s, 3000));
  }
  throw new Error(`contract result for ${id} not on the mirror node after ~90 s`);
}

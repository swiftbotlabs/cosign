// Candidate moves, computed in code before the model is asked. For each candidate amount the live SaucerSwap V2 QuoterV2 quote
// for EXACTLY that amount is read (pool fee and price impact included), and the policy guard pre-checks it. The model then
// chooses one candidate (or holds) and writes the reasons; it never does the arithmetic.
//
// Why: on 12-03 two sell proposals were refused by R7 because the model computed expected_out as amount / sauce_per_hbar, the
// marginal rate of a 1-HBAR buy quote. A SAUCE -> HBAR sell pays the 0.30% pool fee again plus price impact, so the model's
// number was ~0.6% above the real quote, over the 0.5% R7 tolerance. The guard was right; the input was wrong.
import { checkProposal } from './policy.mjs';

export const FRACTIONS = [1, 0.75, 0.5];
// Gas limits for the scheduled swap. Buys: measured 197,003 used on 12-03 (limit 450k). Sells (exactInput to the router + unwrapWHBAR):
// every sell through this router seen on the mirror node on 12-04 used 897,845-910,815 gas, so 1,000,000. Hedera bills at least 80%
// of the limit, and the treasury pays it.
export const SWAP_GAS = { buy: 450_000, sell: 1_000_000 };
/** Upper-bound network fee for the swap's gas, in HBAR (gas price in tinybar per gas from the mirror node's /network/fees). */
export const gasFeeHbar = (gas, gasPriceTinybar) => +((gas * gasPriceTinybar) / 1e8).toFixed(4);
const round = (x, dp) => Math.round(x * 10 ** dp) / 10 ** dp;

/** SAUCE share of treasury value at the marginal rate (same formula as the guard's R9). */
export function sauceShare(hbar, sauce, sauce_per_hbar) {
  const sv = sauce / sauce_per_hbar;
  return hbar + sv > 0 ? sv / (hbar + sv) : 0;
}

/**
 * @param ctx { policy, policy_hash, treasury: { hbar, sauce }, sauce_per_hbar, history: [{ at, hbar_value }], now, quoteFn }
 *   quoteFn(from, to, amount) -> { out } : the live quote for exactly `amount` (src/market.mjs quote()).
 * @returns { direction: 'buy'|'sell'|'none', share_now_pct, options: [{ id, from, to, amount, expected_out, hbar_value,
 *   sauce_share_after_pct, precheck: 'pass' | ['R2', ...] }] }
 */
export async function planOptions({ policy, policy_hash, treasury, sauce_per_hbar, history = [], now = Date.now(), quoteFn, gasPriceTinybar = null }) {
  const L = policy.limits; const [lo, hi] = policy.target.band; const t = policy.target.sauce_share;
  const { hbar, sauce } = treasury;
  const share = sauceShare(hbar, sauce, sauce_per_hbar);
  const out = { direction: 'none', share_now_pct: round(share * 100, 2), options: [] };
  if (!(sauce_per_hbar > 0) || (share >= lo && share <= hi)) return out; // inside the band: nothing to propose
  const value = hbar + sauce / sauce_per_hbar;
  const toTarget = t * value - sauce / sauce_per_hbar; // HBAR worth to move: + buy SAUCE, - sell SAUCE
  const spent24 = history.filter((h) => h.at > now - 24 * 3600e3).reduce((s, h) => s + h.hbar_value, 0);
  const buy = toTarget > 0;
  out.direction = buy ? 'buy' : 'sell';
  // the largest move the limits allow (the guard re-checks every one of these anyway)
  const capHbar = Math.max(0, Math.min(L.max_per_move_hbar, L.max_per_day_hbar - spent24, buy ? hbar - L.min_reserve_hbar : Infinity));
  const seen = new Set();
  for (const f of FRACTIONS) {
    const hbarWorth = Math.min(Math.abs(toTarget) * f, capHbar);
    if (!(hbarWorth > 0)) continue;
    const from = buy ? 'HBAR' : 'SAUCE', to = buy ? 'SAUCE' : 'HBAR';
    const amount = buy ? round(hbarWorth, 6) : round(Math.min(hbarWorth * sauce_per_hbar, sauce), 6);
    if (!(amount > 0) || seen.has(amount)) continue;
    seen.add(amount);
    const q = await quoteFn(from, to, amount);
    if (!(q && q.out > 0)) continue;
    const hbar_value = buy ? amount : q.out;
    const h2 = buy ? hbar - amount : hbar + amount / sauce_per_hbar;
    const s2 = buy ? sauce + amount * sauce_per_hbar : sauce - amount;
    const draft = { action: 'swap', from, to, amount, reasons: ['pre-check'], policy_rules_cited: ['R9'], expected_out: q.out, max_slippage: 0.01, policy_hash };
    const g = checkProposal(draft, { policy, quote: { out: q.out, hbar_value_of_in: hbar_value }, treasury_hbar: hbar, treasury_sauce: sauce, sauce_per_hbar, history, now });
    out.options.push({
      id: `${out.direction}-${Math.round(f * 100)}`, from, to, amount, expected_out: q.out, hbar_value: round(hbar_value, 8),
      effective_rate: buy ? round(q.out / amount, 6) : round(amount / q.out, 6), // SAUCE per HBAR actually paid/received
      sauce_share_after_pct: round(sauceShare(h2, s2, sauce_per_hbar) * 100, 2),
      network_fee_hbar_max: gasPriceTinybar ? gasFeeHbar(SWAP_GAS[buy ? 'buy' : 'sell'], gasPriceTinybar) : null, // paid by the treasury
      precheck: g.ok ? 'pass' : [...new Set(g.violations.map((v) => v.rule))],
    });
  }
  return out;
}

/** HCS message type for a decision: a refusal, a hold (no move; posted so idle hours are on the record too), or a proposal. */
export function trailType(rec) {
  if (!rec.guard?.ok) return 'refused';
  return rec.proposal?.action === 'hold' ? 'hold' : 'proposal';
}

/** The proposal as an HCS message: decision, numbers, guard verdict and the model's reasons, cut to fit Hedera's 1024 bytes. */
export function trailSummary(rec) {
  const p = rec.proposal || {};
  const base = { id: rec.id, action: p.action, amount: p.amount, from: p.from, to: p.to, expected_out: p.expected_out, live_quote: rec.live_quote?.out,
    option: rec.chosen_option ?? null, sim_out: rec.simulation?.out ?? null, model: rec.model,
    // an alias (gemini-flash-latest) names the model version that actually answered
    ...(rec.model_version && rec.model_version !== rec.model ? { model_version: String(rec.model_version).slice(0, 40) } : {}), policy_hash: rec.policy?.hash,
    guard: rec.guard.ok ? 'pass' : rec.guard.violations.map((v) => v.rule),
    share_pct: rec.options?.share_now_pct ?? rec.treasury?.sauce_share_pct ?? null, by: rec.by || 'cli',
    // the models that failed before this one answered (fixed short vocabulary, e.g. "gemini-3-flash-preview: 503")
    ...(Array.isArray(rec.model_skipped) && rec.model_skipped.length ? { fallback: rec.model_skipped.join('; ').slice(0, 90) } : {}),
    ...(rec.not_scheduled ? { scheduled: false, why_not: String(rec.not_scheduled).slice(0, 80) } : {}),
    // policy v2 records: the kind of decision, the signals it named, the route and fee share the guard computed, the signals in numbers
    ...(rec.v2 ? { decision: p.decision, drivers: Array.isArray(p.signals_used) ? p.signals_used.slice(0, 8) : [], route: rec.guard.route ?? null,
      fee_pct: rec.guard.fee_share == null ? null : +(rec.guard.fee_share * 100).toFixed(1), sig: rec.v2.sig, band_rule: rec.v2.band_rule, override: rec.v2.override, ...(rec.v2.paid ? { paid: rec.v2.paid } : {}), ...(rec.v2.x402 ? { x402: rec.v2.x402 } : {}) } : {}) };
  const reasons = Array.isArray(p.reasons) ? p.reasons.filter((r) => typeof r === 'string').slice(0, 3) : [];
  for (const cap of [240, 160, 100, 60, 0]) {
    const m = { ...base, reasons: cap ? reasons.map((r) => r.slice(0, cap)) : [] };
    if (Buffer.byteLength(JSON.stringify({ v: 1, app: 'cosign', type: trailType(rec), at: new Date().toISOString(), ...m })) <= 1000) return m;
  }
  return base;
}

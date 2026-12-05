// Policy v2 decision support: candidate moves with their route, fee share and price impact (computed in code), the plain band rule's
// answer for comparison, and the override record that goes on the trail when the model's choice differs from it.
// The model chooses among these options (or holds) and says which signals drove the choice; the guard (src/policy.mjs checkV2)
// re-checks everything against a fresh quote. Nothing here sends.
import { checkProposal, preemptTrend } from './policy.mjs';
import { routeFor, moveFeeHbar } from './fees.mjs';
import { sauceShare } from './options.mjs';
import { signalsCompact } from './signals.mjs';

const round = (x, dp) => Math.round(x * 10 ** dp) / 10 ** dp;
export const FRACTIONS_V2 = [1, 0.75, 0.5, 0.25];

/**
 * @param ctx { policy, policy_hash, treasury: { hbar, sauce }, sauce_per_hbar, history, now, quoteFn, signals, risk, allowance, fee_inputs }
 * @returns { direction, share_now_pct, in_band, options: [{ id, kind, from, to, amount, expected_out, hbar_value, route, fee_hbar,
 *   fee_share_pct, impact_pct, sauce_share_after_pct, precheck }], band_rule: { action, option_id, why } }
 */
export async function planOptionsV2(ctx) {
  const { policy, policy_hash, treasury, sauce_per_hbar: rate, history = [], now = Date.now(), quoteFn } = ctx;
  const L = policy.limits; const [lo, hi] = policy.target.band; const t = policy.target.sauce_share;
  const { hbar, sauce } = treasury;
  const share = sauceShare(hbar, sauce, rate);
  const inBand = share >= lo && share <= hi;
  const out = { direction: 'none', share_now_pct: round(share * 100, 2), in_band: inBand, options: [], band_rule: null };
  if (!(rate > 0)) { out.band_rule = { action: 'hold', option_id: null, why: 'no rate' }; return out; }
  const value = hbar + sauce / rate;
  const spent24 = history.filter((h) => h.at > now - 24 * 3600e3).reduce((s, h) => s + h.hbar_value, 0);
  const cand = []; // [id, kind, buy, hbarWorth]
  if (!inBand) {
    const toTarget = t * value - sauce / rate; // + buy SAUCE, - sell SAUCE (HBAR worth)
    const buy = toTarget > 0;
    out.direction = buy ? 'buy' : 'sell';
    for (const f of FRACTIONS_V2) cand.push([`${out.direction}-${Math.round(f * 100)}`, f === 1 ? 'rebalance_full' : 'rebalance_partial', buy, Math.abs(toTarget) * f]);
    // the largest move the autonomy tier can run alone, and the smallest move whose fees stay inside R10 on each route
    if (policy.autonomy && buy) cand.push([`${out.direction}-tier`, 'rebalance_partial', buy, Math.min(Math.abs(toTarget), policy.autonomy.max_move_hbar, ctx.allowance?.remaining_hbar ?? 0)]);
    // policy v3: the largest sell the tier can run alone (bounded by the SAUCE allowance left, valued at the marginal rate)
    if (policy.autonomy?.directions?.includes('SAUCE->HBAR') && !buy) cand.push([`${out.direction}-tier`, 'rebalance_partial', buy, Math.min(Math.abs(toTarget), policy.autonomy.max_move_hbar * 0.98, (ctx.allowance_sauce?.remaining_sauce ?? 0) / rate)]);
    for (const route of ['autonomous', 'cosign']) {
      const fee = moveFeeHbar({ route, direction: buy ? 'buy' : 'sell', fees: policy.fees, inputs: ctx.fee_inputs }).fee_hbar;
      if (fee) cand.push([`${out.direction}-floor-${route === 'autonomous' ? 'a' : 'c'}`, 'rebalance_partial', buy, Math.min(Math.abs(toTarget), (fee / L.max_fee_share) * 1.02)]);
    }
  } else if (policy.preempt && Number.isFinite(preemptTrend(ctx.signals).tr)) {
    // inside the band: a pre-emptive move only when the 24 h trend is strong enough (R12), in its direction, up to the inner band
    const tr = preemptTrend(ctx.signals).tr, P = policy.preempt;
    if (Math.abs(tr) >= P.min_trend_24h_pct) {
      const buy = tr > 0; out.direction = buy ? 'buy' : 'sell';
      const edge = buy ? P.inner_band[1] : P.inner_band[0];
      const room = Math.max(0, buy ? edge * value - sauce / rate : sauce / rate - edge * value) * 0.98;
      const max = Math.min(room, P.max_move_hbar);
      cand.push([`pre-${out.direction}`, 'preemptive', buy, max]);
      const autoDir = policy.autonomy?.directions?.includes(buy ? 'HBAR->SAUCE' : 'SAUCE->HBAR');
      const fee = moveFeeHbar({ route: autoDir ? 'autonomous' : 'cosign', direction: buy ? 'buy' : 'sell', fees: policy.fees, inputs: ctx.fee_inputs }).fee_hbar;
      if (fee) cand.push([`pre-${out.direction}-floor`, 'preemptive', buy, Math.min(max, (fee / L.max_fee_share) * 1.02)]);
    }
  }
  const seen = new Set();
  for (const [id, kind, buy, worth0] of cand) {
    const capHbar = Math.max(0, Math.min(L.max_per_move_hbar, L.max_per_day_hbar - spent24, buy ? hbar - L.min_reserve_hbar : Infinity));
    const worth = Math.min(worth0, capHbar);
    if (!(worth > 0.01)) continue;
    const from = buy ? 'HBAR' : 'SAUCE', to = buy ? 'SAUCE' : 'HBAR';
    const amount = buy ? round(worth, 6) : round(Math.min(worth * rate, sauce), 6);
    if (!(amount > 0) || seen.has(amount)) continue;
    seen.add(amount);
    const q = await quoteFn(from, to, amount);
    if (!(q && q.out > 0)) continue;
    const hbar_value = buy ? amount : policy.autonomy?.directions?.includes('SAUCE->HBAR') ? Math.max(q.out, amount / rate) : q.out;
    const h2 = buy ? hbar - amount : hbar + amount / rate, s2 = buy ? sauce + amount * rate : sauce - amount;
    const draft = { action: 'swap', from, to, amount, reasons: ['pre-check'], policy_rules_cited: ['R9'], expected_out: q.out, max_slippage: 0.01, policy_hash,
      decision: kind, signals_used: ['band'], option_id: id };
    const g = checkProposal(draft, { ...ctx, quote: { out: q.out, hbar_value_of_in: hbar_value }, treasury_hbar: hbar, treasury_sauce: sauce, sauce_per_hbar: rate, history, now });
    const ideal = buy ? amount * rate : amount / rate; // output at the 1-HBAR marginal rate
    out.options.push({
      id, kind, from, to, amount, expected_out: q.out, hbar_value: round(hbar_value, 8),
      route: g.route, fee_hbar: g.fee_hbar, fee_share_pct: g.fee_share == null ? null : round(g.fee_share * 100, 1),
      impact_pct: round(Math.max(0, (ideal - q.out) / ideal) * 100, 3),
      sauce_share_after_pct: round(sauceShare(h2, s2, rate) * 100, 2),
      precheck: g.ok ? 'pass' : [...new Set(g.violations.map((v) => v.rule))],
    });
  }
  out.band_rule = bandRule(out);
  return out;
}

/** The plain band rule, for comparison: outside the band, the passing option that moves furthest toward the target; inside, hold. */
export function bandRule(plan) {
  if (plan.in_band) return { action: 'hold', option_id: null, why: `SAUCE ${plan.share_now_pct}% is inside the band` };
  const pass = plan.options.filter((o) => o.precheck === 'pass' && o.kind !== 'preemptive').sort((a, b) => b.hbar_value - a.hbar_value);
  if (!pass.length) return { action: 'hold', option_id: null, why: `SAUCE ${plan.share_now_pct}% is outside the band and no option passes the guard` };
  return { action: 'swap', option_id: pass[0].id, amount: pass[0].amount, from: pass[0].from, to: pass[0].to, why: `SAUCE ${plan.share_now_pct}% is outside the band: largest passing move toward 20%` };
}

/** Did the model's decision differ from the band rule? Compared on action and on the exact option (amount and direction). */
export function differsFromBand(proposal, plan) {
  const b = plan?.band_rule; if (!b || !proposal) return false;
  if (proposal.action !== b.action) return true;
  if (proposal.action === 'hold') return false;
  return !(proposal.from === b.from && proposal.amount === b.amount);
}

const short = (p) => (p?.action === 'swap' ? `${p.amount} ${p.from}->${p.to}` : 'hold');
/** The override message body: both answers side by side, the signals the model named, its first reasons. <= ~900 bytes. */
export function overrideBody(rec) {
  const p = rec.proposal || {}, b = rec.options?.band_rule || {};
  const body = {
    id: rec.id, band_rule: b.action === 'swap' ? `${b.amount} ${b.from}->${b.to} (${b.option_id})` : 'hold', band_why: String(b.why || '').slice(0, 90),
    model: `${short(p)}${p.option_id ? ` (${p.option_id})` : ''}`, decision: p.decision, drivers: Array.isArray(p.signals_used) ? p.signals_used.slice(0, 8) : [],
    signals: signalsCompact(rec.signals, rec.risk), guard: rec.guard?.ok ? 'pass' : (rec.guard?.violations || []).map((v) => v.rule), model_name: rec.model,
  };
  const reasons = Array.isArray(p.reasons) ? p.reasons.filter((r) => typeof r === 'string').slice(0, 2) : [];
  for (const cap of [220, 140, 80, 0]) {
    const m = { ...body, reasons: cap ? reasons.map((r) => r.slice(0, cap)) : [] };
    if (Buffer.byteLength(JSON.stringify({ v: 1, app: 'cosign', type: 'override', at: new Date().toISOString(), ...m })) <= 1000) return m;
  }
  return body;
}

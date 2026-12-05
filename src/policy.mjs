// Deterministic policy guard. The LLM's proposal is untrusted input: every field is checked here, in plain code,
// before anything is scheduled. Returns { ok, violations: [{ rule, msg }] }; ok only when there are no violations.
import { createHash } from 'node:crypto';
import { routeFor, moveFeeHbar } from './fees.mjs';

const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
  : JSON.stringify(v);
export const policyHash = (policy) => createHash('sha256').update(canon(policy)).digest('hex');

const FIELDS = ['action', 'from', 'to', 'amount', 'reasons', 'policy_rules_cited', 'expected_out', 'max_slippage', 'policy_hash'];
// policy v2 (version: 2) adds three fields: what kind of decision it is, which signals drove it, and the option it copied
export const FIELDS_V2 = [...FIELDS, 'decision', 'signals_used', 'option_id'];
/**
 * The trend a pre-emptive move (R12) may rely on: the 24 h trend to the last swap AND to the median of the last 6 h (>= 3 swaps) must
 * agree, and the 6 h trend must not point the other way; the weaker of the two is used. One swap in a thin pool cannot set it.
 */
export function preemptTrend(sig) {
  const p = sig?.pool;
  if (!p?.available) return { tr: null, why: 'no pool trend signal this cycle' };
  const a = p.sauce_in_hbar_trend_24h_pct, m = p.sauce_in_hbar_trend_24h_median_pct, t6 = p.sauce_in_hbar_trend_6h_pct;
  if (!Number.isFinite(a) || !Number.isFinite(m)) return { tr: null, why: 'no 24 h trend against the median of at least 3 swaps in the last 6 h' };
  if (Math.sign(a) !== Math.sign(m) || (Number.isFinite(t6) && t6 !== 0 && Math.sign(t6) !== Math.sign(a))) return { tr: null, why: `trend signals disagree (24 h ${a}%, 24 h to the 6 h median ${m}%, 6 h ${t6}%)` };
  return { tr: Math.abs(a) < Math.abs(m) ? a : m };
}
export const DECISIONS = ['rebalance_full', 'rebalance_partial', 'preemptive', 'hold', 'hold_out_of_band'];
// signal name -> how to tell it was available to the model (a decision may not cite a signal it did not have)
export const SIGNALS = {
  band: () => true, fees: () => true, impact: () => true, allowance: () => true,
  trend: (s) => !!s?.pool?.available, volatility: (s) => !!s?.pool?.available && s.pool.realised_vol_24h_pct != null,
  hbar_usd: (s) => !!s?.hbar_usd?.available, headlines: (s) => !!s?.headlines?.available, risk_agent: (s, r) => !!r?.ok,
};
const num = (x) => typeof x === 'number' && Number.isFinite(x);
const CTRL = /[\u0000-\u001f\u007f‪-‮⁦-⁩]/;

/**
 * @param proposal  the LLM output (parsed JSON, untrusted)
 * @param ctx { policy, quote: { out, hbar_value_of_in }, treasury_hbar, treasury_sauce, sauce_per_hbar, history: [{ at: ms, hbar_value }], now: ms }
 *   quote.out = live quoted output for proposal.amount; quote.hbar_value_of_in = HBAR value of the input amount.
 */
export function checkProposal(proposal, ctx) {
  const { policy, quote, treasury_hbar, history = [], now = Date.now() } = ctx;
  const L = policy.limits; const v = [];
  const bad = (rule, msg) => v.push({ rule, msg });

  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return { ok: false, violations: [{ rule: 'SCHEMA', msg: 'proposal is not an object' }] };
  const V2 = policy.version === 2;
  const F = V2 ? FIELDS_V2 : FIELDS;
  const extra = Object.keys(proposal).filter((k) => !F.includes(k));
  const missing = F.filter((k) => !(k in proposal));
  if (extra.length) bad('SCHEMA', `unknown fields: ${extra.join(', ')}`);
  if (missing.length) bad('SCHEMA', `missing fields: ${missing.join(', ')}`);
  if (proposal.action !== 'swap' && proposal.action !== 'hold') bad('SCHEMA', `action must be swap or hold`);
  if (v.length) return { ok: false, violations: v };
  if (proposal.policy_hash !== policyHash(policy)) bad('POLICY', 'policy_hash does not match the policy in force');

  // reasons and citations
  const ruleIds = new Set(policy.rules.map((r) => r.id));
  if (!Array.isArray(proposal.reasons) || proposal.reasons.length < 1 || proposal.reasons.length > 5) bad('SCHEMA', 'reasons must be 1-5 strings');
  else for (const r of proposal.reasons) if (typeof r !== 'string' || !r.trim() || r.length > 280 || CTRL.test(r)) bad('SCHEMA', 'each reason: 1-280 chars, no control characters');
  if (!Array.isArray(proposal.policy_rules_cited) || !proposal.policy_rules_cited.length) bad('SCHEMA', 'cite at least one policy rule');
  else for (const id of proposal.policy_rules_cited) if (!ruleIds.has(id)) bad('SCHEMA', `cites unknown rule ${String(id).slice(0, 20)}`);
  if (V2) return checkV2(proposal, ctx, v);
  if (proposal.action === 'hold') return { ok: v.length === 0, violations: v };

  // R1 pair
  if (!L.pairs.some(([a, b]) => a === proposal.from && b === proposal.to)) bad('R1', `pair ${String(proposal.from).slice(0, 12)}->${String(proposal.to).slice(0, 12)} not allowed`);
  // amounts
  if (!num(proposal.amount) || proposal.amount <= 0) bad('SCHEMA', 'amount must be a positive number');
  if (!quote || !num(quote.out) || !num(quote.hbar_value_of_in) || quote.out <= 0) { bad('R7', 'no live quote'); return { ok: false, violations: v }; }
  const hv = quote.hbar_value_of_in;
  if (hv > L.max_per_move_hbar) bad('R2', `move worth ${hv} HBAR > ${L.max_per_move_hbar}`);
  const dayAgo = now - 24 * 3600e3;
  const spent24 = history.filter((h) => h.at > dayAgo).reduce((s, h) => s + h.hbar_value, 0);
  if (spent24 + hv > L.max_per_day_hbar) bad('R3', `24 h total would be ${+(spent24 + hv).toFixed(8)} HBAR > ${L.max_per_day_hbar}`);
  if (!num(proposal.max_slippage) || proposal.max_slippage < 0 || proposal.max_slippage > L.max_slippage) bad('R4', `slippage ${proposal.max_slippage} outside 0..${L.max_slippage}`);
  const last = history.reduce((m, h) => Math.max(m, h.at), 0);
  if (last && now - last < L.cooldown_minutes * 60e3) bad('R5', `last move ${Math.round((now - last) / 60e3)} min ago < ${L.cooldown_minutes}`);
  if (proposal.from === 'HBAR' && num(treasury_hbar) && treasury_hbar - proposal.amount < L.min_reserve_hbar) bad('R6', `treasury would keep ${+(treasury_hbar - proposal.amount).toFixed(8)} HBAR < ${L.min_reserve_hbar}`);
  // R9 target allocation: only rebalance when outside the band, only toward the target, and land inside the band
  if (policy.target && num(ctx.treasury_sauce) && num(ctx.sauce_per_hbar) && ctx.sauce_per_hbar > 0 && num(proposal.amount)) {
    const share = (h, s) => { const sv = s / ctx.sauce_per_hbar; return h + sv > 0 ? sv / (h + sv) : 0; };
    const now_ = share(treasury_hbar, ctx.treasury_sauce);
    const [lo, hi] = policy.target.band; const t = policy.target.sauce_share;
    const h2 = proposal.from === 'HBAR' ? treasury_hbar - proposal.amount : treasury_hbar + proposal.amount / ctx.sauce_per_hbar;
    const s2 = proposal.from === 'HBAR' ? ctx.treasury_sauce + proposal.amount * ctx.sauce_per_hbar : ctx.treasury_sauce - proposal.amount;
    const after = share(h2, s2);
    if (now_ >= lo && now_ <= hi) bad('R9', `SAUCE share ${(now_ * 100).toFixed(1)}% already inside ${lo * 100}-${hi * 100}%`);
    else if (Math.abs(after - t) >= Math.abs(now_ - t)) bad('R9', `move takes SAUCE share from ${(now_ * 100).toFixed(1)}% to ${(after * 100).toFixed(1)}%, not toward ${t * 100}%`);
    else if (after < lo || after > hi) bad('R9', `move lands at ${(after * 100).toFixed(1)}% SAUCE, outside ${lo * 100}-${hi * 100}%`);
    if (proposal.from === 'SAUCE' && s2 < 0) bad('R6', 'sells more SAUCE than the treasury holds');
  }
  if (!num(proposal.expected_out) || Math.abs(proposal.expected_out - quote.out) / quote.out > L.quote_tolerance) bad('R7', `expected_out ${proposal.expected_out} vs live quote ${quote.out}`);
  return { ok: v.length === 0, violations: v };
}

const shareOf = (h, s, rate) => { const sv = s / rate; return h + sv > 0 ? sv / (h + sv) : 0; };

/**
 * Policy v2: the same limits plus judgment fields (R13), the fee rule (R10), the autonomy tier (R11) and pre-emptive moves (R12).
 * ctx adds: signals (src/signals.mjs readSignals), risk (verified risk-agent signal or null), allowance ({ granted_hbar, remaining_hbar }
 * or null), fee_inputs ({ gas_price_tinybar, hbar_usd, buy_gas_limit }). The route and the fee are computed here, not taken from the model.
 * Returns { ok, violations, route, route_why, fee_hbar, fee_share }.
 */
function checkV2(proposal, ctx, v) {
  const { policy, quote, treasury_hbar, history = [], now = Date.now() } = ctx;
  const L = policy.limits; const bad = (rule, msg) => v.push({ rule, msg });
  const [lo, hi] = policy.target.band; const t = policy.target.sauce_share;
  const rate = ctx.sauce_per_hbar;
  const haveShare = num(treasury_hbar) && num(ctx.treasury_sauce) && num(rate) && rate > 0;
  const shareNow = haveShare ? shareOf(treasury_hbar, ctx.treasury_sauce, rate) : null;
  const inBand = shareNow != null && shareNow >= lo && shareNow <= hi;
  // R13: the decision names its kind and the signals behind it, and every cited signal was actually available
  if (!DECISIONS.includes(proposal.decision)) bad('SCHEMA', `decision must be one of ${DECISIONS.join(', ')}`);
  if (!Array.isArray(proposal.signals_used) || proposal.signals_used.length < 1 || proposal.signals_used.length > 8) bad('R13', 'name 1-8 signals that drove the decision');
  else for (const sname of proposal.signals_used) {
    if (!Object.hasOwn(SIGNALS, sname)) bad('R13', `unknown signal ${String(sname).slice(0, 20)}`);
    else if (!SIGNALS[sname](ctx.signals, ctx.risk)) bad('R13', `cites ${sname}, which was not available this cycle`);
  }
  if (proposal.option_id !== null && (typeof proposal.option_id !== 'string' || !/^[a-z0-9-]{1,24}$/.test(proposal.option_id))) bad('SCHEMA', 'option_id must be null or an option id');
  if (proposal.action === 'hold') {
    if (!['hold', 'hold_out_of_band'].includes(proposal.decision)) bad('SCHEMA', `a hold cannot be decision ${String(proposal.decision).slice(0, 20)}`);
    if (proposal.decision === 'hold_out_of_band' && inBand) bad('R9', 'hold_out_of_band while the share is inside the band');
    return { ok: v.length === 0, violations: v, route: null, fee_hbar: null, fee_share: null };
  }
  if (['hold', 'hold_out_of_band'].includes(proposal.decision)) bad('SCHEMA', 'a swap cannot be a hold decision');

  // R1 pair, amounts, R2-R7 (the same checks as v1)
  if (!L.pairs.some(([a, b]) => a === proposal.from && b === proposal.to)) bad('R1', `pair ${String(proposal.from).slice(0, 12)}->${String(proposal.to).slice(0, 12)} not allowed`);
  if (!num(proposal.amount) || proposal.amount <= 0) bad('SCHEMA', 'amount must be a positive number');
  if (!quote || !num(quote.out) || !num(quote.hbar_value_of_in) || quote.out <= 0) { bad('R7', 'no live quote'); return { ok: false, violations: v }; }
  const hv = quote.hbar_value_of_in;
  if (hv > L.max_per_move_hbar) bad('R2', `move worth ${hv} HBAR > ${L.max_per_move_hbar}`);
  const spent24 = history.filter((h) => h.at > now - 24 * 3600e3).reduce((s, h) => s + h.hbar_value, 0);
  if (spent24 + hv > L.max_per_day_hbar) bad('R3', `24 h total would be ${+(spent24 + hv).toFixed(8)} HBAR > ${L.max_per_day_hbar}`);
  if (!num(proposal.max_slippage) || proposal.max_slippage < 0 || proposal.max_slippage > L.max_slippage) bad('R4', `slippage ${proposal.max_slippage} outside 0..${L.max_slippage}`);
  const last = history.reduce((m, h) => Math.max(m, h.at), 0);
  if (last && now - last < L.cooldown_minutes * 60e3) bad('R5', `last move ${Math.round((now - last) / 60e3)} min ago < ${L.cooldown_minutes}`);
  if (proposal.from === 'HBAR' && num(treasury_hbar) && treasury_hbar - proposal.amount < L.min_reserve_hbar) bad('R6', `treasury would keep ${+(treasury_hbar - proposal.amount).toFixed(8)} HBAR < ${L.min_reserve_hbar}`);
  if (!num(proposal.expected_out) || Math.abs(proposal.expected_out - quote.out) / quote.out > L.quote_tolerance) bad('R7', `expected_out ${proposal.expected_out} vs live quote ${quote.out}`);

  // R9 / R12: where the move lands
  if (!haveShare || !num(proposal.amount)) bad('R9', 'no treasury balances or rate: cannot place the move');
  else {
    const buy = proposal.from === 'HBAR';
    const h2 = buy ? treasury_hbar - proposal.amount : treasury_hbar + proposal.amount / rate;
    const s2 = buy ? ctx.treasury_sauce + proposal.amount * rate : ctx.treasury_sauce - proposal.amount;
    if (s2 < 0) bad('R6', 'sells more SAUCE than the treasury holds');
    const after = shareOf(h2, s2, rate);
    const pct = (x) => `${(x * 100).toFixed(1)}%`;
    if (!inBand) {
      if (!['rebalance_full', 'rebalance_partial'].includes(proposal.decision)) bad('R9', `outside the band a swap is a rebalance, not ${String(proposal.decision).slice(0, 20)}`);
      if (Math.abs(after - t) >= Math.abs(shareNow - t)) bad('R9', `move takes SAUCE share from ${pct(shareNow)} to ${pct(after)}, not toward ${t * 100}%`);
      else if ((shareNow < lo && after > hi) || (shareNow > hi && after < lo)) bad('R9', `move lands at ${pct(after)}, past the band on the other side`);
    } else {
      // R12 pre-emptive move inside the band
      const P = policy.preempt; const pt = preemptTrend(ctx.signals); const tr = pt.tr;
      if (proposal.decision !== 'preemptive') bad('R9', `SAUCE share ${pct(shareNow)} is inside the band: only a pre-emptive move (R12)`);
      if (!P) bad('R12', 'no pre-emptive moves in this policy');
      else {
        if (hv > P.max_move_hbar) bad('R12', `pre-emptive move ${+hv.toFixed(4)} HBAR > ${P.max_move_hbar}`);
        if (after < P.inner_band[0] || after > P.inner_band[1]) bad('R12', `pre-emptive move lands at ${pct(after)}, outside ${P.inner_band[0] * 100}-${P.inner_band[1] * 100}%`);
        if (!num(tr)) bad('R12', pt.why);
        else if (buy ? tr < P.min_trend_24h_pct : tr > -P.min_trend_24h_pct) bad('R12', `24 h trend ${tr}% does not support a pre-emptive ${buy ? 'buy' : 'sell'} (needs ${buy ? '>= +' : '<= -'}${P.min_trend_24h_pct}%)`);
      }
    }
  }

  // R11 route (decided here) and R10 fee share
  const r = routeFor({ policy, from: proposal.from, to: proposal.to, hbarValue: hv, allowance: ctx.allowance, amount: proposal.amount, allowanceSauce: ctx.allowance_sauce });
  const f = moveFeeHbar({ route: r.route, direction: proposal.from === 'HBAR' ? 'buy' : 'sell', fees: policy.fees, inputs: ctx.fee_inputs });
  const share = f.fee_hbar != null && hv > 0 ? f.fee_hbar / hv : null;
  if (share == null) bad('R10', `fee unknown (${f.why || 'no move value'}): refused`);
  else if (share > L.max_fee_share) bad('R10', `network fees ${f.fee_hbar} HBAR are ${(share * 100).toFixed(1)}% of a ${+hv.toFixed(4)} HBAR move (${r.route}) > ${L.max_fee_share * 100}%`);
  return { ok: v.length === 0, violations: v, route: r.route, route_why: r.why, fee_hbar: f.fee_hbar, fee_share: share == null ? null : +share.toFixed(4) };
}

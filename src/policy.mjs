// Deterministic policy guard. The LLM's proposal is untrusted input: every field is checked here, in plain code,
// before anything is scheduled. Returns { ok, violations: [{ rule, msg }] }; ok only when there are no violations.
import { createHash } from 'node:crypto';

const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
  : JSON.stringify(v);
export const policyHash = (policy) => createHash('sha256').update(canon(policy)).digest('hex');

const FIELDS = ['action', 'from', 'to', 'amount', 'reasons', 'policy_rules_cited', 'expected_out', 'max_slippage', 'policy_hash'];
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
  const extra = Object.keys(proposal).filter((k) => !FIELDS.includes(k));
  const missing = FIELDS.filter((k) => !(k in proposal));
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

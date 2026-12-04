// One read-only pass: live market -> model proposal -> live quote for that amount -> policy guard verdict. Sends nothing.
import fs from 'node:fs';
import { snapshot, quote } from './market.mjs';
import { propose } from './brain.mjs';
import { checkProposal, policyHash } from './policy.mjs';
import { planOptions } from './options.mjs';

const policy = JSON.parse(fs.readFileSync(new URL('../policy.json', import.meta.url)));
const policy_hash = policyHash(policy);
const treasury = { hbar: Number(process.env.TREASURY_HBAR || 4), sauce: Number(process.env.TREASURY_SAUCE || 0) };
const history = [];
const market = await snapshot();
const sv = treasury.sauce / market.sauce_per_hbar;
treasury.value_in_hbar = +(treasury.hbar + sv).toFixed(6);
treasury.sauce_share_pct = +((sv / (treasury.hbar + sv)) * 100).toFixed(2);
// arithmetic is done in code, not by the model: the HBAR amount that would bring SAUCE to the target share
const tgt = policy.target.sauce_share;
treasury.hbar_to_swap_for_target = +((tgt * (treasury.hbar + sv) - sv)).toFixed(6); // negative = sell SAUCE worth that many HBAR
console.log('market', JSON.stringify(market));
const plan = await planOptions({ policy, policy_hash, treasury, sauce_per_hbar: market.sauce_per_hbar, history, quoteFn: quote });
console.log('options', JSON.stringify(plan));
const { proposal, model, skipped } = await propose({ policy, policy_hash, market, treasury, history, plan });
console.log('model', model, skipped.length ? `(skipped: ${skipped.join('; ')})` : '');
console.log('proposal', JSON.stringify(proposal));
let q = { out: 0, hbar_value_of_in: 0 };
if (proposal.action === 'swap' && typeof proposal.amount === 'number' && proposal.amount > 0 && ['HBAR', 'SAUCE'].includes(proposal.from) && ['HBAR', 'SAUCE'].includes(proposal.to) && proposal.from !== proposal.to) {
  const live = await quote(proposal.from, proposal.to, proposal.amount);
  q = { out: live.out, hbar_value_of_in: proposal.from === 'HBAR' ? proposal.amount : live.out };
}
const verdict = checkProposal(proposal, { policy, quote: q, treasury_hbar: treasury.hbar, treasury_sauce: treasury.sauce, sauce_per_hbar: market.sauce_per_hbar, history });
console.log('live quote', JSON.stringify(q));
console.log('guard', JSON.stringify(verdict));

// full record for the co-sign page and the HCS trail
const rec = {
  id: `p-${Date.now()}`, created_at: new Date().toISOString(), status: verdict.ok ? 'awaiting_owner' : 'refused_by_guard',
  model, market, treasury, options: plan, policy: { name: policy.name, hash: policy_hash, rules: policy.rules, limits: policy.limits, target: policy.target },
  proposal, live_quote: { out: q.out, hbar_value_of_in: q.hbar_value_of_in }, guard: verdict,
  schedule: null, // { id, tx, hashscan } once scheduled by the agent (live only)
  trail: [],      // HCS messages { seq, type, at, tx }
};
fs.mkdirSync(new URL('../data/proposals/', import.meta.url), { recursive: true });
const f = new URL(`../data/proposals/${rec.id}.json`, import.meta.url);
fs.writeFileSync(f, JSON.stringify(rec, null, 2));
console.log('record', f.pathname);

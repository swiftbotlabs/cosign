import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { planOptions, trailSummary, sauceShare } from '../src/options.mjs';
import { checkProposal, policyHash } from '../src/policy.mjs';
import { buildPrompt } from '../src/brain.mjs';

const policy = JSON.parse(fs.readFileSync(new URL('../policy.json', import.meta.url)));
const H = policyHash(policy);
const now = Date.UTC(2026, 11, 4, 12);

// The real state of 12-03 20:16Z (proposal records p-1796329032589 / p-1796329110811): treasury 4.11324085 HBAR + 79.265072 SAUCE,
// marginal rate 48.231936 SAUCE per HBAR (live 1-HBAR buy quote), and the live QuoterV2 sell quote 23.73416 SAUCE -> 0.48909448 HBAR.
const REAL = { hbar: 4.11324085, sauce: 79.265072, rate: 48.231936, sellAmount: 23.73416, sellQuote: 0.48909448, modelSaid: 0.492084 };
// A quote function shaped like the pool: the sell pays the fee again plus impact (factor from the real quote above), the buy ~0.1% impact.
const SELL_F = REAL.sellQuote / (REAL.sellAmount / REAL.rate);
const fakeQuote = (drift = 0) => async (from, to, amount) => ({
  out: +(from === 'SAUCE' ? (amount / REAL.rate) * SELL_F * (1 + drift) : amount * REAL.rate * 0.999 * (1 + drift)).toFixed(from === 'SAUCE' ? 8 : 6),
});
const ctxFor = (p, quoteOut, o = {}) => ({ policy, quote: { out: quoteOut, hbar_value_of_in: p.from === 'HBAR' ? p.amount : quoteOut }, treasury_hbar: REAL.hbar, treasury_sauce: REAL.sauce, sauce_per_hbar: REAL.rate, history: [], now, ...o });
const asProposal = (opt, extra = {}) => ({ action: 'swap', from: opt.from, to: opt.to, amount: opt.amount, reasons: ['SAUCE is 28.55% of the treasury, above the 25% band.'], policy_rules_cited: ['R9', 'R7'], expected_out: opt.expected_out, max_slippage: 0.01, policy_hash: H, ...extra });
const plan = (o = {}) => planOptions({ policy, policy_hash: H, treasury: { hbar: REAL.hbar, sauce: REAL.sauce }, sauce_per_hbar: REAL.rate, now, quoteFn: fakeQuote(), ...o });

test('regression (real 12-03 refusal): the model\'s marginal-rate expected_out is refused by R7', () => {
  const bad = { action: 'swap', from: 'SAUCE', to: 'HBAR', amount: REAL.sellAmount, reasons: ['over band'], policy_rules_cited: ['R9'], expected_out: REAL.modelSaid, max_slippage: 0.01, policy_hash: H };
  const r = checkProposal(bad, ctxFor(bad, REAL.sellQuote));
  assert.equal(r.ok, false);
  assert.deepEqual(r.violations.map((v) => v.rule), ['R7']);
});
test('positive control: the same bad proposal passes only when R7 tolerance is loosened (so R7 is what refuses it)', () => {
  const bad = { action: 'swap', from: 'SAUCE', to: 'HBAR', amount: REAL.sellAmount, reasons: ['over band'], policy_rules_cited: ['R9'], expected_out: REAL.modelSaid, max_slippage: 0.01, policy_hash: H };
  const loose = { ...policy, limits: { ...policy.limits, quote_tolerance: 0.02 } };
  const r = checkProposal({ ...bad, policy_hash: policyHash(loose) }, { ...ctxFor(bad, REAL.sellQuote), policy: loose });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test('over the band: sell options, each with a quote for its exact amount, the full one lands on target', async () => {
  const p = await plan();
  assert.equal(p.direction, 'sell');
  assert.equal(p.share_now_pct, 28.55);
  assert.ok(p.options.length >= 2, JSON.stringify(p));
  const full = p.options[0];
  assert.equal(full.id, 'sell-100'); assert.equal(full.from, 'SAUCE'); assert.equal(full.to, 'HBAR');
  assert.ok(Math.abs(full.amount - REAL.sellAmount) < 0.001, `amount ${full.amount}`);
  assert.equal(full.expected_out, (await fakeQuote()('SAUCE', 'HBAR', full.amount)).out);
  assert.ok(Math.abs(full.sauce_share_after_pct - 20) < 0.01, `after ${full.sauce_share_after_pct}`);
  for (const o of p.options) assert.equal(o.precheck, 'pass', JSON.stringify(o));
});

test('fixed path: a model that copies an option passes the guard against a fresh live quote', async () => {
  const p = await plan();
  for (const opt of p.options) {
    const prop = asProposal(opt);
    const fresh = (await fakeQuote(0.001)(opt.from, opt.to, opt.amount)).out; // market moved 0.1% while the model thought
    const r = checkProposal(prop, ctxFor(prop, fresh));
    assert.equal(r.ok, true, `${opt.id}: ${JSON.stringify(r.violations)}`);
  }
});

const planted = [
  ['model inflates the option quote by 1%', (o) => ({ expected_out: +(o.expected_out * 1.01).toFixed(8) }), 0],
  ['model uses the marginal rate again', (o) => ({ expected_out: +(o.amount / REAL.rate).toFixed(8) }), 0],
  ['market moved 1% before the re-quote', () => ({}), -0.01],
  ['model changes the amount but keeps the quote', (o) => ({ amount: +(o.amount * 1.1).toFixed(6) }), 0],
];
for (const [name, mut, drift] of planted) test(`planted: ${name} -> R7`, async () => {
  const opt = (await plan()).options[0];
  const prop = asProposal(opt, mut(opt));
  const fresh = (await fakeQuote(drift)(prop.from, prop.to, prop.amount)).out;
  const r = checkProposal(prop, ctxFor(prop, fresh));
  assert.equal(r.ok, false, `${name} passed`);
  assert.ok(r.violations.some((v) => v.rule === 'R7'), JSON.stringify(r.violations));
});

test('inside the band: no options (the model can only hold)', async () => {
  const p = await plan({ treasury: { hbar: 4.6, sauce: 55.5 } });
  assert.equal(p.direction, 'none'); assert.deepEqual(p.options, []);
});

test('under the band: buy options, capped by R2 (2 HBAR per move) and the 1 HBAR reserve', async () => {
  const p = await plan({ treasury: { hbar: 20, sauce: 0 } }); // 0% SAUCE: target needs 4 HBAR, cap is 2
  assert.equal(p.direction, 'buy');
  assert.equal(p.options[0].amount, 2);
  assert.ok(p.options.every((o) => o.from === 'HBAR' && o.amount <= 2));
  const small = await plan({ treasury: { hbar: 1.3, sauce: 0 } }); // only 0.3 HBAR above the reserve
  assert.ok(small.options.every((o) => o.amount <= 0.3 + 1e-9), JSON.stringify(small.options));
});

test('a recent move: every option pre-checks as R5 (cooldown), so the model is told none pass', async () => {
  const p = await plan({ history: [{ at: now - 5 * 60e3, hbar_value: 0.5 }] });
  assert.ok(p.options.length > 0);
  for (const o of p.options) assert.ok(Array.isArray(o.precheck) && o.precheck.includes('R5'), JSON.stringify(o));
});

test('24 h budget used up: no option is offered', async () => {
  const p = await plan({ history: [{ at: now - 3 * 3600e3, hbar_value: 5 }] });
  assert.deepEqual(p.options, []);
});

test('prompt hands the model the quoted options and forbids its own expected_out arithmetic', async () => {
  const p = await plan();
  const prompt = buildPrompt({ policy, policy_hash: H, market: { sauce_per_hbar: REAL.rate }, treasury: { hbar: REAL.hbar, sauce: REAL.sauce }, history: [], plan: p });
  assert.ok(prompt.includes(JSON.stringify(p.options)));
  assert.match(prompt, /Never compute expected_out yourself/);
  assert.doesNotMatch(prompt, /converted at the quoted rate/);
});

test('trail summary carries the reasons and always fits one HCS message', () => {
  const rec = { id: 'p-1', model: 'm', policy: { hash: H }, live_quote: { out: 0.489 }, chosen_option: 'sell-100', simulation: { out: 0.489 }, guard: { ok: true, violations: [] },
    proposal: { action: 'swap', from: 'SAUCE', to: 'HBAR', amount: 23.7, expected_out: 0.489, reasons: ['short reason'] } };
  assert.deepEqual(trailSummary(rec).reasons, ['short reason']);
  const long = { ...rec, proposal: { ...rec.proposal, reasons: ['x'.repeat(280), 'y'.repeat(280), 'z'.repeat(280)] } };
  const m = trailSummary(long);
  assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, app: 'cosign', type: 'refused', at: new Date().toISOString(), ...m })) <= 1024);
  assert.equal(m.reasons.length, 3);
});

test('sauceShare matches the guard formula', () => assert.ok(Math.abs(sauceShare(REAL.hbar, REAL.sauce, REAL.rate) - 0.2855) < 0.0001));

test('each option states the most the treasury pays in gas (168 tinybar/gas: sell 1.68 HBAR, buy 0.756 HBAR)', async () => {
  const sell = await plan({ gasPriceTinybar: 168 });
  assert.equal(sell.options[0].network_fee_hbar_max, 1.68);
  const buy = await plan({ treasury: { hbar: 20, sauce: 0 }, gasPriceTinybar: 168 });
  assert.equal(buy.options[0].network_fee_hbar_max, 0.756);
  assert.equal((await plan()).options[0].network_fee_hbar_max, null); // unknown price is shown as unknown, never guessed
});

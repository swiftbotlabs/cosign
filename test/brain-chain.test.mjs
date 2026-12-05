// The model chain (src/brain.mjs propose): order, one retry on a passing overload, no retry on a per-day quota, the record's vocabulary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { propose, MODEL_CHAIN, compactSkipped } from '../src/brain.mjs';

const input = { policy: { version: 2, rules: [], target: {} }, policy_hash: 'h', market: {}, treasury: {}, history: [], plan: {}, signals: {}, risk: null };
const HOLD = JSON.stringify({ action: 'hold', reasons: ['ok'] });
const err = (provider, status, daily = false) => Object.assign(new Error(`${provider} ${status}`), { status, daily });
const keys = { gemini: 'g', groq: 'q' };
const run = (script, extra = {}) => {
  const calls = [], sleeps = [];
  const call = async (provider, _p, _k, model) => {
    calls.push(model);
    const step = script[model]?.shift();
    if (step instanceof Error) throw step;
    if (step === undefined) throw err(provider, 500);
    return { text: step, version: `${model}-v` };
  };
  return propose(input, { call, keys, sleep: async (ms) => { sleeps.push(ms); }, ...extra }).then((r) => ({ r, calls, sleeps }), (e) => ({ e, calls, sleeps }));
};

test('gemini-3.5-flash is asked first and Groq last', () => {
  assert.equal(MODEL_CHAIN[0][0], 'gemini-3.5-flash');
  assert.equal(MODEL_CHAIN.at(-1)[1], 'groq');
  assert.ok(MODEL_CHAIN.every(([, p]) => ['gemini', 'groq'].includes(p)));
});

test('the primary answers: no skips, its version recorded', async () => {
  const { r, calls } = await run({ 'gemini-3.5-flash': [HOLD] });
  assert.equal(r.model, 'gemini-3.5-flash');
  assert.equal(r.model_version, 'gemini-3.5-flash-v');
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(calls, ['gemini-3.5-flash']);
});

test('a per-minute 429 gets one retry after a backoff, then the same model answers', async () => {
  const { r, calls, sleeps } = await run({ 'gemini-3.5-flash': [err('gemini', 429), HOLD] }, { backoffMs: 7 });
  assert.equal(r.model, 'gemini-3.5-flash');
  assert.deepEqual(calls, ['gemini-3.5-flash', 'gemini-3.5-flash']);
  assert.deepEqual(sleeps, [7]);
});

test('a 503 twice moves on to the next model, recorded as "503"', async () => {
  const { r, calls } = await run({ 'gemini-3.5-flash': [err('gemini', 503), err('gemini', 503)], 'gemini-flash-latest': [HOLD] });
  assert.equal(r.model, 'gemini-flash-latest');
  assert.deepEqual(calls, ['gemini-3.5-flash', 'gemini-3.5-flash', 'gemini-flash-latest']);
  assert.deepEqual(compactSkipped(r.skipped), ['gemini-3.5-flash: 503']);
});

test('a per-day quota 429 is not retried (positive control: the same 429 without daily IS retried)', async () => {
  const day = await run({ 'gemini-3.5-flash': [err('gemini', 429, true), HOLD], 'gemini-flash-latest': [HOLD] });
  assert.equal(day.r.model, 'gemini-flash-latest');
  assert.deepEqual(day.sleeps, []);
  const minute = await run({ 'gemini-3.5-flash': [err('gemini', 429, false), HOLD], 'gemini-flash-latest': [HOLD] });
  assert.equal(minute.r.model, 'gemini-3.5-flash');
});

test('bad JSON is not retried and is recorded as "bad JSON"', async () => {
  const { r } = await run({ 'gemini-3.5-flash': ['not json', HOLD], 'gemini-flash-latest': [HOLD] });
  assert.equal(r.model, 'gemini-flash-latest');
  assert.deepEqual(compactSkipped(r.skipped), ['gemini-3.5-flash: bad JSON']);
});

test('all Gemini models down: Groq answers and every skip is on the record', async () => {
  const d = err('gemini', 429, true);
  const { r } = await run({ 'gemini-3.5-flash': [d], 'gemini-flash-latest': [d], 'gemini-3.1-flash-lite': [d], 'gemini-3-flash-preview': [d], 'openai/gpt-oss-120b': [HOLD] });
  assert.equal(r.model, 'openai/gpt-oss-120b');
  assert.deepEqual(compactSkipped(r.skipped), ['gemini-3.5-flash: 429', 'gemini-flash-latest: 429', 'gemini-3.1-flash-lite: 429', 'gemini-3-flash-preview: 429']);
});

test('no key for Gemini: straight to Groq, "no key" recorded', async () => {
  const { r, calls } = await run({ 'openai/gpt-oss-120b': [HOLD] }, { keys: { gemini: null, groq: 'q' } });
  assert.equal(r.model, 'openai/gpt-oss-120b');
  assert.deepEqual(calls, ['openai/gpt-oss-120b']);
  assert.equal(compactSkipped(r.skipped)[0], 'gemini-3.5-flash: no key');
});

test('every model fails twice: throws, after one 20 s second pass', async () => {
  const { e, sleeps } = await run({});
  assert.match(e.message, /no model answered/);
  assert.ok(sleeps.includes(20000));
});

test('time budget spent: no second pass and remaining models are skipped as timeout', async () => {
  let t = 0; const realNow = Date.now;
  Date.now = () => (t += 1000) + 1e12; // each read of the clock is 1 s later
  try {
    const { e, sleeps } = await run({}, { budgetMs: 3000 });
    assert.match(e.message, /timeout/);
    assert.ok(!sleeps.includes(20000));
  } finally { Date.now = realNow; }
});

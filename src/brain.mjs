// The model proposes; it never holds a key. Output must be strict JSON in the proposal schema, then the policy guard
// (src/policy.mjs) decides. Primary: Gemini; fallback: Groq. Inputs are numbers from src/market.mjs plus the policy.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first'); // this network's IPv6 route times out
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function key(name, file) {
  if (process.env[name]) return process.env[name];
  const f = path.join(os.homedir(), 'agent/secrets', file);
  if (!fs.existsSync(f)) return null;
  const m = fs.readFileSync(f, 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm'));
  return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : null;
}

export function buildPrompt({ policy, policy_hash, market, treasury, history }) {
  return [
    'You are the proposal step of a small business treasury on Hedera testnet. You cannot move funds: the owner co-signs',
    'every move, and a deterministic guard rejects anything outside the policy. Propose at most one move, or hold.',
    'Return ONLY a JSON object with exactly these fields:',
    '{"action":"swap"|"hold","from":"HBAR"|"SAUCE","to":"HBAR"|"SAUCE","amount":number,"reasons":[1-3 strings],',
    '"policy_rules_cited":["R1",...],"expected_out":number,"max_slippage":number,"policy_hash":string}',
    'amount is in units of "from". expected_out = amount converted at the quoted rate (sauce_per_hbar). max_slippage is a FRACTION (0.01 = 1%).',
    'Each reason is one plain sentence a business owner understands, quoting the actual numbers (allocation now vs target, amounts).',
    'For hold, set from/to to "HBAR", amount 0, expected_out 0, max_slippage 0. policy_hash must be copied exactly.',
    `POLICY (hash ${policy_hash}): ${JSON.stringify(policy.rules.map((r) => `${r.id}: ${r.text}`))}`,
    `TREASURY: ${JSON.stringify(treasury)}`,
    `TARGET: ${JSON.stringify(policy.target)}`,
    `MOVES IN THE LAST 24 H: ${JSON.stringify(history)}`,
    `MARKET (numbers only): ${JSON.stringify(market)}`,
  ].join('\n');
}

async function gemini(prompt, k, model) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'content-type': 'application/json', 'x-goog-api-key': k },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } }),
  });
  if (!r.ok) throw new Error(`gemini ${r.status}`);
  const j = await r.json();
  return j.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') ?? '';
}
async function groq(prompt, k, model) {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${k}` },
    body: JSON.stringify({ model, temperature: 0.2, response_format: { type: 'json_object' }, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!r.ok) throw new Error(`groq ${r.status}`);
  return (await r.json()).choices?.[0]?.message?.content ?? '';
}

/** Returns { proposal (parsed, still untrusted), model, raw } or throws. */
export async function propose(input) {
  const prompt = buildPrompt(input);
  const errors = [];
  const gk = key('GEMINI_API_KEY', 'gemini.env'), qk = key('GROQ_API_KEY', 'groq.env');
  for (const [model, fn, k] of [['gemini-3-flash-preview', gemini, gk], ['gemini-flash-latest', gemini, gk], ['openai/gpt-oss-120b', groq, qk]]) {
    if (!k) { errors.push(`${model}: no key`); continue; }
    try {
      const raw = await fn(prompt, k, model);
      const proposal = JSON.parse(raw.replace(/^```(json)?|```$/g, '').trim());
      return { proposal, model, raw, skipped: errors };
    } catch (e) { errors.push(`${model}: ${e.message}`); }
  }
  if (!input._retry) { await new Promise((r) => setTimeout(r, 20000)); return propose({ ...input, _retry: true }).catch((e) => { throw new Error(`${errors.join('; ')} | retry: ${e.message}`); }); }
  throw new Error(`no model answered: ${errors.join('; ')}`);
}

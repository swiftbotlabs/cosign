#!/usr/bin/env node
// Print one proposal record as a short summary with HashScan links (reads data/proposals and the mirror node; no keys, sends nothing).
//   node scripts/show.mjs <p-id>        |  node scripts/show.mjs --last      |  add --json for machine output
import fs from 'node:fs';
import path from 'node:path';
import { MIRROR, getJson } from '../src/market.mjs';

const DIR = path.join(process.env.COSIGN_DATA_DIR ? path.resolve(process.env.COSIGN_DATA_DIR) : new URL('../data', import.meta.url).pathname, 'proposals');
const arg = process.argv[2];
let id = arg;
if (arg === '--last') id = fs.readdirSync(DIR).filter((n) => /^p-\d+\.json$/.test(n)).sort().pop()?.replace('.json', '');
if (!/^p-[a-z0-9-]{1,40}$/.test(id || '')) { console.error('usage: node scripts/show.mjs <p-id>|--last [--json]'); process.exit(2); }
const rec = JSON.parse(fs.readFileSync(path.join(DIR, `${id}.json`)));
const hs = (kind, x) => `https://hashscan.io/testnet/${kind}/${x}`;
// tx id "0.0.a@s.n" -> consensus timestamp via the mirror node (HashScan links by timestamp)
async function ts(txId) {
  if (!txId) return null;
  const m = String(txId).replace(/\?scheduled.*/, '').match(/^(0\.0\.\d+)@(\d+)\.(\d+)$/);
  if (!m) return null;
  const r = await getJson(`${MIRROR}/api/v1/transactions/${m[1]}-${m[2]}-${m[3]}`, undefined, 3).catch(() => null);
  return r?.transactions?.[0]?.consensus_timestamp || null;
}
const p = rec.proposal || {}; const s = rec.schedule || {};
const out = {
  id: rec.id, status: rec.status, model: rec.model, created_at: rec.created_at,
  move: p.action === 'swap' ? `${p.amount} ${p.from} -> ${p.to}, expects ${p.expected_out}` : p.action,
  live_quote: rec.live_quote?.out, option: rec.chosen_option ?? null, simulation: rec.simulation?.ok ?? null,
  guard: rec.guard?.ok ? 'pass' : (rec.guard?.violations || []).map((v) => `${v.rule}: ${v.msg}`),
  share_now_pct: rec.treasury?.sauce_share_pct, reasons: p.reasons,
  schedule: s.id ? hs('schedule', s.id) : null,
  swap_tx: s.consensus ? hs('transaction', s.consensus) : null,
  cosign_tx: s.cosign_tx ? (await ts(s.cosign_tx).then((t) => (t ? hs('transaction', t) : s.cosign_tx))) : null,
  reconciliation: s.reconciliation || null, gas_used: s.gas_used ?? null,
  topic: rec.topic ? hs('topic', rec.topic) : null, trail: (rec.trail || []).map((t) => `#${t.seq} ${t.type}`),
};
if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
else for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(15)} ${typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`);

#!/usr/bin/env node
// Decision table since policy v2: band rule vs agent, overrides, executed transactions, fees and mark-to-market P&L after fees.
// Read-only, no keys: the HCS trail and fees from the mirror node, prices from the SaucerSwap V2 quoter; local decision records
// (data/proposals) only add the band rule's own option where it would have swapped and the agent did not.
//   node scripts/decisions-table.mjs [topic] [--md out.md] [--json out.json] [--since-seq N] [--readme]   (--readme: rewrite the table in README.md)
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import path from 'node:path';
import { MIRROR, getJson, quote } from '../src/market.mjs';
import { decisionsFromTrail, pnl, toMarkdown, counts } from '../src/decisions.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
const usage = () => { console.error('usage: node scripts/decisions-table.mjs [topic 0.0.x] [--md out.md] [--json out.json] [--since-seq N]'); process.exit(2); };
if (positional.length > 1 || positional.some((a) => !/^0\.0\.\d{1,12}$/.test(a))) usage();
const sinceSeq = opt('--since-seq') == null ? undefined : Number(opt('--since-seq'));
if (sinceSeq !== undefined && !(Number.isInteger(sinceSeq) && sinceSeq > 0)) usage();
const DATA = path.resolve(process.env.COSIGN_DATA_DIR || new URL('../data', import.meta.url).pathname);
let topic = positional[0];
if (!topic) { try { topic = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'))).topic; } catch { /* none */ } }
if (!topic) topic = '0.0.11717630'; // Cosign's public trail
if (!/^0\.0\.\d{1,12}$/.test(topic)) usage();

const msgs = [];
let url = `${MIRROR}/api/v1/topics/${topic}/messages?limit=100&order=asc`;
for (let page = 0; url && page < 50; page++) {
  const r = await getJson(url);
  for (const m of r.messages || []) {
    let body = null;
    try { body = JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')); } catch { body = { type: 'unparsed' }; }
    msgs.push({ seq: m.sequence_number, consensus: m.consensus_timestamp, body: body && typeof body === 'object' ? body : { type: 'unparsed' } });
  }
  url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
}
if (url) { console.error('trail longer than 5000 messages: stopped'); process.exit(1); }
const rows = decisionsFromTrail(msgs, { sinceSeq });
if (!rows.length) { console.error(`FAIL no policy-v2 decisions on topic ${topic} (0 rows is a failure, not a clean result)`); process.exit(1); }

// fees each executed move paid, from the ledger (the parent transaction's charged_tx_fee)
const mirrorId = (sdk) => { const [a, ts = ''] = String(sdk).replace(/\?.*/, '').split('@'); return `${a}-${ts.replace('.', '-')}`; };
const fees = {};
const readLocal = (id) => { try { return /^p-[a-z0-9-]{1,40}$/.test(id) ? JSON.parse(fs.readFileSync(path.join(DATA, 'proposals', `${id}.json`))) : null; } catch { return null; } };
for (const r of rows.filter((x) => x.move)) {
  if (r.move.route === 'cosign') {
    // co-signed: ScheduleCreate + ScheduleSign + the scheduled swap (ids from the local record; without it the fee is unknown)
    const rec = readLocal(r.id); const s = rec?.schedule;
    if (s?.tx && s?.cosign_tx && s?.scheduled_tx) r.move.txs = [s.tx, s.cosign_tx, s.scheduled_tx];
  }
  for (const tx of r.move.txs) {
    const sched = /\?scheduled/.test(tx);
    const j = await getJson(`${MIRROR}/api/v1/transactions/${mirrorId(tx)}${sched ? '?scheduled=true' : ''}`, undefined, 3).catch(() => null);
    const t = (j?.transactions || []).find((x) => (x.nonce ?? 0) === 0 && !!x.scheduled === sched);
    if (t && Number.isFinite(Number(t.charged_tx_fee))) fees[tx] = Number(t.charged_tx_fee) / 1e8;
  }
}
// prices now: the 1-HBAR quote, and the exit value of each executed (or band-rule) move's SAUCE
const now = await quote('HBAR', 'SAUCE', 1);
const sauce_per_hbar_now = +now.out.toFixed(6);
const exit = {}, bandMoves = {};
const exitOf = async (move) => {
  if (move.from === 'HBAR' && move.to === 'SAUCE') return (await quote('SAUCE', 'HBAR', move.out)).out; // sell what was bought, now
  if (move.from === 'SAUCE' && move.to === 'HBAR') return (await quote('SAUCE', 'HBAR', move.amount)).out; // what the SAUCE given would fetch now
  return null;
};
for (const r of rows) {
  if (r.move) exit[r.id] = await exitOf(r.move).catch(() => null);
  const agreedAndRan = r.move && !r.override;
  if (r.band.action === 'swap' && !agreedAndRan) {
    const rec = readLocal(r.id); const b = rec?.options?.band_rule;
    const o = b?.option_id ? rec.options.options.find((x) => x.id === b.option_id) : null;
    if (o && Number.isFinite(o.fee_hbar)) {
      const m = { from: o.from, to: o.to, amount: o.amount, out: o.expected_out, fee_hbar: o.fee_hbar };
      m.exit_hbar = await exitOf(m).catch(() => null);
      bandMoves[r.id] = m;
    }
  }
}
const res = pnl(rows, { sauce_per_hbar_now, fees, exit, bandMoves });
const now_iso = new Date().toISOString().slice(0, 16) + 'Z';
const md = toMarkdown(res, { topic, now_iso, sauce_per_hbar_now });
if (opt('--md')) fs.writeFileSync(opt('--md'), md + '\n');
if (args.includes('--readme')) {
  // replace the block between the two markers in README.md (refuses if either marker is missing or out of order)
  const f = new URL('../README.md', import.meta.url); const r = fs.readFileSync(f, 'utf8');
  const A = '<!-- decisions-table -->', B = '<!-- /decisions-table -->'; const i = r.indexOf(A), j = r.indexOf(B);
  if (i < 0 || j < i) { console.error('README.md has no decisions-table markers: not changed'); process.exit(1); }
  fs.writeFileSync(f, r.slice(0, i + A.length) + '\n' + md + '\n' + r.slice(j));
}
if (opt('--json')) fs.writeFileSync(opt('--json'), JSON.stringify({ topic, at: now_iso, sauce_per_hbar_now, counts: counts(rows), agent: res.agent, band: res.band, rows: res.rows }, null, 2));
console.log(md);

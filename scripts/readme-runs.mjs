#!/usr/bin/env node
// Rewrite the runs table in README.md (between <!-- runs:start --> and <!-- runs:end -->) from the proposal records that reached
// the chain (records with HCS trail messages). Reads data/proposals only; no network, no keys.   node scripts/readme-runs.mjs [--check]
import fs from 'node:fs';
import path from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;
const DIR = path.join(process.env.COSIGN_DATA_DIR ? path.resolve(process.env.COSIGN_DATA_DIR) : path.join(ROOT, 'data'), 'proposals');
const hs = (kind, x) => `https://hashscan.io/testnet/${kind}/${x}`;
const md = (s) => String(s ?? '').replace(/[|\n\r<>]/g, ' ').slice(0, 160);
const when = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '');
const recs = fs.readdirSync(DIR).filter((n) => /^p-\d+\.json$/.test(n)).sort()
  .map((n) => JSON.parse(fs.readFileSync(path.join(DIR, n)))).filter((r) => Array.isArray(r.trail) && r.trail.length > 0);
// the hourly loop's holds are summarised in one row (they would otherwise be one row an hour)
const loopHolds = recs.filter((r) => r.by === 'loop' && r.status === 'hold');
const shown = recs.filter((r) => !loopHolds.includes(r));

const rows = ['| When (UTC) | Proposal | Decision | Guard | Outcome | Links |', '|---|---|---|---|---|---|',
  '| 2026-12-03 18:51 | spike (script, no model) | 0.5 HBAR -> SAUCE | n/a | executed after the owner\'s co-sign: 25.971559 SAUCE | [schedule](https://hashscan.io/testnet/schedule/0.0.11717451), [topic](https://hashscan.io/testnet/topic/0.0.11717493) |'];
for (const r of shown) {
  const p = r.proposal || {}; const s = r.schedule || {}; const sh = r.treasury?.sauce_share_pct;
  const verb = p.from === 'HBAR' ? 'buy' : 'sell';
  let decision = p.action === 'swap' ? `${verb} ${p.amount} ${md(p.from)} -> ${md(p.to)}${num(sh) ? ` (SAUCE was ${sh}%)` : ''}, said ${p.expected_out}` : `hold${num(sh) ? ` (SAUCE ${sh}%)` : ''}`;
  const guard = r.guard?.ok ? `pass${r.chosen_option ? `, option ${md(r.chosen_option)}` : ''}` : `**refused ${(r.guard?.violations || []).map((v) => md(v.rule)).join(', ')}**`;
  let outcome = md(r.status);
  if (r.status === 'executed') outcome = `executed ${when(s.executed_at).slice(11)}, got ${s.actual_out} vs ${p.expected_out} expected (${s.reconciliation?.deviation_pct}%)`;
  else if (r.status === 'refused_by_guard') outcome = `nothing scheduled: live quote ${r.live_quote?.out}`;
  else if (r.status === 'awaiting_owner') outcome = 'scheduled, waiting for the owner';
  else if (r.status === 'rejected_by_owner') outcome = `**owner rejected** ${when(s.deleted?.at).slice(11)}: the agent deleted the schedule (ScheduleDelete), it never executed`;
  else if (r.status === 'expired') outcome = 'not co-signed within 30 min: the agent withdrew it';
  else if (r.status === 'not_scheduled') outcome = `passed, not scheduled: ${md(r.not_scheduled)}`;
  else if (r.status === 'executed_autonomous') {
    const a = r.autonomous || {};
    outcome = `executed ${when(a.executed_at).slice(11)} **on the agent key alone** (allowance tier), got ${a.actual_out} vs ${p.expected_out} expected (${a.reconciliation?.deviation_pct}%); repaid from the allowance, ${a.allowance_left_hbar} HBAR left`;
  }
  if (r.by === 'loop') decision = `${decision} (hourly loop)`;
  const seqs = r.trail.map((t) => t.seq).filter(Number.isFinite);
  const au = r.status === 'executed_autonomous' ? (r.autonomous || {}) : {};
  const links = [s.id && `[schedule](${hs('schedule', s.id)})`, s.consensus && `[swap](${hs('transaction', s.consensus)})`,
    /^\d+\.\d+$/.test(String(au.consensus || '')) && `[swap](${hs('transaction', au.consensus)})`,
    /^0\.0\.\d+@\d+\.\d+$/.test(String(au.reimburse_tx || '')) && `[repayment](${hs('transaction', au.reimburse_tx)})`,
    /^0\.0\.\d+@\d+\.\d+$/.test(String(s.deleted?.tx || '')) && `[ScheduleDelete](${hs('transaction', s.deleted.tx)})`,
    seqs.length && `trail #${Math.min(...seqs)}${seqs.length > 1 ? `-#${Math.max(...seqs)}` : ''}`].filter(Boolean).join(', ');
  rows.push(`| ${when(r.created_at)} | \`${r.id}\` (${md(r.model)}) | ${decision} | ${guard} | ${outcome} | ${links} |`);
}
if (loopHolds.length) {
  const seqs = loopHolds.flatMap((r) => r.trail.map((t) => t.seq)).filter(Number.isFinite);
  const shares = loopHolds.map((r) => r.options?.share_now_pct).filter(num);
  rows.push(`| ${when(loopHolds[0].created_at)} to ${when(loopHolds.at(-1).created_at).slice(11)} | hourly loop, ${loopHolds.length} cycles | hold each time (SAUCE ${Math.min(...shares)}-${Math.max(...shares)}%${shares.every((x) => x >= 15 && x <= 25) ? ', inside 15-25%' : ''}) | pass | no move: one HCS message per hold | trail #${Math.min(...seqs)}-#${Math.max(...seqs)} |`);
}
function num(x) { return typeof x === 'number' && Number.isFinite(x); }

const file = path.join(ROOT, 'README.md');
const readme = fs.readFileSync(file, 'utf8');
const a = readme.indexOf('<!-- runs:start -->'), b = readme.indexOf('<!-- runs:end -->');
if (a < 0 || b < a) { console.error('README markers not found'); process.exit(1); }
const next = readme.slice(0, a) + '<!-- runs:start -->\n' + rows.join('\n') + '\n' + readme.slice(b);
if (process.argv.includes('--check')) { console.log(rows.join('\n')); process.exit(next === readme ? 0 : 3); }
fs.writeFileSync(file, next);
console.log(`runs table: ${rows.length - 2} rows (${recs.length} on-chain records)`);

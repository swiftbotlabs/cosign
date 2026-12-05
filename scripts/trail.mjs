#!/usr/bin/env node
// Read the agent's HCS decision trail back from the mirror node (read-only, no keys) and print it as a table.
//   node scripts/trail.mjs [topic] [--md out.md] [--json out.json]
// Default topic: data/state.json. Only the agent key can post to the topic (submit key), so every message is the agent's own;
// the text is still printed as data (control characters stripped, fields cut to length).
import fs from 'node:fs';
import { MIRROR, getJson } from '../src/market.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (positional.some((a) => !/^0\.0\.\d{1,12}$/.test(a))) { console.error('usage: node scripts/trail.mjs <topic 0.0.x> [--md out.md] [--json out.json]'); process.exit(2); }
let topic = positional[0];
if (!topic) {
  const st = new URL('../data/state.json', import.meta.url);
  topic = fs.existsSync(st) ? JSON.parse(fs.readFileSync(st)).topic : null;
}
if (!topic || !/^0\.0\.\d{1,12}$/.test(topic)) { console.error('usage: node scripts/trail.mjs <topic 0.0.x> [--md out.md] [--json out.json]'); process.exit(2); }

const clean = (s, n = 120) => String(s ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').slice(0, n);
const iso = (ts) => new Date(Number(String(ts).split('.')[0]) * 1000).toISOString().replace('.000Z', 'Z');
const msgs = [];
let url = `${MIRROR}/api/v1/topics/${topic}/messages?limit=100&order=asc`;
for (let page = 0; url && page < 20; page++) {
  const r = await getJson(url);
  for (const m of r.messages || []) {
    let body = null;
    try { body = JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')); } catch { body = { type: 'unparsed' }; }
    msgs.push({ seq: m.sequence_number, consensus: m.consensus_timestamp, at: iso(m.consensus_timestamp), payer: m.payer_account_id, body });
  }
  url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
}
if (!msgs.length) { console.error(`no messages on topic ${topic}`); process.exit(1); }

const summary = (b) => {
  const t = b.type;
  if (t === 'policy' && b.policy_file) return `policy ${clean(b.policy_file, 24)} ${clean(b.policy_hash, 12)}…${b.owner_sig ? ', signed by the owner key' : ''}`;
  if (t === 'policy') return `treasury ${clean(b.treasury, 20)} ${clean(b.threshold, 8)}, policy ${clean(b.policy_hash, 12)}…`;
  if (t === 'hold') return `HOLD, SAUCE ${b.share_pct ?? '?'}%${b.by === 'loop' ? ' (hourly loop)' : ''}: ${clean(Array.isArray(b.reasons) ? b.reasons[0] : '', 90)}`;
  if (t === 'expired') return `schedule ${clean(b.schedule, 20)} not co-signed within ${b.window_min} min: ${clean(b.note, 50)}`;
  if (t === 'identity') return `agent identity ${clean(b.uaid, 40)}… profile ${clean(b.profile, 24)}`;
  if (t === 'proposal' || t === 'refused') {
    const g = Array.isArray(b.guard) ? `REFUSED ${b.guard.map((x) => clean(x, 6)).join(',')}` : clean(b.guard, 10);
    return `${clean(b.action, 6)} ${b.amount ?? ''} ${clean(b.from, 6)}->${clean(b.to, 6)}, expects ${b.expected_out ?? '?'}${b.live_quote != null ? ` (quote ${b.live_quote})` : ''}, guard ${g}${b.model ? `, ${clean(b.model, 30)}` : ''}${b.scheduled === false ? `, NOT scheduled: ${clean(b.why_not, 40)}` : ''}`;
  }
  if (t === 'scheduled') return `schedule ${clean(b.schedule, 20)} signed by ${clean(b.signed_by, 24)}`;
  if (t === 'approval') return `schedule ${clean(b.schedule, 20)} co-signed by ${clean(b.signed_by, 24)}: ${clean(b.swap, 20)}`;
  if (t === 'reconciliation') return `expected ${b.expected} got ${b.actual} (${b.deviation_pct}%) ${b.ok ? 'ok' : 'NOT OK'}${b.recheck ? ' [recheck]' : ''}`;
  if (t === 'deposit') return `${b.hbar} HBAR paid in from ${clean(b.from, 20)}`;
  if (t === 'payment') return `${b.hbar} HBAR paid out to ${clean(b.to, 20)} (${clean(b.purpose, 30)}), signed by ${clean(b.signed_by, 24)}`;
  if (t === 'allowance') return b.spender
    ? `${b.amount} ${clean(b.token, 8)} allowance to ${clean(b.spender, 30)}, signed by ${clean(b.signed_by, 20)}`
    : `${b.amount} ${clean(b.token, 8)} router allowance, signed by ${clean(b.signed_by, 20)}`;
  if (t === 'autonomous') return `${b.ok ? '' : 'FAILED '}swap ${b.amount ?? ''} ${clean(b.from, 6)}->${clean(b.to, 6)} on the agent key, out ${b.out ?? '?'} to ${clean(b.recipient, 20)}, repaid ${clean(b.reimburse_tx, 40)}`;
  if (t === 'correction') return `corrects #${b.corrects_seq}: ${clean(b.field, 24)} = ${clean(b.value, 24)}`;
  if (t === 'risk-agent') return `risk agent ${clean(b.account, 20)}, topic ${clean(b.topic, 20)}, ${b.price_hbar} HBAR per signal`;
  if (t === 'pause') return `paused: ${clean(b.reason, 80)}`;
  if (t === 'resume') return `resumed${b.why ? `: ${clean(b.why, 60)}` : ''}`;
  if (t === 'reject') return `owner rejected; schedule ${clean(b.schedule, 20)} withdrawn`;
  return clean(JSON.stringify(b), 100);
};

console.log(`HCS trail ${topic}  https://hashscan.io/testnet/topic/${topic}  (${msgs.length} messages)`);
for (const m of msgs) console.log(`#${String(m.seq).padStart(3)}  ${m.at}  ${clean(m.body.type, 14).padEnd(14)}  ${clean(m.body.id || '', 16).padEnd(16)}  ${summary(m.body)}`);

if (opt('--md')) {
  const lines = [`# Cosign decision trail on HCS`, '', `Topic [${topic}](https://hashscan.io/testnet/topic/${topic}), read from the mirror node at ${new Date().toISOString()}. ${msgs.length} messages.`, '',
    '| # | consensus (UTC) | type | proposal | what |', '|---|---|---|---|---|',
    ...msgs.map((m) => `| ${m.seq} | ${m.at} | ${clean(m.body.type, 14)} | ${clean(m.body.id || '', 16)} | ${summary(m.body).replace(/\|/g, '/')} |`)];
  fs.writeFileSync(opt('--md'), lines.join('\n') + '\n');
  console.log('wrote', opt('--md'));
}
if (opt('--json')) { fs.writeFileSync(opt('--json'), JSON.stringify({ topic, read_at: new Date().toISOString(), messages: msgs }, null, 2)); console.log('wrote', opt('--json')); }

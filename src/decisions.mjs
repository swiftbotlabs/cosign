// Decision table (policy v2 onward): every decision on the HCS trail, what the plain band rule would have done, what the agent did,
// whether it overrode the band rule, the executed transaction, the network fees it paid, and a mark-to-market P&L after fees against
// the counterfactual "band rule only". Pure functions over trail messages (scripts/decisions-table.mjs does the reading).
//
// Method (stated in the output too):
//  - A move's P&L now = value now of what the treasury received - what it gave - the network fees the move paid, all in HBAR.
//    SAUCE is marked two ways: at the pool's marginal rate now (1 HBAR quote, includes the 0.30% pool fee) and at its exit value
//    (what that SAUCE would fetch if sold now in one swap: pool fee + price impact). HBAR is worth 1 HBAR.
//  - The band-rule counterfactual is evaluated decision by decision on the path that actually happened: where the band rule would
//    have swapped, its move is the option it picked at that moment (decision-time quote and code-computed fee, from the local record);
//    where it would have held, its P&L is 0. Holds and refused decisions move nothing (their HCS message fee is decision overhead,
//    paid the same by any rule that writes its decisions down, and listed separately).
//  - Limits: a testnet pool is thin and its price moves with a handful of swaps (ours included), so these numbers show the method
//    and the sign, not investment performance; the counterfactual does not re-simulate later decisions on a different path.

export const DECISION_TYPES = ['hold', 'proposal', 'refused'];
const num = (x) => typeof x === 'number' && Number.isFinite(x);
const clean = (s, n = 60) => String(s ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩|]/g, ' ').slice(0, n);
const parseBand = (s) => {
  const m = /^([0-9.]+) (HBAR|SAUCE)->(HBAR|SAUCE)$/.exec(String(s || ''));
  return m ? { action: 'swap', amount: Number(m[1]), from: m[2], to: m[3] } : { action: 'hold' };
};

/**
 * Trail messages ([{ seq, consensus, body }], ascending) -> decision rows since the first policy-v2 switch (or sinceSeq).
 * Each row: { seq, at, id, model, model_version, fallback, band, agent, override, guard, route, fee_pct, status, move }
 *   move (executed only): { route, from, to, amount, out, txs: [sdk tx ids that paid fees], swap_tx }
 */
export function decisionsFromTrail(msgs, { sinceSeq } = {}) {
  const list = Array.isArray(msgs) ? msgs : [];
  const start = sinceSeq ?? list.find((m) => m.body?.type === 'policy' && m.body?.policy_file === 'policy-v2.json')?.seq;
  if (start == null) return [];
  const rows = [], byId = new Map();
  for (const m of list) {
    const b = m.body || {};
    if (m.seq < start) continue;
    if (DECISION_TYPES.includes(b.type) && typeof b.id === 'string' && b.band_rule !== undefined) {
      const agent = b.action === 'swap' ? { action: 'swap', amount: b.amount, from: b.from, to: b.to } : { action: 'hold' };
      const row = {
        seq: m.seq, at: m.consensus, id: clean(b.id, 40), by: b.by === 'loop' ? 'loop' : 'cli', model: clean(b.model, 40), model_version: b.model_version ? clean(b.model_version, 40) : null,
        fallback: b.fallback ? clean(b.fallback, 90) : null, band: parseBand(b.band_rule), agent, override: b.override === true,
        guard: b.guard === 'pass' ? 'pass' : Array.isArray(b.guard) ? b.guard.map((g) => clean(g, 8)) : ['?'], route: b.route ?? null, fee_pct: num(b.fee_pct) ? b.fee_pct : null,
        decision: clean(b.decision, 24), share_pct: num(b.share_pct) ? b.share_pct : null,
        status: b.type === 'refused' ? 'refused by guard' : b.type === 'hold' ? 'hold' : 'proposed', move: null,
      };
      rows.push(row); byId.set(row.id, row);
    } else if (b.type === 'autonomous' && byId.has(b.id)) {
      const row = byId.get(b.id);
      if (b.ok === true) { row.status = 'executed (autonomous)'; row.move = { route: 'autonomous', from: b.from, to: b.to, amount: b.amount, out: b.out, swap_tx: b.swap_tx, txs: [b.swap_tx, b.proceeds_tx, b.reimburse_tx].filter(Boolean) }; }
      else row.status = `autonomous failed (${clean(b.step, 12)})`;
    } else if (b.type === 'scheduled' && byId.has(b.id)) byId.get(b.id).status = 'scheduled, waiting for the owner';
    else if (b.type === 'reject' && byId.has(b.id)) byId.get(b.id).status = 'rejected by the owner';
    else if (b.type === 'expired' && byId.has(b.id)) byId.get(b.id).status = 'expired (not co-signed in time)';
    else if (b.type === 'reconciliation' && byId.has(b.id) && !b.recheck) {
      const row = byId.get(b.id);
      if (!row.move && b.result === 'SUCCESS' && row.agent.action === 'swap') {
        row.status = 'executed (co-signed)';
        row.move = { route: 'cosign', from: row.agent.from, to: row.agent.to, amount: row.agent.amount, out: b.actual, swap_tx: null, txs: [] };
      }
    }
  }
  return rows;
}

/** HBAR value now of what a move gave and received: { mid, exit } (exitQuote(token, amount) -> HBAR, or null). */
export function markMove(move, { sauce_per_hbar_now, exitHbar }) {
  if (!move || !num(move.amount) || !num(move.out) || !(sauce_per_hbar_now > 0)) return null;
  if (move.from === 'HBAR' && move.to === 'SAUCE') {
    return { gave_hbar: move.amount, got_mid_hbar: move.out / sauce_per_hbar_now, got_exit_hbar: num(exitHbar) ? exitHbar : null };
  }
  if (move.from === 'SAUCE' && move.to === 'HBAR') {
    // gave SAUCE (worth amount / rate now, or what it would fetch now), got HBAR
    return { gave_hbar: move.amount / sauce_per_hbar_now, gave_exit_hbar: num(exitHbar) ? exitHbar : null, got_mid_hbar: move.out, got_exit_hbar: move.out };
  }
  return null;
}

const r6 = (x) => (num(x) ? Math.round(x * 1e6) / 1e6 : null);
/**
 * P&L per row and in total, for the agent and the band-rule counterfactual.
 * @param rows from decisionsFromTrail; ctx: { sauce_per_hbar_now, fees: { [sdkTxId]: hbar }, exit: { [rowId]: hbar }, bandMoves: { [rowId]: { amount, from, to, out, fee_hbar } } }
 */
export function pnl(rows, ctx) {
  const fees = ctx.fees || {}, exit = ctx.exit || {}, bandMoves = ctx.bandMoves || {};
  const out = { rows: [], agent: { mid: 0, exit: 0, fees: 0, moves: 0, unknown: 0 }, band: { mid: 0, exit: 0, fees: 0, moves: 0, unknown: 0 } };
  const leg = (move, feeHbar, exitHbar, acc) => {
    const mk = markMove(move, { sauce_per_hbar_now: ctx.sauce_per_hbar_now, exitHbar });
    if (!mk || !num(feeHbar)) { acc.unknown += 1; return null; }
    const mid = mk.got_mid_hbar - mk.gave_hbar - feeHbar;
    const ex = move.from === 'HBAR' ? (num(mk.got_exit_hbar) ? mk.got_exit_hbar - mk.gave_hbar - feeHbar : null)
      : (num(mk.gave_exit_hbar) ? mk.got_exit_hbar - mk.gave_exit_hbar - feeHbar : null);
    acc.mid += mid; acc.fees += feeHbar; acc.moves += 1; if (num(ex)) acc.exit += ex;
    return { mid: r6(mid), exit: r6(ex), fee: r6(feeHbar) };
  };
  for (const r of rows) {
    const feeA = r.move ? (r.move.txs.length && r.move.txs.every((t) => num(fees[t])) ? r.move.txs.reduce((s, t) => s + fees[t], 0) : (num(fees[r.id]) ? fees[r.id] : null)) : 0;
    const a = r.move ? leg(r.move, feeA, exit[r.id], out.agent) : { mid: 0, exit: 0, fee: 0 };
    // the band rule's move at this decision: the same executed move when the agent agreed and executed it, else its own option
    let b = { mid: 0, exit: 0, fee: 0 };
    if (r.band.action === 'swap') {
      const same = !r.override && r.move && r.move.from === r.band.from && Math.abs(r.move.amount - r.band.amount) < 1e-9;
      b = same ? leg(r.move, feeA, exit[r.id], out.band) : bandMoves[r.id] ? leg(bandMoves[r.id], bandMoves[r.id].fee_hbar, bandMoves[r.id].exit_hbar, out.band) : (out.band.unknown += 1, null);
    }
    out.rows.push({ ...r, fee_hbar: r.move ? r6(feeA) : null, pnl_agent: a, pnl_band: b });
  }
  for (const k of ['agent', 'band']) for (const f of ['mid', 'exit', 'fees']) out[k][f] = r6(out[k][f]);
  return out;
}

/** Counts for the README: decisions, by model, agreements and overrides (executed, refused). */
export function counts(rows) {
  const c = { decisions: rows.length, agree: 0, override: 0, override_executed: 0, override_refused: 0, executed: 0, by_model: {} };
  for (const r of rows) {
    const m = (c.by_model[r.model] ||= { decisions: 0, override: 0 });
    m.decisions += 1;
    if (r.override) { c.override += 1; m.override += 1; if (r.move) c.override_executed += 1; else if (r.status === 'refused by guard') c.override_refused += 1; } else c.agree += 1;
    if (r.move) c.executed += 1;
  }
  return c;
}

const iso = (ts) => new Date(Number(String(ts).split('.')[0]) * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z';
const mv = (x) => (x.action === 'swap' ? `${x.amount} ${x.from}→${x.to}` : 'hold');
const sgn = (x) => (num(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(4)}` : 'n/a');
/** Markdown: the method, the counts, the table (moves and overrides first-class; consecutive identical holds folded into one line). */
export function toMarkdown(res, { topic, now_iso, sauce_per_hbar_now, hashscan = (tx) => `https://hashscan.io/testnet/transaction/${tx}` }) {
  const c = counts(res.rows);
  const L = [];
  L.push(`Decisions on trail ${topic} since policy v2, read from the mirror node at ${now_iso}. SAUCE marked at ${sauce_per_hbar_now} SAUCE per HBAR (pool quote for 1 HBAR now).`);
  L.push('');
  L.push(`**${c.decisions} decisions**: ${c.agree} agree with the band rule, ${c.override} override it (${c.override_executed} executed, ${c.override_refused} refused by the guard). Moves executed: ${c.executed}. By model: ${Object.entries(c.by_model).map(([m, x]) => `${m} ${x.decisions}${x.override ? ` (${x.override} override${x.override > 1 ? 's' : ''})` : ''}`).join(', ')}.`);
  L.push('');
  L.push('| Trail # | Time (UTC) | Model | Band rule | Agent | Override | Outcome | Tx | Fees (HBAR) | Move value (HBAR) | P&L now, agent (HBAR) | P&L now, band rule (HBAR) |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  const rows = res.rows; let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    const quiet = (x) => !x.override && !x.move && x.band.action === 'hold' && x.agent.action === 'hold' && x.status === 'hold';
    if (quiet(r)) {
      let j = i; const models = new Set();
      while (j < rows.length && quiet(rows[j])) { models.add(rows[j].model); j++; }
      const n = j - i;
      L.push(`| ${rows[i].seq}${n > 1 ? `–${rows[j - 1].seq}` : ''} | ${iso(rows[i].at)}${n > 1 ? ` – ${iso(rows[j - 1].at)}` : ''} | ${[...models].join(', ')} | hold | hold${n > 1 ? ` (${n}×)` : ''} | no | hold | – | 0 | 0 | 0 | 0 |`);
      i = j; continue;
    }
    const tx = r.move?.swap_tx ? `[swap](${hashscan(r.move.swap_tx)})` : '–';
    const val = r.move ? (r.move.from === 'HBAR' ? r.move.amount : r6(r.move.out)) : 0;
    L.push(`| ${r.seq} | ${iso(r.at)} | ${r.model}${r.model_version ? ` (${r.model_version})` : ''} | ${mv(r.band)} | ${mv(r.agent)}${r.decision ? ` (${r.decision})` : ''} | ${r.override ? '**yes**' : 'no'} | ${r.status}${r.guard !== 'pass' ? ` [${r.guard.join(',')}${r.fee_pct != null ? `: fees ${r.fee_pct}%` : ''}]` : ''} | ${tx} | ${r.fee_hbar ?? (r.move ? 'n/a' : 0)} | ${val} | ${sgn(r.pnl_agent?.mid)}${r.pnl_agent?.exit != null && r.move ? ` (exit ${sgn(r.pnl_agent.exit)})` : ''} | ${r.pnl_band == null ? 'n/a' : `${sgn(r.pnl_band.mid)}${r.pnl_band.exit != null && r.band.action === 'swap' ? ` (exit ${sgn(r.pnl_band.exit)})` : ''}`} |`);
    i++;
  }
  L.push('');
  const A = res.agent, B = res.band;
  L.push(`**Total, mark-to-market after fees**: agent ${sgn(A.mid)} HBAR (exit value ${sgn(A.exit)}; fees ${A.fees} over ${A.moves} move${A.moves === 1 ? '' : 's'}) vs band rule only ${sgn(B.mid)} HBAR (exit value ${sgn(B.exit)}; fees ${B.fees} over ${B.moves} move${B.moves === 1 ? '' : 's'}). Difference from the agent's own judgment: ${sgn(A.mid - B.mid)} HBAR at the marginal rate, ${sgn(A.exit - B.exit)} HBAR at exit value.${A.unknown + B.unknown ? ` (${A.unknown + B.unknown} leg(s) could not be priced and are left out.)` : ''}`);
  L.push('');
  L.push('Method: a move\'s P&L = value now of what the treasury received − what it gave − the network fees that move paid (read from the mirror node: the swap\'s and the repayment\'s `charged_tx_fee`). SAUCE is marked at the pool\'s marginal rate now and, more conservatively, at its exit value (what it would fetch sold now in one swap, pool fee and price impact included). The band-rule column uses the same executed move where the agent agreed, the option the band rule picked at that moment (decision-time quote and fee) where it would have swapped and the agent did not, and 0 where it would have held. Holds move nothing; every cycle also pays one HCS message (≈0.0008 USD) and, for a new risk signal, 0.01 HBAR, whichever rule decides. Limits: this is a thin testnet pool whose price a handful of swaps (ours included) can move, so read the sign and the method, not the size; the counterfactual is evaluated on the path that actually happened and does not re-simulate later decisions.');
  return L.join('\n');
}

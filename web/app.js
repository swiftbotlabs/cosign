// Cosign owner page. Every string from a record is rendered with textContent; reasons, messages and model
// names are untrusted model output. No innerHTML anywhere in this file.
'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const PUBLIC = params.get('view') === 'public';
  const ID_RE = /^p-[a-z0-9-]{1,40}$/;
  const HEDERA_ID = /^0\.0\.\d{1,12}$/;
  const TX_ID = /^0\.0\.\d{1,12}@\d{1,12}\.\d{1,9}$/;
  const SVGNS = 'http://www.w3.org/2000/svg';

  // ---------- small DOM helpers ----------
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function icon(name, cls) {
    const s = document.createElementNS(SVGNS, 'svg');
    s.setAttribute('aria-hidden', 'true');
    if (cls) s.setAttribute('class', cls);
    const u = document.createElementNS(SVGNS, 'use');
    u.setAttribute('href', '#i-' + name);
    s.appendChild(u);
    return s;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }

  // Untrusted text: drop control and bidi-override characters, make unusual spaces and hyphens plain, cap length.
  function clean(s, max = 400) {
    if (typeof s !== 'string') return '';
    let t = s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '')
      .replace(/[   ]/g, ' ')
      .replace(/[‐‑]/g, '-')
      .replace(/\s+/g, ' ').trim();
    if (t.length > max) t = t.slice(0, max - 1) + '…';
    return t;
  }
  const num = (x) => typeof x === 'number' && Number.isFinite(x);

  // ---------- number formatting ----------
  function fmt(x, opts = {}) {
    if (!num(x)) return '—';
    const ax = Math.abs(x);
    let digits = opts.digits;
    if (digits === undefined) digits = ax >= 100 ? 2 : ax >= 1 ? 4 : ax >= 0.01 ? 5 : 6;
    return x.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: opts.min || 0 });
  }
  // "about" amounts in the headline: short and readable
  function short(x) {
    if (!num(x)) return '—';
    const ax = Math.abs(x);
    if (ax >= 1) return x.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return x.toLocaleString('en-US', { maximumSignificantDigits: 4 });
  }
  const pct = (x, d = 1) => (num(x) ? (x * 100).toFixed(d) + '%' : '—');
  function signedPct(x, d = 2) {
    if (!num(x)) return '—';
    const v = (x * 100).toFixed(d);
    return (x > 0 ? '+' : x < 0 ? '−' : '') + v.replace('-', '') + '%';
  }
  function timeUTC(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '—';
    const d = new Date(t);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} UTC`;
  }
  function dateUTC(iso) {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }
  const TOKEN = (s) => (s === 'HBAR' || s === 'SAUCE' ? s : clean(String(s || '?'), 12));

  // ---------- status ----------
  const STATUS = {
    awaiting_owner: { label: 'Waiting for you', tone: 'wait' },
    refused_by_guard: { label: 'Refused by policy', tone: 'bad' },
    executed: { label: 'Executed', tone: 'ok' },
    rejected_by_owner: { label: 'Rejected by you', tone: 'neutral' },
    hold: { label: 'Hold: no move', tone: 'neutral' },
    not_scheduled: { label: 'Passed, not scheduled (cap)', tone: 'neutral' },
    expired: { label: 'Expired: not co-signed in time', tone: 'neutral' },
    withdrawn: { label: 'Withdrawn', tone: 'neutral' },
    approved: { label: 'Co-signed', tone: 'ok' },
    paused: { label: 'Paused', tone: 'bad' },
    executed_autonomous: { label: 'Executed by the agent alone (tier)', tone: 'ok' },
    autonomous_pending: { label: 'Running on the agent key', tone: 'wait' },
    autonomous_failed: { label: 'Autonomous move failed', tone: 'bad' },
  };
  const isExec = (r) => (r.status === 'executed' && r.schedule && num(r.schedule.actual_out)) || (r.status === 'executed_autonomous' && r.autonomous && num(r.autonomous.actual_out));
  const actualOut = (r) => (r.status === 'executed_autonomous' ? r.autonomous.actual_out : r.schedule.actual_out);

  // ---------- derived numbers ----------
  function derive(r) {
    const p = r.proposal || {};
    const q = r.live_quote || {};
    const m = r.market || {};
    const t = r.treasury || {};
    const L = (r.policy && r.policy.limits) || {};
    const rate = num(m.sauce_per_hbar) && m.sauce_per_hbar > 0 ? m.sauce_per_hbar : null;
    const exec = isExec(r);
    const received = exec ? actualOut(r) : q.out;
    const d = { p, q, rate, L, exec };
    d.quoteDiff = num(p.expected_out) && num(q.out) && q.out > 0 ? (p.expected_out - q.out) / q.out : null;
    d.minOut = num(q.out) && num(p.max_slippage) ? q.out * (1 - p.max_slippage) : null;
    d.hbar0 = num(t.hbar) ? t.hbar : null;
    d.sauce0 = num(t.sauce) ? t.sauce : null;
    if (p.action === 'swap' && num(p.amount) && num(received) && d.hbar0 !== null && d.sauce0 !== null) {
      if (p.from === 'HBAR') { d.hbar1 = d.hbar0 - p.amount; d.sauce1 = d.sauce0 + received; }
      else if (p.from === 'SAUCE') { d.hbar1 = d.hbar0 + received; d.sauce1 = d.sauce0 - p.amount; }
    }
    const share = (h, s) => { if (!rate || !num(h) || !num(s)) return null; const sv = s / rate; return h + sv > 0 ? sv / (h + sv) : 0; };
    d.share0 = share(d.hbar0, d.sauce0);
    d.share1 = share(d.hbar1, d.sauce1);
    const tg = r.policy && r.policy.target;
    d.target = tg && num(tg.sauce_share) ? tg.sauce_share : null;
    d.band = tg && Array.isArray(tg.band) && num(tg.band[0]) && num(tg.band[1]) ? tg.band : null;
    return d;
  }

  function headline(r) {
    const p = r.proposal || {};
    if (p.action === 'hold') return 'Hold: no move proposed';
    if (p.action !== 'swap') return 'Unrecognised proposal';
    const q = r.live_quote || {};
    const out = isExec(r) ? actualOut(r) : q.out;
    const verb = isExec(r) ? 'Swapped' : 'Swap';
    const about = isExec(r) ? '' : 'about ';
    return `${verb} ${short(p.amount)} ${TOKEN(p.from)} for ${about}${short(out)} ${TOKEN(p.to)}`;
  }

  // ---------- render ----------
  function renderHead(r) {
    const st = (PUBLIC && r.status === 'awaiting_owner') ? { label: 'Waiting for the owner', tone: 'wait' } : STATUS[r.status] || { label: clean(String(r.status || 'unknown'), 32), tone: 'neutral' };
    const chip = $('chip');
    clear(chip);
    chip.className = 'chip chip-' + st.tone;
    chip.appendChild(el('span', 'dot'));
    chip.appendChild(document.createTextNode(st.label));
    $('pid').textContent = r.id;
    $('headline').textContent = headline(r);
    const when = r.created_at ? `Proposed ${dateUTC(r.created_at)}, ${timeUTC(r.created_at)}` : '';
    const pair = r.proposal && r.proposal.action === 'swap' ? ' on SaucerSwap V2, pool fee 0.30%' : '';
    $('sub').textContent = when + pair + '.';
    document.title = `${st.label}: ${headline(r)} · Cosign`;
    const v = $('verdict');
    clear(v);
    const viol = r.guard && Array.isArray(r.guard.violations) ? r.guard.violations : [];
    const nRules = r.policy && Array.isArray(r.policy.rules) ? r.policy.rules.length : 0;
    const rc = isExec(r) && (r.status === 'executed_autonomous' ? r.autonomous.reconciliation : r.schedule.reconciliation);
    if (rc && typeof rc === 'object' && num(rc.actual) && num(rc.expected)) {
      v.className = 'verdict ' + (rc.ok === false ? 'verdict-bad' : 'verdict-ok');
      v.appendChild(icon(rc.ok === false ? 'cross' : 'check'));
      v.appendChild(el('span', null, `Reconciled: got ${fmt(rc.actual, { digits: 6 })} vs ${fmt(rc.expected, { digits: 6 })} quoted` +
        (num(rc.deviation_pct) ? ` (${rc.deviation_pct.toFixed(3)}% off)` : '') + (rc.ok === false ? '. Agent paused.' : '.')));
    } else if (r.guard && r.guard.ok === true && !viol.length) {
      v.className = 'verdict verdict-ok';
      v.appendChild(icon('check'));
      v.appendChild(el('span', null, `Policy guard: all ${nRules} rules pass.`));
    } else if (viol.length) {
      v.className = 'verdict verdict-bad';
      v.appendChild(icon('cross'));
      const t = el('span');
      const first = viol[0] || {};
      t.appendChild(el('strong', 'mono', clean(String(first.rule || '?'), 8)));
      t.appendChild(document.createTextNode(' ' + clean(String(first.msg || 'failed'), 200) + (viol.length > 1 ? ` (and ${viol.length - 1} more)` : '')));
      v.appendChild(t);
    } else { v.className = 'verdict'; }
    v.hidden = !v.firstChild;
  }

  // policy v2 records: what the plain band rule would do, what the model chose, the signals it named, the route and the fee share
  const SIG_LABEL = { band: 'band', trend: 'pool trend', volatility: 'volatility', hbar_usd: 'HBAR/USD', impact: 'price impact', fees: 'fees', headlines: 'headlines', risk_agent: 'risk agent', allowance: 'allowance' };
  const DEC_LABEL = { rebalance_full: 'full rebalance', rebalance_partial: 'partial rebalance', preemptive: 'pre-emptive move', hold: 'hold', hold_out_of_band: 'hold, out of band' };
  function renderJudge(r) {
    const sec = $('judge');
    const v2 = r.v2 && typeof r.v2 === 'object' ? r.v2 : null;
    sec.hidden = !v2;
    if (!v2) return;
    const p = r.proposal || {};
    const move = (amount, from) => (from === 'HBAR' ? `Buy SAUCE with ${short(amount)} HBAR` : `Sell ${short(amount)} ${TOKEN(from)}`);
    const mine = p.action === 'swap' ? move(p.amount, p.from) : 'Hold';
    const bm = /^([0-9.]+) (HBAR|SAUCE)->(HBAR|SAUCE)$/.exec(String(v2.band_rule || ''));
    const band = bm ? move(Number(bm[1]), bm[2]) : 'Hold';
    const vs = $('judge-vs'); clear(vs);
    const card = (k, v, cls) => { const c = el('div', 'judge-card ' + (cls || '')); c.appendChild(el('span', 'judge-k', k)); c.appendChild(el('span', 'judge-v', v)); vs.appendChild(c); };
    card('Plain band rule', band);
    card('Agent chose' + (DEC_LABEL[p.decision] ? ` · ${DEC_LABEL[p.decision]}` : ''), mine, 'judge-model' + (v2.override ? ' judge-differs' : ''));
    $('judge-tally').textContent = v2.override ? 'Override of the band rule' : 'Same as the band rule';
    const dr = $('judge-drivers'); clear(dr);
    for (const s of (Array.isArray(p.signals_used) ? p.signals_used : []).slice(0, 8)) dr.appendChild(el('span', 'drv', SIG_LABEL[s] || clean(String(s), 16)));
    const dl = $('judge-kv'); clear(dl);
    const g = v2.sig || {};
    const sp = (x) => (num(x) ? `${x > 0 ? '+' : ''}${x.toFixed(2)}%` : 'no signal');
    kvRow(dl, 'SAUCE vs HBAR, 24 h', sp(g.t24), { note: num(g.t6) ? `6 h ${sp(g.t6)} · from the pool's own swaps` : "from the pool's own swaps" });
    kvRow(dl, 'Volatility, 24 h', num(g.vol) ? `${g.vol.toFixed(2)}%` : 'no signal');
    kvRow(dl, 'HBAR/USD, 24 h', sp(g.hbar24), { note: "network exchange-rate file" });
    if (g.news) kvRow(dl, 'Headlines', clean(String(g.news), 12).replace('-/', ' negative / ').replace('+', ' positive'), { text: true });
    if (r.risk && r.risk.ok) kvRow(dl, 'Risk agent', `${clean(String(r.risk.regime), 16)} · ${num(r.risk.score) ? r.risk.score : '?'}/100`, { note: `signed signal #${num(r.risk.seq) ? r.risk.seq : '?'}${r.risk_payment ? ', paid 0.01 HBAR' : ''}`, noteCls: 'ok' });
    else kvRow(dl, 'Risk agent', 'no signal', { text: true });
    const route = r.guard && r.guard.route;
    if (route) kvRow(dl, 'Path', route === 'autonomous' ? 'Agent key alone, within the allowance' : "Owner's co-sign", { text: true, note: r.guard.route_why ? clean(String(r.guard.route_why), 120) : '' });
    if (r.guard && num(r.guard.fee_share)) kvRow(dl, 'Network fees', `${fmt(r.guard.fee_hbar, { digits: 4 })} HBAR`, { note: `${(r.guard.fee_share * 100).toFixed(1)}% of the move · limit ${pct(r.policy && r.policy.limits && r.policy.limits.max_fee_share, 0)}`, noteCls: r.guard.fee_share <= ((r.policy && r.policy.limits && r.policy.limits.max_fee_share) || 0) ? 'ok' : 'bad' });
  }

  function renderWhy(r) {
    const ol = $('reasons');
    clear(ol);
    const reasons = Array.isArray(r.proposal && r.proposal.reasons) ? r.proposal.reasons.slice(0, 5) : [];
    if (!reasons.length) ol.appendChild(el('li', 'empty', 'The model gave no reasons.'));
    for (const s of reasons) ol.appendChild(el('li', null, clean(s, 400) || '(empty reason)'));
    const line = $('model-line');
    clear(line);
    line.appendChild(document.createTextNode('Proposed by '));
    line.appendChild(el('code', 'mono', clean(String(r.model || 'unknown model'), 60)));
    line.appendChild(document.createTextNode('. Model text is shown as written; the checks below are plain code.'));
  }

  const RULE_NOTE = {
    R8: 'Enforced by the network: the treasury key is 2 of 2.',
  };

  function renderPolicy(r) {
    const rules = (r.policy && Array.isArray(r.policy.rules)) ? r.policy.rules : [];
    const viol = (r.guard && Array.isArray(r.guard.violations)) ? r.guard.violations : [];
    const cited = new Set(Array.isArray(r.proposal && r.proposal.policy_rules_cited) ? r.proposal.policy_rules_cited.map(String) : []);
    const isHold = r.proposal && r.proposal.action === 'hold';
    const ul = $('rules');
    clear(ul);
    let passed = 0, failed = 0;
    const ruleIds = new Set();
    for (const rule of rules.slice(0, 20)) {
      const id = clean(String(rule.id || ''), 6);
      ruleIds.add(id);
      const fails = viol.filter((v) => v && v.rule === id);
      const na = isHold && id !== 'R8';
      const state = fails.length ? 'fail' : na ? 'na' : 'pass';
      if (state === 'fail') failed++; else if (state === 'pass') passed++;
      const li = el('li', 'rule rule-' + state);
      const mark = el('span', 'mark');
      mark.appendChild(icon(state === 'fail' ? 'cross' : 'check'));
      mark.appendChild(el('span', 'sr', state === 'fail' ? 'Fails' : state === 'na' ? 'Not applicable' : 'Passes'));
      li.appendChild(mark);
      li.appendChild(el('span', 'rule-id mono', id));
      const body = el('div', 'rule-body');
      const txt = el('p', 'rule-text', clean(String(rule.text || ''), 240));
      if (cited.has(id)) { txt.appendChild(document.createTextNode(' ')); txt.appendChild(el('span', 'tag', 'cited')); }
      body.appendChild(txt);
      for (const v of fails) body.appendChild(el('p', 'rule-msg', clean(String(v.msg || 'failed'), 240)));
      if (!fails.length && RULE_NOTE[id]) body.appendChild(el('p', 'rule-note', RULE_NOTE[id]));
      li.appendChild(body);
      ul.appendChild(li);
    }
    // violations that are not one of the nine rules (schema, policy hash, unknown)
    const extra = viol.filter((v) => v && !ruleIds.has(v.rule));
    const ex = $('extra-fails');
    clear(ex);
    ex.hidden = !extra.length;
    for (const v of extra.slice(0, 10)) {
      const li = el('li', 'rule rule-fail');
      const mark = el('span', 'mark'); mark.appendChild(icon('cross')); li.appendChild(mark);
      li.appendChild(el('span', 'rule-id mono', clean(String(v.rule || '?'), 8)));
      const body = el('div', 'rule-body');
      body.appendChild(el('p', 'rule-text', v.rule === 'SCHEMA' ? 'The proposal must have the exact fields and types.' : v.rule === 'POLICY' ? 'The proposal must cite the policy in force.' : 'Other check'));
      body.appendChild(el('p', 'rule-msg', clean(String(v.msg || 'failed'), 240)));
      li.appendChild(body);
      ex.appendChild(li);
      failed++;
    }
    const tally = $('tally');
    tally.textContent = failed ? `${failed} failed, ${passed} passed` : `${passed} of ${rules.length} pass`;
    tally.className = 'tally ' + (failed ? 'tally-bad' : 'tally-ok');

    const full = r.policy && typeof r.policy.hash === 'string' && /^[0-9a-f]{64}$/.test(r.policy.hash) ? r.policy.hash : '';
    const h = $('hash');
    h.textContent = full ? `${full.slice(0, 8)}…${full.slice(-6)}` : 'missing';
    h.title = full;
    const match = $('hash-match');
    const ph = r.proposal && r.proposal.policy_hash;
    if (full && ph === full) { match.textContent = 'matches'; match.className = 'hash-match ok'; match.title = 'The proposal cites this exact policy hash'; }
    else { match.textContent = 'proposal cites another hash'; match.className = 'hash-match bad'; }
    const btn = $('copy-hash');
    btn.disabled = !full;
    btn.onclick = async () => {
      let ok = false;
      try { await navigator.clipboard.writeText(full); ok = true; } catch { ok = false; }
      $('copy-label').textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(() => { $('copy-label').textContent = 'Copy'; }, 1600);
    };
  }

  function kvRow(dl, label, value, opts = {}) {
    const row = el('div', 'kv-row' + (opts.cls ? ' ' + opts.cls : ''));
    row.appendChild(el('dt', null, label));
    const dd = el('dd', opts.text ? 'txt' : 'mono');
    if (value instanceof Node) dd.appendChild(value); else dd.textContent = value;
    if (opts.note) dd.appendChild(el('span', 'kv-note ' + (opts.noteCls || ''), opts.note));
    row.appendChild(dd);
    dl.appendChild(row);
  }

  function renderNumbers(r, d) {
    const sec = $('numbers');
    const isSwap = d.p.action === 'swap';
    sec.hidden = !isSwap;
    if (!isSwap) return;
    const to = TOKEN(d.p.to);
    const dl = $('kv');
    clear(dl);
    const tol = num(d.L.quote_tolerance) ? d.L.quote_tolerance : null;
    kvRow(dl, 'Live quote', `${fmt(d.q.out, { digits: 6 })} ${to}`);
    const inTol = d.quoteDiff !== null && tol !== null ? Math.abs(d.quoteDiff) <= tol : null;
    kvRow(dl, "Model's expected out", `${fmt(d.p.expected_out, { digits: 6 })} ${to}`, {
      note: d.quoteDiff === null ? '' : `${signedPct(d.quoteDiff)} vs quote${tol !== null ? (inTol ? ', within ' : ', outside ') + pct(tol, 1) : ''}`,
      noteCls: inTol === false ? 'bad' : 'ok',
    });
    kvRow(dl, 'Max slippage', pct(d.p.max_slippage, 1), { note: num(d.L.max_slippage) ? `limit ${pct(d.L.max_slippage, 0)}` : '' });
    kvRow(dl, 'Minimum received', `${fmt(d.minOut, { digits: 6 })} ${to}`, { cls: 'kv-strong' });
    if (d.rate) kvRow(dl, 'Pool rate', `${fmt(d.rate, { digits: 4 })} SAUCE per HBAR`);
    // newer records: the options code computed (each with its own live quote), the dress rehearsal, and the gas the treasury pays
    const opts = r.options && Array.isArray(r.options.options) ? r.options.options : null;
    const chosen = opts && typeof r.chosen_option === 'string' ? opts.find((o) => o && o.id === r.chosen_option) : null;
    if (opts && opts.length) {
      const passing = opts.filter((o) => o && o.precheck === 'pass').length;
      kvRow(dl, 'Option chosen', chosen ? clean(chosen.id, 20) : 'not one of the quoted options', {
        note: `${opts.length} quoted in code, ${passing} pass the pre-check`, noteCls: chosen ? 'ok' : 'bad',
      });
    }
    const sim = r.simulation;
    if (sim && typeof sim === 'object') {
      kvRow(dl, r.guard && r.guard.route === 'autonomous' ? 'Simulated from the agent' : 'Simulated from the treasury', sim.ok && num(sim.out) ? `${fmt(sim.out, { digits: 6 })} ${to}` : 'failed', {
        note: sim.ok ? 'read-only dress rehearsal of this exact swap' : clean(String(sim.error || ''), 120), noteCls: sim.ok ? 'ok' : 'bad',
      });
    }
    if (chosen && num(chosen.network_fee_hbar_max)) kvRow(dl, 'Network fee, at most', `${fmt(chosen.network_fee_hbar_max, { digits: 4 })} HBAR`, { note: 'gas, paid by the treasury' });

    $('after-h').textContent = 'After swap, before fees';
    const tb = $('tt-body');
    clear(tb);
    const row = (label, a, b, cls) => {
      const tr = el('tr', cls);
      tr.appendChild(el('th', null, label)).setAttribute('scope', 'row');
      tr.appendChild(el('td', 'mono', a));
      const arrow = el('td', 'arrow', '→'); arrow.setAttribute('aria-hidden', 'true');
      tr.appendChild(arrow);
      tr.appendChild(el('td', 'mono strong', b));
      tb.appendChild(tr);
    };
    row('HBAR', fmt(d.hbar0, { digits: 6 }), fmt(d.hbar1, { digits: 6 }));
    row('SAUCE', fmt(d.sauce0, { digits: 6 }), fmt(d.sauce1, { digits: 6 }));
    row('SAUCE share', pct(d.share0, 1), pct(d.share1, 1));
    renderBand(d);
  }

  // Share bar: 0-40% scale, target band shaded, target tick, before and after markers.
  function renderBand(d) {
    const box = $('band');
    clear(box);
    if (!d.band || d.share0 === null) { box.hidden = true; return; }
    box.hidden = false;
    const MAX = Math.max(0.4, Math.min(1, Math.max(d.share0 || 0, d.share1 || 0) + 0.05));
    const x = (v) => Math.max(0, Math.min(100, (v / MAX) * 100));
    box.setAttribute('aria-label', `SAUCE share ${pct(d.share0)} now, ${pct(d.share1)} after; target band ${pct(d.band[0], 0)} to ${pct(d.band[1], 0)}`);
    const track = el('div', 'band-track');
    const zone = el('div', 'band-zone');
    zone.style.left = x(d.band[0]) + '%';
    zone.style.width = (x(d.band[1]) - x(d.band[0])) + '%';
    track.appendChild(zone);
    if (d.target !== null) { const t = el('div', 'band-target'); t.style.left = x(d.target) + '%'; track.appendChild(t); }
    const inBand = (v) => v !== null && v >= d.band[0] && v <= d.band[1];
    if (d.share1 !== null && d.share1 !== undefined) {
      const span = el('div', 'band-move');
      const a = x(Math.min(d.share0, d.share1)), b = x(Math.max(d.share0, d.share1));
      span.style.left = a + '%'; span.style.width = (b - a) + '%';
      track.appendChild(span);
    }
    const m0 = el('div', 'band-dot band-now'); m0.style.left = x(d.share0) + '%'; track.appendChild(m0);
    if (d.share1 !== null && d.share1 !== undefined) {
      const m1 = el('div', 'band-dot band-after ' + (inBand(d.share1) ? 'in' : 'out')); m1.style.left = x(d.share1) + '%'; track.appendChild(m1);
    }
    box.appendChild(track);
    const scale = el('div', 'band-scale');
    const mk = (v, txt, cls) => { const s = el('span', cls, txt); s.style.left = x(v) + '%'; scale.appendChild(s); };
    mk(0, '0%', 'edge-l');
    mk(d.band[0], pct(d.band[0], 0));
    mk(d.band[1], pct(d.band[1], 0));
    mk(MAX, pct(MAX, 0), 'edge-r');
    box.appendChild(scale);
    const legend = el('p', 'band-legend');
    const lg = (cls, txt) => { const i = el('span', 'lg'); i.appendChild(el('span', 'lg-dot ' + cls)); i.appendChild(document.createTextNode(txt)); legend.appendChild(i); };
    lg('band-now', 'now');
    if (d.share1 !== null && d.share1 !== undefined) lg('band-after ' + (inBand(d.share1) ? 'in' : 'out'), inBand(d.share1) ? 'after, inside the band' : 'after, outside the band');
    lg('zone', `target ${d.target !== null ? pct(d.target, 0) : ''}, band ${pct(d.band[0], 0)}–${pct(d.band[1], 0)}`);
    box.appendChild(legend);
  }

  function networkOf(r) {
    const h = r.schedule && typeof r.schedule.hashscan === 'string' ? r.schedule.hashscan : '';
    const m = h.match(/^https:\/\/hashscan\.io\/(testnet|mainnet|previewnet)\//);
    return m ? m[1] : (r.network === 'mainnet' ? 'mainnet' : 'testnet');
  }
  function extLink(href, text) {
    const a = el('a', 'ext');
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.appendChild(document.createTextNode(text));
    a.appendChild(icon('out'));
    return a;
  }

  function renderRecon(r, d) {
    const sec = $('recon');
    const s = r.schedule;
    const auto = r.status === 'executed_autonomous' && r.autonomous && typeof r.autonomous === 'object' ? r.autonomous : null;
    const show = (r.status === 'executed' && s && typeof s === 'object') || !!auto;
    sec.hidden = !show;
    if (!show) return;
    const dl = $('recon-kv');
    clear(dl);
    const rc = (auto ? auto.reconciliation : s.reconciliation) || {};
    const to = TOKEN(d.p.to);
    kvRow(dl, 'Expected', `${fmt(rc.expected, { digits: 6 })} ${to}`);
    kvRow(dl, 'Actual', `${fmt(rc.actual, { digits: 6 })} ${to}`, { cls: 'kv-strong' });
    kvRow(dl, 'Deviation', num(rc.deviation_pct) ? `${rc.deviation_pct.toFixed(3)}%` : '—', {
      note: rc.ok === true ? 'within tolerance' : rc.ok === false ? 'outside tolerance: agent paused' : '',
      noteCls: rc.ok === false ? 'bad' : 'ok',
    });
    const ex = auto ? auto.executed_at : s.executed_at;
    if (ex) kvRow(dl, 'Executed', `${dateUTC(ex)}, ${timeUTC(ex)}`);
    const links = $('recon-links');
    clear(links);
    const net = networkOf(r);
    if (auto) {
      if (num(auto.allowance_left_hbar)) kvRow(dl, 'Allowance left', `${fmt(auto.allowance_left_hbar, { digits: 4 })} HBAR`, { note: 'on the ledger; the network refuses more' });
      if (typeof auto.swap_tx === 'string' && TX_ID.test(auto.swap_tx)) links.appendChild(extLink(`https://hashscan.io/${net}/transaction/${auto.swap_tx}`, 'Agent swap on HashScan'));
      if (typeof auto.reimburse_tx === 'string' && TX_ID.test(auto.reimburse_tx)) links.appendChild(extLink(`https://hashscan.io/${net}/transaction/${auto.reimburse_tx}`, 'Approved repayment on HashScan'));
      return;
    }
    if (typeof s.id === 'string' && HEDERA_ID.test(s.id)) links.appendChild(extLink(`https://hashscan.io/${net}/schedule/${s.id}`, `Schedule ${s.id} on HashScan`));
    if (typeof s.tx === 'string' && TX_ID.test(s.tx)) links.appendChild(extLink(`https://hashscan.io/${net}/transaction/${s.tx}`, 'Transaction on HashScan'));
  }

  const TRAIL_LABEL = {
    policy: 'Policy hash published', proposal: 'Proposal recorded', schedule: 'Swap scheduled, agent signed',
    approval: 'Owner co-signed', reject: 'Owner rejected', rejection: 'Owner rejected', execution: 'Swap executed',
    reconciliation: 'Reconciled against the mirror node', pause: 'Agent paused', refusal: 'Guard refused',
    scheduled: 'Swap scheduled, agent signed', refused: 'Guard refused', hold: 'Hold recorded', expired: 'Not co-signed in time: withdrawn',
    identity: 'Agent identity published', override: 'Model overrode the band rule', autonomous: 'Agent swapped alone, repaid from the allowance',
    allowance: 'Allowance granted (both keys)', 'risk-agent': 'Risk agent registered',
  };

  function renderTrail(r) {
    const ol = $('trail');
    clear(ol);
    const items = Array.isArray(r.trail) ? r.trail.slice(0, 50) : [];
    const topicId = [r.topic_id, r.trail_topic, r.topic].find((t) => typeof t === 'string' && HEDERA_ID.test(t));
    const top = $('topic');
    clear(top);
    if (topicId) top.appendChild(extLink(`https://hashscan.io/${networkOf(r)}/topic/${topicId}`, `Topic ${topicId}`));
    if (!items.length) {
      const msg = r.status === 'refused_by_guard'
        ? 'Nothing was written on-chain: the refusal stayed with the agent.'
        : 'No topic messages yet. The proposal is posted when the agent schedules it.';
      ol.appendChild(el('li', 'trail-empty', msg));
      return;
    }
    for (const m of items) {
      const type = clean(String(m.type || 'message'), 24);
      const li = el('li', 'step');
      li.appendChild(el('span', 'step-dot'));
      const body = el('div', 'step-body');
      body.appendChild(el('span', 'step-title', TRAIL_LABEL[type] || type));
      const meta = el('span', 'step-meta mono');
      meta.textContent = `${type} · ${timeUTC(m.at)}${num(m.seq) ? ' · seq ' + m.seq : ''}`;
      body.appendChild(meta);
      li.appendChild(body);
      ol.appendChild(li);
    }
  }

  let current = null;
  function renderDecide(r) {
    // defence in depth: never offer Approve unless the guard verdict on the record is a clean pass
    const guardOk = !!(r.guard && r.guard.ok === true && Array.isArray(r.guard.violations) && r.guard.violations.length === 0);
    const awaiting = r.status === 'awaiting_owner' && guardOk;
    const refused = r.status === 'refused_by_guard' || (r.status === 'awaiting_owner' && !guardOk);
    $('refused-line').hidden = !refused;
    $('refused-line').textContent = r.status === 'refused_by_guard' ? 'The guard refused this; nothing was scheduled.' : 'The guard did not pass this, so it cannot be approved here.';
    $('owner-only').hidden = !(PUBLIC && awaiting);
    $('actions').hidden = !(awaiting && !PUBLIC);
    // rejected by the owner, or not co-signed in time: the agent deleted the schedule (ScheduleDelete, admin key); nothing moved
    const gone = ['rejected_by_owner', 'expired', 'withdrawn'].includes(r.status);
    $('withdrawn').hidden = !gone;
    if (gone) {
      const s = r.schedule && typeof r.schedule === 'object' ? r.schedule : {};
      const sid = typeof s.id === 'string' && HEDERA_ID.test(s.id) ? s.id : null;
      $('withdrawn-text').textContent = (r.status === 'rejected_by_owner' ? 'You rejected this. ' : 'Not co-signed in time. ')
        + `The agent deleted ${sid ? 'schedule ' + sid : 'the schedule'} with its admin key; it can never execute and no funds moved.`;
      const links = $('withdrawn-links');
      clear(links);
      const net = networkOf(r);
      if (sid) links.appendChild(extLink(`https://hashscan.io/${net}/schedule/${sid}`, `Schedule ${sid} on HashScan`));
      const dtx = s.deleted && typeof s.deleted.tx === 'string' && TX_ID.test(s.deleted.tx) ? s.deleted.tx : null;
      if (dtx) links.appendChild(extLink(`https://hashscan.io/${net}/transaction/${dtx}`, 'ScheduleDelete on HashScan'));
    }
    const res = $('result');
    res.hidden = true; res.textContent = ''; res.className = 'result';
    $('decide').hidden = !(awaiting || refused || gone);
    document.body.classList.toggle('has-actions', awaiting && !PUBLIC);
  }

  function render(r) {
    current = r;
    const d = derive(r);
    renderHead(r);
    renderJudge(r);
    renderWhy(r);
    renderPolicy(r);
    renderNumbers(r, d);
    renderRecon(r, d);
    renderTrail(r);
    renderDecide(r);
    $('view').hidden = false;
  }

  // ---------- actions ----------
  function showResult(text, tone) {
    const res = $('result');
    res.hidden = false;
    res.className = 'result result-' + tone;
    res.textContent = text;
  }

  function fillConfirm(r) {
    const d = derive(r);
    const dl = $('c-kv');
    clear(dl);
    const s = r.schedule && typeof r.schedule.id === 'string' && HEDERA_ID.test(r.schedule.id) ? r.schedule.id : 'not created yet';
    kvRow(dl, 'Scheduled transaction', s, { text: !HEDERA_ID.test(s) });
    kvRow(dl, 'You send', `${fmt(d.p.amount, { digits: 6 })} ${TOKEN(d.p.from)}`);
    kvRow(dl, 'You receive at least', `${fmt(d.minOut, { digits: 6 })} ${TOKEN(d.p.to)}`, { cls: 'kv-strong' });
    kvRow(dl, 'Quoted', `${fmt(d.q.out, { digits: 6 })} ${TOKEN(d.p.to)}`);
    kvRow(dl, 'Route', 'SaucerSwap V2, fee 0.30%', { text: true });
    kvRow(dl, 'Policy', r.policy && r.policy.hash ? `${String(r.policy.hash).slice(0, 8)}…${String(r.policy.hash).slice(-6)}` : '—');
    kvRow(dl, 'Signature', 'Your key, 2nd of 2', { text: true });
  }

  async function post(action) {
    const r = current;
    if (!r || PUBLIC) return;
    const btns = [$('btn-approve'), $('btn-reject')];
    btns.forEach((b) => { b.disabled = true; });
    showResult(action === 'approve' ? 'Sending your co-signature…' : 'Sending your rejection…', 'pending');
    try {
      const p = r.proposal || {};
      const res = await fetch(`/api/proposals/${encodeURIComponent(r.id)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'approve' ? { amount: p.amount, expected_out: p.expected_out, policy_hash: p.policy_hash } : {}),
        credentials: 'same-origin',
      });
      let data = {};
      try { data = await res.json(); } catch { data = {}; }
      if (res.ok) {
        // the server answers after the agent has co-signed, read the result back from the ledger and reconciled it:
        // show the updated record (executed + reconciliation + trail), scrolled to the top
        showResult(action === 'approve' ? 'Co-signed. Reading the result back from the ledger…' : 'Rejected. Nothing will move.', 'ok');
        await show(r.id);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        const msg = clean(typeof data.error === 'string' ? data.error : `request failed (${res.status})`, 160);
        showResult(`Not sent: ${msg}. Nothing was signed.`, 'bad');
      }
    } catch {
      showResult('Not sent: the server did not answer. Nothing was signed.', 'bad');
    } finally {
      btns.forEach((b) => { b.disabled = false; });
    }
  }

  function wireActions() {
    const dlg = $('confirm');
    const rdlg = $('confirm-reject');
    $('btn-approve').addEventListener('click', () => {
      if (!current) return;
      fillConfirm(current);
      if (typeof dlg.showModal === 'function') dlg.showModal(); else if (confirm('Co-sign this swap?')) post('approve');
    });
    dlg.addEventListener('close', () => { if (dlg.returnValue === 'sign') post('approve'); dlg.returnValue = ''; });
    $('btn-reject').addEventListener('click', () => {
      if (typeof rdlg.showModal === 'function') rdlg.showModal(); else if (confirm('Reject this proposal?')) post('reject');
    });
    rdlg.addEventListener('close', () => { if (rdlg.returnValue === 'reject') post('reject'); rdlg.returnValue = ''; });
  }

  // ---------- load ----------
  function fatal(text) {
    $('loading').hidden = true;
    const f = $('fatal');
    f.hidden = false;
    f.textContent = text;
    $('main').setAttribute('aria-busy', 'false');
  }

  async function getJSON(url) {
    const res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!res.ok) throw Object.assign(new Error('http ' + res.status), { status: res.status });
    return res.json();
  }

  const STATUS_SHORT = { awaiting_owner: 'waiting', refused_by_guard: 'refused', executed: 'executed', hold: 'hold', not_scheduled: 'not scheduled', expired: 'expired', rejected_by_owner: 'rejected', withdrawn: 'withdrawn' };

  // the agent's on-chain identity (HCS-14 UAID; the HCS-11 profile topic once registered)
  async function loadIdentity() {
    try {
      const id = await getJSON('/api/identity');
      if (!id || typeof id.uaid !== 'string' || !/^uaid:aid:[1-9A-HJ-NP-Za-km-z]{20,80};[a-z0-9=;:.]{1,120}$/i.test(id.uaid)) return;
      $('ident-uaid').textContent = id.uaid;
      const links = $('ident-links');
      clear(links);
      const net = id.network === 'mainnet' ? 'mainnet' : 'testnet';
      if (typeof id.account === 'string' && HEDERA_ID.test(id.account)) links.appendChild(extLink(`https://hashscan.io/${net}/account/${id.account}`, `Agent ${id.account}`));
      if (typeof id.profile_topic === 'string' && HEDERA_ID.test(id.profile_topic)) links.appendChild(extLink(`https://hashscan.io/${net}/topic/${id.profile_topic}`, `HCS-11 profile ${id.profile_topic}`));
      else links.appendChild(el('span', null, 'profile not published yet'));
      $('ident').hidden = false;
    } catch { /* identity is optional */ }
  }

  async function load() {
    wireActions();
    loadIdentity();
    let list;
    try { list = await getJSON('/api/proposals'); } catch { return fatal('Could not reach the Cosign server. Check that it is running, then reload.'); }
    const items = Array.isArray(list && list.proposals) ? list.proposals.filter((x) => x && typeof x.id === 'string' && ID_RE.test(x.id)) : [];
    if (!items.length) return fatal('No proposals yet. When the agent proposes a move, it appears here.');
    const want = params.get('id');
    const pick = want && ID_RE.test(want) && items.some((x) => x.id === want) ? want : items[0].id;
    if (items.length > 1) {
      const sel = $('picker');
      clear(sel);
      for (const x of items.slice(0, 100)) {
        const o = el('option', null, `${timeUTC(x.created_at).slice(0, 5)} · ${STATUS_SHORT[x.status] || clean(String(x.status || ''), 16)} · ${x.id.slice(0, 22)}`);
        o.value = x.id;
        if (x.id === pick) o.selected = true;
        sel.appendChild(o);
      }
      $('picker-wrap').hidden = false;
      sel.addEventListener('change', () => {
        const u = new URL(location.href);
        u.searchParams.set('id', sel.value);
        history.replaceState(null, '', u);
        show(sel.value);
      });
    }
    await show(pick);
  }

  async function show(id) {
    try {
      const r = await getJSON(`/api/proposals/${encodeURIComponent(id)}`);
      if (!r || typeof r !== 'object' || r.id !== id) throw new Error('bad record');
      $('loading').hidden = true;
      $('fatal').hidden = true;
      render(r);
      $('main').setAttribute('aria-busy', 'false');
    } catch (e) {
      fatal(e && e.status === 404 ? 'This proposal was not found.' : 'This proposal could not be shown.');
    }
  }

  load();
})();

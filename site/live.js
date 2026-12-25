// Cosign live page: reads the public Hedera testnet mirror node in the browser. No server, no keys, nothing sent but GETs and one
// read-only contract call (the SaucerSwap V2 quoter, for the live SAUCE price). Every value from the network is written with
// textContent; ids are checked against strict patterns before they become HashScan links.
'use strict';
(() => {
  const MIRROR = 'https://testnet.mirrornode.hedera.com';
  const HS = 'https://hashscan.io/testnet';
  // public coordinates (the same ids verify-claims checks)
  const C = {
    agent: '0.0.11689387', treasury: '0.0.11717257', trail: '0.0.11717630',
    risk: { account: '0.0.11728337', topic: '0.0.11728338', public_key: '0367e51afab5fc7927838a0f190dc4cdc8c54f0e32ccd4478a08b66cbb63cca02a' },
    sauce: '0.0.1183558', band: [0.15, 0.25], target: 0.2, scaleMax: 0.5,
    // QuoterV2.quoteExactInput(path WHBAR(0.0.15058) -fee 3000-> SAUCE(0.0.1183558), 1 HBAR = 1e8 tinybar)
    quoter: '0x00000000000000000000000000000000001535b2',
    quoteData: '0xcdca1753' +
      '0000000000000000000000000000000000000000000000000000000000000040' +
      '0000000000000000000000000000000000000000000000000000000005f5e100' +
      '000000000000000000000000000000000000000000000000000000000000002b' +
      '0000000000000000000000000000000000003ad2000bb80000000000000000000000000000000000120f46000000000000000000000000000000000000000000',
  };
  const ID = /^0\.0\.\d{1,12}$/;
  const TXID = /^0\.0\.\d{1,12}@\d{1,12}\.\d{1,9}$/;
  const TS = /^\d{1,12}\.\d{1,9}$/;
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; };
  const link = (href, text, cls) => { const a = el('a', cls, text); a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; };
  const hsAcct = (id) => (ID.test(String(id)) ? `${HS}/account/${id}` : null);
  const hsTx = (id) => (TXID.test(String(id)) || TS.test(String(id)) ? `${HS}/transaction/${id}` : null);
  const hsSched = (id) => (ID.test(String(id)) ? `${HS}/schedule/${id}` : null);
  const fmt = (n, d = 2) => (Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
  const str = (v, max = 80) => String(v ?? '').slice(0, max);
  const utc = (sec) => { const d = new Date(sec * 1000); return Number.isFinite(d.getTime()) ? `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC` : '–'; };
  const ago = (sec) => {
    const m = Math.max(0, Math.round((Date.now() / 1000 - sec) / 60));
    if (m < 1) return 'just now'; if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60); if (h < 48) return `${h} h ${m % 60} min ago`;
    return `${Math.floor(h / 24)} days ago`;
  };
  const b64json = (s) => { try { const bin = atob(s); const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0)); return JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; } };

  async function get(path, init) {
    let last;
    for (let i = 0; i < 2; i++) {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
      try {
        const r = await fetch(`${MIRROR}${path}`, { ...init, signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error(`mirror node answered ${r.status} for ${path.split('?')[0]}`);
        const text = await r.text();
        if (text.length > 2_000_000) throw new Error('mirror answer too large');
        return JSON.parse(text);
      } catch (e) { last = e.name === 'AbortError' ? new Error(`mirror node timed out on ${path.split('?')[0]}`) : e; }
      finally { clearTimeout(t); }
      await new Promise((s) => setTimeout(s, 800));
    }
    throw last;
  }
  const showErr = (id, e) => { const p = $(id); if (!e) { p.hidden = true; p.textContent = ''; return; } p.hidden = false; p.textContent = `Could not read this from the mirror node: ${str(e.message || e, 160)}. It retries every minute.`; };
  const setState = (cardId, s) => { const b = document.querySelector(`#${cardId} .body`); if (b) b.dataset.state = s; };
  const chip = (text, kind) => el('span', `chip chip-${kind}`, text);

  // ---------- treasury and price
  async function treasury() {
    const [acct, q] = await Promise.all([
      get(`/api/v1/accounts/${C.treasury}`),
      get('/api/v1/contracts/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ block: 'latest', to: C.quoter, data: C.quoteData, estimate: false }) }),
    ]);
    const hbar = Number(acct.balance?.balance) / 1e8;
    const tok = (acct.balance?.tokens || []).find((t) => t.token_id === C.sauce);
    const sauce = tok ? Number(tok.balance) / 1e6 : 0;
    const hex = String(q.result || '');
    if (!/^0x[0-9a-f]{64,}$/i.test(hex)) throw new Error('quoter answer not readable');
    const perHbar = Number(BigInt('0x' + hex.slice(2, 66))) / 1e6;
    if (!(perHbar > 0) || !Number.isFinite(hbar)) throw new Error('balance or price not readable');
    const sv = sauce / perHbar, total = hbar + sv, share = sv / total;
    $('share').textContent = fmt(share * 100, 1);
    const sc = $('share-chip'); sc.className = 'chip';
    if (share < C.band[0]) { sc.classList.add('chip-wait'); sc.textContent = 'below the band'; }
    else if (share > C.band[1]) { sc.classList.add('chip-wait'); sc.textContent = 'above the band'; }
    else { sc.classList.add('chip-ok'); sc.textContent = 'inside the band'; }
    const pct = (x) => `${Math.max(0, Math.min(100, (x / C.scaleMax) * 100))}%`;
    $('band-zone').style.left = pct(C.band[0]); $('band-zone').style.width = `${((C.band[1] - C.band[0]) / C.scaleMax) * 100}%`;
    $('band-target').style.left = pct(C.target); $('band-mark').style.left = pct(share);
    $('hbar').textContent = fmt(hbar, 4);
    $('sauce').textContent = fmt(sauce, 4);
    $('value').textContent = fmt(total, 4);
    $('price').textContent = `1 HBAR = ${fmt(perHbar, 4)} SAUCE`;
    const k = acct.key?._type === 'ProtobufEncoded' && String(acct.key.key).startsWith('2a') ? 'threshold key (2 of 2)' : str(acct.key?._type, 30);
    $('key').textContent = k;
    setState('treasury', 'ok');
  }

  // ---------- allowance
  async function allowance() {
    const r = await get(`/api/v1/accounts/${C.treasury}/allowances/crypto?spender.id=${C.agent}`);
    const a = (r.allowances || []).find((x) => x.owner === C.treasury && x.spender === C.agent);
    if (!a) { $('allow-left').textContent = '0'; $('allow-of').textContent = 'HBAR: no allowance granted'; $('allow-bar').style.width = '0'; setState('allowance', 'ok'); return; }
    const left = Number(a.amount) / 1e8, granted = Number(a.amount_granted) / 1e8;
    $('allow-left').textContent = fmt(left, 2);
    $('allow-of').textContent = `of ${fmt(granted, 2)} HBAR left`;
    $('allow-bar').style.width = `${granted > 0 ? Math.max(0, Math.min(100, (left / granted) * 100)) : 0}%`;
    const note = $('allow-note'); note.textContent = '';
    note.append(`Granted by the treasury (both keys) ${a.timestamp?.from && TS.test(a.timestamp.from) ? utc(Number(a.timestamp.from)) : ''} to the agent `);
    note.append(link(hsAcct(C.agent), C.agent, 'mono'));
    note.append('. The agent may buy SAUCE for the treasury on its own key only up to this amount; above it the network refuses the transfer.');
    setState('allowance', 'ok');
  }

  // ---------- trail (and the loop, which reads it)
  function summarise(b) {
    const out = { text: '', kind: 'neutral', label: str(b.type, 20), links: [] };
    const add = (href, text) => { if (href) out.links.push([href, text]); };
    const pair = `${str(b.amount, 14)} ${str(b.from, 6)} → ${str(b.to, 6)}`;
    switch (b.type) {
      case 'policy': out.kind = 'info'; out.text = `Policy ${str(b.policy_file || 'policy.json', 20)} in force, hash ${str(b.policy_hash, 12)}…${b.owner_sig ? ', signed by the owner key' : ''}`; break;
      case 'proposal': out.kind = 'info'; out.text = `Proposed ${pair}, expects ${str(b.expected_out, 14)} · guard ${Array.isArray(b.guard) ? b.guard.join(',') : str(b.guard, 10)}${b.route ? ` · route ${str(b.route, 12)}` : ''}${b.fee_pct != null ? ` · fees ${str(b.fee_pct, 6)}%` : ''}`; break;
      case 'hold': out.text = `Hold · SAUCE ${str(b.share_pct, 8)}%${b.decision ? ` · ${str(b.decision, 24)}` : ''}${b.band_rule ? ` · band rule: ${str(b.band_rule, 24)}` : ''}`; break;
      case 'refused': out.kind = 'bad'; out.text = `Guard refused ${pair} · rule ${Array.isArray(b.guard) ? b.guard.map((x) => str(x, 6)).join(', ') : str(b.guard, 20)}`; break;
      case 'scheduled': out.kind = 'wait'; out.text = `Schedule ${str(b.schedule, 16)} created; agent signed 1 of 2, waiting for the owner`; add(hsSched(b.schedule), 'schedule'); break;
      case 'approval': out.kind = 'ok'; out.text = `Owner co-signed (2 of 2); swap ${str(b.swap, 20)}`; add(hsSched(b.schedule), 'schedule'); break;
      case 'reconciliation': out.kind = b.ok ? 'ok' : 'bad'; out.text = `Checked on the ledger: expected ${str(b.expected, 14)}, got ${str(b.actual, 14)} (${str(b.deviation_pct, 8)}%) ${b.ok ? 'within tolerance' : 'OUT of tolerance'}`; break;
      case 'autonomous':
        if (b.ok) { out.kind = 'ok'; out.text = `Agent bought ${str(b.out, 14)} SAUCE with ${str(b.amount, 8)} HBAR alone, paid to the treasury, then repaid from the allowance`; add(hsTx(b.swap_tx), 'swap'); add(hsTx(b.reimburse_tx), 'repayment'); }
        else { out.kind = 'bad'; out.text = `Autonomous move failed at ${str(b.step, 12)}: ${str(b.error, 80)}`; add(hsTx(b.swap_tx), 'swap'); }
        break;
      case 'override': out.kind = 'wait'; out.text = `Model chose ${str(b.model, 30)} where the band rule said ${str(b.band_rule, 30)}`; break;
      case 'allowance': out.kind = 'info'; out.text = b.token === 'HBAR' ? `Treasury granted the agent ${str(b.amount, 8)} HBAR (cap ${str(b.cap, 8)}), signed by both keys` : `Router allowance ${str(b.amount, 10)} ${str(b.token, 8)}, signed by both keys`; add(hsTx(b.tx), 'transaction'); break;
      case 'deposit': out.kind = 'ok'; out.text = `${str(b.hbar, 10)} HBAR paid into the treasury by ${str(b.from, 16)}${b.payer === 'customer' ? ' (customer account)' : b.payer === 'operator' ? ' (operating account)' : ''}`; add(hsTx(b.tx), 'transfer'); add(hsAcct(b.from), 'payer'); break;
      case 'risk-agent': out.kind = 'info'; out.text = `Risk agent ${str(b.account, 16)} registered: topic ${str(b.topic, 16)}, ${str(b.price_hbar, 6)} HBAR per signal`; add(hsAcct(b.account), 'account'); break;
      case 'reject': out.kind = 'bad'; out.text = `Owner rejected; the agent deleted schedule ${str(b.schedule, 16)}`; add(hsTx(b.delete_tx), 'ScheduleDelete'); break;
      case 'expired': out.text = `Schedule ${str(b.schedule, 16)} withdrawn after ${str(b.window_min, 6)} min without the owner`; break;
      case 'pause': out.kind = 'bad'; out.text = `Paused: ${str(b.reason, 100)}`; break;
      case 'resume': out.kind = 'ok'; out.text = `Resumed${b.why ? `: ${str(b.why, 80)}` : ''}`; break;
      case 'correction': out.kind = 'wait'; out.text = `Correction of #${str(b.corrects_seq, 8)}: ${str(b.field, 30)} = ${str(b.value, 20)}`; break;
      case 'identity': out.kind = 'info'; out.text = 'On-chain identity published (HCS-14 UAID in an HCS-11 profile)'; break;
      default: out.text = 'Cosign record';
    }
    if (['proposal', 'hold', 'refused'].includes(b.type) && b.model) out.model = `model ${str(b.model, 40)}${b.fallback ? ` · fallback after: ${str(b.fallback, 90)}` : ''}`;
    if (b.paid) { add(hsTx(b.paid), b.x402 ? 'risk signal paid over x402' : 'risk signal paid'); }
    if (b.by === 'loop') out.label += ' · loop';
    return out;
  }

  async function trail() {
    const r = await get(`/api/v1/topics/${C.trail}/messages?order=desc&limit=100`);
    const msgs = (r.messages || []).map((m) => ({ seq: m.sequence_number, ts: String(m.consensus_timestamp), payer: m.payer_account_id, body: b64json(m.message) }));
    if (!msgs.length) throw new Error('the trail has no messages');
    // the trail list
    const list = $('trail-list'); list.textContent = '';
    for (const m of msgs.slice(0, 15)) {
      const li = el('li');
      const seq = el('div', 't-seq'); seq.append(TS.test(m.ts) ? link(hsTx(m.ts), `#${m.seq}`) : `#${m.seq}`);
      const main = el('div', 't-main');
      const l1 = el('div', 't-line1');
      const ok = m.body && m.body.app === 'cosign' && m.payer === C.agent;
      const s = ok ? summarise(m.body) : { text: 'Not a Cosign record (does not parse or was not posted by the agent)', kind: 'bad', label: 'unknown', links: [] };
      l1.append(chip(s.label, s.kind), el('span', 't-time', `${utc(Number(m.ts))} · ${ago(Number(m.ts))}`));
      main.append(l1, el('p', 't-sum', s.text));
      if (s.model) main.append(el('p', 't-model', s.model));
      if (s.links.length) { const ls = el('div', 't-links'); for (const [h, t] of s.links) ls.append(link(h, t)); main.append(ls); }
      li.append(seq, main); list.append(li);
    }
    list.dataset.state = 'ok';
    $('trail-meta').textContent = `${msgs[0].seq} messages in all · newest ${ago(Number(msgs[0].ts))}`;

    // the hourly loop: its decisions carry by: "loop"
    const loop = msgs.filter((m) => m.body?.by === 'loop' && ['hold', 'proposal', 'refused'].includes(m.body?.type));
    if (loop.length) {
      const last = loop[0], t = Number(last.ts);
      const mins = Math.round((Date.now() / 1000 - t) / 60);
      $('loop-ago').textContent = mins < 60 ? String(mins) : fmt(mins / 60, 1);
      $('loop-unit').textContent = mins < 60 ? 'min ago' : 'hours ago';
      $('loop-at').textContent = ''; $('loop-at').append(link(hsTx(last.ts), utc(t)));
      $('loop-what').textContent = `${last.body.type === 'hold' ? 'hold' : last.body.type} (#${last.seq})${last.body.share_pct != null ? `, SAUCE ${str(last.body.share_pct, 8)}%` : ''}`;
      $('loop-model').textContent = `${str(last.body.model, 40) || '–'}${last.body.fallback ? ` (fallback after: ${str(last.body.fallback, 90)})` : ''}`;
      $('loop-24').textContent = String(loop.filter((m) => Number(m.ts) > Date.now() / 1000 - 86400).length);
      const late = mins > 75;
      $('loop-ago').parentElement.querySelector('.chip')?.remove();
      $('loop-ago').parentElement.append(chip(late ? 'later than hourly' : 'on schedule', late ? 'wait' : 'ok'));
    } else { $('loop-ago').textContent = '–'; $('loop-what').textContent = 'no loop decision in the last 100 trail messages'; }
    setState('loop', 'ok');
    return msgs;
  }

  // ---------- risk agent
  async function risk(trailMsgs) {
    const [topic, r] = await Promise.all([get(`/api/v1/topics/${C.risk.topic}`), get(`/api/v1/topics/${C.risk.topic}/messages?order=desc&limit=5`)]);
    const reg = (trailMsgs || []).find((m) => m.body?.type === 'risk-agent')?.body;
    const regKey = reg && reg.topic === C.risk.topic ? reg.public_key : C.risk.public_key;
    let m = null, body = null;
    for (const x of r.messages || []) { const b = b64json(x.message); if (b?.type === 'signal') { m = x; body = b; break; } }
    if (!m) throw new Error('no signal on the risk topic yet');
    const t = Number(m.consensus_timestamp);
    // "unknown" is a real answer: without recent pool trades the agent posts no score instead of a guess
    const noScore = body.regime === 'unknown';
    $('risk-regime').textContent = noScore ? 'No score' : str(body.regime, 20);
    $('risk-score').textContent = noScore ? '' : `score ${Number.isInteger(body.score) ? body.score : '–'} / 100`;
    $('risk-why').hidden = !noScore;
    const ageMin = (Date.now() / 1000 - t) / 60;
    $('risk-regime').parentElement.querySelector('.chip')?.remove();
    $('risk-regime').parentElement.append(chip(ageMin <= 90 ? 'fresh (under 90 min)' : 'stale: not used', ageMin <= 90 ? 'ok' : 'wait'));
    const seq = $('risk-seq'); seq.textContent = ''; seq.append(link(hsTx(m.consensus_timestamp), `#${m.sequence_number}`), ` · ${ago(t)}`);
    const bs = body.basis && typeof body.basis === 'object' ? body.basis : {};
    const part = (k, lab, suf = '') => (Number.isFinite(bs[k]) ? `${lab} ${bs[k]}${suf}` : null);
    $('risk-basis').textContent = [part('t24', 'trend 24h', '%'), part('vol', 'vol', '%'), part('hbar24', 'HBAR/USD 24h', '%')].filter(Boolean).join(' · ') || '–';
    const payer = $('risk-payer'); payer.textContent = '';
    const byRisk = m.payer_account_id === C.risk.account;
    payer.append(el('span', byRisk ? 'ck-ok' : 'ck-bad', byRisk ? '✓ ' : '✗ '), link(hsAcct(m.payer_account_id) || HS, str(m.payer_account_id, 16), 'mono'));
    const keyOk = topic.submit_key?.key === regKey;
    $('risk-key').textContent = ''; $('risk-key').append(el('span', keyOk ? 'ck-ok' : 'ck-bad', keyOk ? '✓ the registered key' : '✗ not the registered key'));
    const paid = (trailMsgs || []).find((x) => x.body?.paid && typeof x.body?.sig?.risk === 'string');
    const rp = $('risk-paid'); rp.textContent = '';
    if (paid) {
      const sseq = (/@(\d+)$/.exec(paid.body.sig.risk) || [])[1];
      rp.append(link(hsTx(paid.body.paid) || HS, `signal #${str(sseq, 8)}`), ` by decision #${paid.seq}`);
      if (paid.body.x402) rp.append(' ', chip('x402', 'info'));
    } else rp.textContent = 'none in the last 100 trail messages';
    setState('risk', 'ok');
  }

  // ---------- refresh cycle
  let busy = false, timer = null;
  async function refresh() {
    if (busy) return; busy = true;
    const btn = $('refresh'); btn.disabled = true;
    const st = $('status'); st.className = 'status'; $('status-text').textContent = 'Reading the mirror node…';
    const results = await Promise.allSettled([treasury(), allowance(), trail()]);
    const [tr, al, tl] = results;
    showErr('treasury-err', tr.status === 'rejected' ? tr.reason : null);
    showErr('allow-err', al.status === 'rejected' ? al.reason : null);
    showErr('trail-err', tl.status === 'rejected' ? tl.reason : null);
    showErr('loop-err', tl.status === 'rejected' ? tl.reason : null);
    if (tl.status === 'rejected') { const l = $('trail-list'); if (l.dataset.state === 'loading') { l.textContent = ''; l.append(el('li', 'empty', 'The trail could not be read.')); } }
    let rk;
    try { await risk(tl.status === 'fulfilled' ? tl.value : null); rk = null; } catch (e) { rk = e; }
    showErr('risk-err', rk);
    const failed = results.filter((x) => x.status === 'rejected').length + (rk ? 1 : 0);
    const now = new Date().toISOString().slice(11, 19);
    st.className = `status ${failed ? 'bad' : 'ok'}`;
    $('status-text').textContent = failed ? `${failed} of 4 reads failed · ${now} UTC` : `Live · updated ${now} UTC`;
    btn.disabled = false; busy = false;
  }
  function schedule() { clearInterval(timer); timer = setInterval(() => { if (!document.hidden) refresh(); }, 60000); }
  $('refresh').addEventListener('click', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  refresh(); schedule();
})();

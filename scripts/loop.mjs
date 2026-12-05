#!/usr/bin/env node
// One decision cycle of the Cosign agent. A systemd --user timer runs it every 30 minutes (ops/cosign-loop.timer; R5's cooldown).
//   COSIGN_LIVE=1 node scripts/loop.mjs     live: holds, refusals and proposals go on the HCS trail; a passing swap is scheduled
//                                           (agent signs 1 of 2) and waits for the owner's co-sign
//   node scripts/loop.mjs                   dry: same decision, nothing is sent; log and state go to <loop dir>/dry/
// Each cycle writes ONE line to <loop dir>/loop.log (default /data/ethglobal-agentic/cosign-loop). Exit 0 = the cycle ran or was
// rightly skipped (paused, waiting for the owner, a cap); non-zero = it failed (systemd marks the run failed; the next timer tick retries).
// Caps (src/loop.mjs, in code): at most 2 schedules in 24 h; no schedule while the operator account holds < 3 HBAR; nothing sent
// below 0.5 HBAR; at most 72 HCS posts in 24 h; a schedule the owner has not co-signed within 30 min is withdrawn by the agent.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import path from 'node:path';
import { MIRROR, getJson } from '../src/market.mjs';
import { LIVE, makeClient } from '../src/hedera.mjs';
import { LOOP_LIMITS, emptyLoopState, gate, pendingState, recordCycle, logLine } from '../src/loop.mjs';
import { readState, keys, operator, doPropose, expireStale, listAwaiting, listInterrupted, settleAutonomous, save } from '../src/agent.mjs';

const BASE = path.resolve(process.env.COSIGN_LOOP_DIR || '/data/ethglobal-agentic/cosign-loop');
const DIR = LIVE ? BASE : path.join(BASE, 'dry');
fs.mkdirSync(DIR, { recursive: true, mode: 0o750 });
const LOG = path.join(DIR, 'loop.log'), STATE = path.join(DIR, 'loop-state.json'), LOCK = path.join(DIR, 'loop.lock');
const mode = LIVE ? 'live' : 'dry';
const now = Date.now();
const readLoop = () => { try { return { ...emptyLoopState(), ...JSON.parse(fs.readFileSync(STATE, 'utf8')) }; } catch { return emptyLoopState(); } };
const writeLoop = (s) => { fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 2)); fs.renameSync(`${STATE}.tmp`, STATE); };
const append = (line) => { fs.appendFileSync(LOG, line + '\n'); console.log(line); };

// one cycle at a time: a cycle stops itself at 10 min, so a lock file older than 20 min is a dead run's and is cleared
function lock() {
  try { fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' }); return true; }
  catch {
    const age = Date.now() - fs.statSync(LOCK).mtimeMs;
    if (age > 20 * 60e3) { fs.rmSync(LOCK, { force: true }); return lock(); }
    return false;
  }
}
if (!lock()) { append(logLine({ now, rc: 0, mode, decision: 'skip', loop: readLoop(), why: 'another cycle is running' })); process.exit(0); }
const hard = setTimeout(() => { append(logLine({ now, rc: 1, mode, decision: 'error', loop: readLoop(), why: 'cycle took over 10 min' })); fs.rmSync(LOCK, { force: true }); process.exit(1); }, 10 * 60e3);
hard.unref();

let loop = readLoop();
let operatorHbar = NaN, posted = 0, client = null;
try {
  const s = readState();
  if (LIVE && !(s.treasury && s.topic)) throw new Error('not set up: no treasury/topic in data/state.json');
  const opId = await operator();
  const acct = await getJson(`${MIRROR}/api/v1/accounts/${opId}`);
  operatorHbar = acct.balance.balance / 1e8;
  client = makeClient(opId, keys.agent);

  // proposals still waiting for the owner: inside the window they block a new proposal; past it the agent withdraws them
  const waiting = [];
  for (const rec of listAwaiting()) {
    const sch = await getJson(`${MIRROR}/api/v1/schedules/${rec.schedule.id}`, undefined, 3).catch(() => null);
    const st = pendingState(sch, Date.parse(rec.created_at), now);
    if (st === 'stale') {
      if (LIVE) { const r = await expireStale(client, rec.id, { windowMin: LOOP_LIMITS.owner_window_min }); if (r === 'expired') posted += 1; else waiting.push(`${rec.id}:${r}`); }
      else append(logLine({ now, rc: 0, mode, decision: 'would-expire', id: rec.id, loop, operatorHbar, why: `schedule ${rec.schedule.id} not co-signed within ${LOOP_LIMITS.owner_window_min} min` }));
    } else if (st === 'deleted') { rec.status = 'withdrawn'; save(rec); }
    // executed on the ledger but the record was not updated (an approve that died midway): stop and say how to fix it
    else if (st === 'executed') throw Object.assign(new Error(`schedule ${rec.schedule.id} executed but ${rec.id} is not reconciled: run node src/agent.mjs recheck ${rec.id}`), { rc: 3 });
    else waiting.push(rec.id); // waiting or unknown: fail closed, no new proposal
  }

  // an autonomous move cut off between its swap and its reimbursement: stop until it is finished from the ledger
  // settle it from the ledger first (idempotent: never a second swap or repayment); if the ledger cannot tell yet, stop
  for (const r of listInterrupted()) {
    const done = LIVE ? await settleAutonomous(client, r.id, { waitMs: 60_000 }).catch((e) => ({ status: 'autonomous_pending', err: e.message })) : null;
    if (!done || done.status === 'autonomous_pending') throw Object.assign(new Error(`autonomous move ${r.id} was interrupted${done?.err ? ` (${String(done.err).slice(0, 80)})` : ''}: run node src/agent.mjs finish-auto ${r.id}`), { rc: 3 });
    append(logLine({ now, rc: 0, mode, decision: 'settled', id: r.id, loop, operatorHbar, why: `interrupted autonomous move settled from the ledger: ${done.status}` }));
  }
  const g = gate({ paused: s.paused, operatorHbar, loop, now, waiting, live: LIVE });
  if (!g.run) {
    loop = recordCycle(loop, { now, ok: true, posted, summary: `skip: ${g.why}` });
    writeLoop(loop);
    append(logLine({ now, rc: 0, mode, decision: 'skip', loop, operatorHbar, why: g.why }));
  } else {
    const rec = await doPropose(client, { by: 'loop', noSchedule: g.canSchedule ? null : g.noScheduleReason });
    posted += rec.trail.length;
    const last = rec.trail.find((m) => m.type !== 'scheduled') || rec.trail[0];
    const decision = rec.status === 'hold' ? 'hold' : rec.status === 'refused_by_guard' ? 'refused' : rec.status === 'not_scheduled' ? 'proposal-not-scheduled' : rec.schedule ? 'scheduled'
      : rec.status === 'executed_autonomous' ? 'autonomous' : rec.status === 'autonomous_failed' ? 'autonomous-failed' : rec.status;
    const why = rec.status === 'hold' || rec.status === 'refused_by_guard'
      ? (rec.guard.ok ? (rec.proposal?.reasons?.[0] || 'hold') : rec.guard.violations.map((v) => `${v.rule}: ${v.msg}`).join('; '))
      : rec.not_scheduled || `${rec.proposal.amount} ${rec.proposal.from} -> ${rec.proposal.to}${rec.schedule ? `, schedule ${rec.schedule.id}, waits for the owner (${LOOP_LIMITS.owner_window_min} min)` : ''}`;
    loop = recordCycle(loop, { now, ok: rec.status !== 'autonomous_failed', posted, scheduled: !!rec.schedule, summary: `${decision} ${rec.id}` });
    writeLoop(loop);
    // The label names the policy actually in force (v2, v3...), and which model answered: when quota errors made the loop skip
    // models, the log says so (the same facts are in the record and on the trail as model / model_skipped).
    const pv = /policy v(\d+)/i.exec(rec.policy?.name || '')?.[1] || '2';
    const who = rec.model ? ` model=${rec.model}${rec.model_version && rec.model_version !== rec.model ? `(${rec.model_version})` : ''}${rec.model_skipped?.length ? ` after ${rec.model_skipped.join(', ')}` : ''}` : '';
    const tag = rec.v2 ? `[v${pv} ${rec.guard?.route || '-'}${rec.v2.override ? ` OVERRIDE band=${rec.v2.band_rule}` : ''}${who}] ` : '';
    append(logLine({ now, rc: 0, mode, decision, id: rec.id, share: rec.options?.share_now_pct, seq: last?.seq, loop, operatorHbar, why: tag + why }));
  }
} catch (e) {
  loop = recordCycle(loop, { now, ok: false, posted, summary: `error: ${e.message}` });
  writeLoop(loop);
  append(logLine({ now, rc: e.rc || 1, mode, decision: 'error', loop, operatorHbar, why: e.message }));
  process.exitCode = e.rc || 1;
} finally {
  try { client?.close(); } catch { /* closing */ }
  fs.rmSync(LOCK, { force: true });
  clearTimeout(hard);
}

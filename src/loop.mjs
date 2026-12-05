// The decision loop's rules (every 30 minutes since round 7: R5's cooldown is 30 min), as pure functions (unit-tested in test/loop.test.mjs). scripts/loop.mjs runs one cycle with them.
// A cycle: read the operator balance and any proposal still waiting for the owner -> decide whether this cycle may post and may
// schedule -> run one decision (live quotes, options, model, guard) -> the hold, refusal or proposal goes on the HCS trail.
// Spending is capped here, in code: a hold costs one HCS message; a schedule costs the operator about 2 HBAR.

export const LOOP_LIMITS = Object.freeze({
  max_schedules_24h: 2,          // ScheduleCreate is the expensive step (~2 HBAR from the operator account)
  min_operator_hbar_schedule: 3, // below this the agent still decides and posts, but schedules nothing
  min_operator_hbar_post: 0.5,   // below this the cycle sends nothing at all (an HCS message costs well under 0.01 HBAR)
  max_posts_24h: 72,             // HCS messages from the loop in a rolling 24 h (48 half-hourly decisions + overrides, expiries, moves)
  owner_window_min: 30,          // a schedule not co-signed within this many minutes is withdrawn (stale quote)
  fail_alert_after: 3,           // consecutive failed cycles before the log line says ALERT
});

const DAY = 24 * 3600e3;
const inDay = (list, now) => (Array.isArray(list) ? list.filter((t) => Number.isFinite(t) && t > now - DAY && t <= now + 60e3) : []);

/** Fresh loop state (kept in the loop directory, not in the repo). */
export const emptyLoopState = () => ({ cycles: 0, fails: 0, posts: [], schedules: [], last: null });

/**
 * What a schedule waiting for the owner looks like on the mirror node now.
 * @param sch mirror /api/v1/schedules/<id> (or null if not readable); createdAtMs: the record's schedule creation time
 * @returns 'executed' | 'deleted' | 'waiting' | 'stale' | 'unknown'
 */
export function pendingState(sch, createdAtMs, now, windowMin = LOOP_LIMITS.owner_window_min) {
  if (sch && sch.executed_timestamp) return 'executed';
  if (sch && sch.deleted) return 'deleted';
  const created = sch?.consensus_timestamp ? Number(String(sch.consensus_timestamp).split('.')[0]) * 1000 : createdAtMs;
  if (!Number.isFinite(created)) return 'unknown';
  return now - created > windowMin * 60e3 ? 'stale' : sch ? 'waiting' : 'unknown';
}

/**
 * Gate for one cycle. Fails closed: anything unknown means no sends.
 * @param ctx { paused, operatorHbar, loop (state), now, waiting: [ids still inside the owner window], live }
 * @returns { run, canSchedule, noScheduleReason, why }
 */
export function gate({ paused, operatorHbar, loop, now, waiting = [], live = true, limits = LOOP_LIMITS }) {
  const L = limits;
  if (paused) return { run: false, canSchedule: false, why: `paused (${String(paused.reason || '').slice(0, 60)})` };
  if (waiting.length) return { run: false, canSchedule: false, why: `waiting for the owner on ${waiting.join(',').slice(0, 60)}` };
  if (live && !(Number.isFinite(operatorHbar) && operatorHbar >= L.min_operator_hbar_post)) return { run: false, canSchedule: false, why: `operator balance ${operatorHbar} HBAR < ${L.min_operator_hbar_post}: nothing sent` };
  const posts = inDay(loop?.posts, now).length;
  if (posts >= L.max_posts_24h) return { run: false, canSchedule: false, why: `HCS post cap ${posts}/${L.max_posts_24h} in 24 h` };
  const sch = inDay(loop?.schedules, now).length;
  let noScheduleReason = null;
  if (sch >= L.max_schedules_24h) noScheduleReason = `daily cap: ${sch}/${L.max_schedules_24h} schedules in 24 h`;
  else if (live && operatorHbar < L.min_operator_hbar_schedule) noScheduleReason = `operator balance ${+operatorHbar.toFixed(3)} HBAR < ${L.min_operator_hbar_schedule}`;
  return { run: true, canSchedule: !noScheduleReason, noScheduleReason, why: noScheduleReason || 'ok' };
}

/** Update the loop state after a cycle (pure; prunes entries older than 24 h). */
export function recordCycle(loop, { now, ok, posted = 0, scheduled = false, summary }) {
  const s = { ...emptyLoopState(), ...loop };
  s.cycles += 1;
  s.fails = ok ? 0 : s.fails + 1;
  s.posts = [...inDay(s.posts, now), ...Array(Math.max(0, posted)).fill(now)];
  s.schedules = [...inDay(s.schedules, now), ...(scheduled ? [now] : [])];
  s.last = { at: new Date(now).toISOString(), ok, summary: String(summary || '').slice(0, 200) };
  return s;
}

const q = (v) => `"${String(v ?? '').replace(/[\u0000-\u001f\u007f"]/g, ' ').slice(0, 160)}"`;
/** One log line per cycle: time, rc, decision and the numbers that matter. */
export function logLine({ now, rc, mode, decision, share, seq, operatorHbar, loop, why, id }) {
  const L = LOOP_LIMITS;
  const alert = loop && loop.fails >= L.fail_alert_after ? ` ALERT=${loop.fails}_consecutive_failures` : '';
  return `${new Date(now).toISOString()} rc=${rc} mode=${mode} decision=${decision} id=${id || '-'} sauce_share=${share ?? '-'}% hcs_seq=${seq ?? '-'} `
    + `operator_hbar=${Number.isFinite(operatorHbar) ? +operatorHbar.toFixed(3) : '-'} schedules_24h=${inDay(loop?.schedules, now).length}/${L.max_schedules_24h} `
    + `posts_24h=${inDay(loop?.posts, now).length}/${L.max_posts_24h} fails=${loop?.fails ?? 0}${alert} why=${q(why)}`;
}

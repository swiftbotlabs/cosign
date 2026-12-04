import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOOP_LIMITS, emptyLoopState, gate, pendingState, recordCycle, logLine } from '../src/loop.mjs';
import { trailType, trailSummary } from '../src/options.mjs';

const now = Date.UTC(2026, 11, 4, 12);
const H = 3600e3;
const base = { paused: null, operatorHbar: 12, loop: emptyLoopState(), now, waiting: [], live: true };

test('gate: a normal cycle may post and schedule', () => {
  const g = gate(base);
  assert.equal(g.run, true); assert.equal(g.canSchedule, true); assert.equal(g.noScheduleReason, null);
});
test('gate: paused or waiting for the owner -> no cycle at all', () => {
  assert.equal(gate({ ...base, paused: { reason: 'deviation 2%' } }).run, false);
  const w = gate({ ...base, waiting: ['p-1'] });
  assert.equal(w.run, false); assert.match(w.why, /waiting for the owner/);
});
test('gate: daily schedule cap (positive control: one under the cap schedules, at the cap it does not)', () => {
  const under = { ...emptyLoopState(), schedules: [now - 2 * H] };
  assert.equal(gate({ ...base, loop: under }).canSchedule, true);
  const at = { ...emptyLoopState(), schedules: [now - 2 * H, now - 1 * H] };
  const g = gate({ ...base, loop: at });
  assert.equal(g.run, true, 'still decides and posts');
  assert.equal(g.canSchedule, false);
  assert.match(g.noScheduleReason, /daily cap: 2\/2/);
  // older than 24 h does not count
  assert.equal(gate({ ...base, loop: { ...emptyLoopState(), schedules: [now - 25 * H, now - 26 * H] } }).canSchedule, true);
});
test('gate: operator balance floors (3 HBAR to schedule, 0.5 HBAR to send anything)', () => {
  const low = gate({ ...base, operatorHbar: 1.9 });
  assert.equal(low.run, true); assert.equal(low.canSchedule, false); assert.match(low.noScheduleReason, /1.9 HBAR < 3/);
  assert.equal(gate({ ...base, operatorHbar: 3 }).canSchedule, true);
  assert.equal(gate({ ...base, operatorHbar: 0.4 }).run, false);
  assert.equal(gate({ ...base, operatorHbar: NaN }).run, false, 'unknown balance fails closed');
});
test('gate: HCS post cap in 24 h', () => {
  const full = { ...emptyLoopState(), posts: Array(LOOP_LIMITS.max_posts_24h).fill(now - H) };
  assert.equal(gate({ ...base, loop: full }).run, false);
  const almost = { ...emptyLoopState(), posts: Array(LOOP_LIMITS.max_posts_24h - 1).fill(now - H) };
  assert.equal(gate({ ...base, loop: almost }).run, true);
});

test('pendingState: executed, deleted, waiting inside the window, stale after it, unknown fails closed', () => {
  const created = now - 10 * 60e3;
  const ts = (ms) => `${Math.floor(ms / 1000)}.000000001`;
  assert.equal(pendingState({ executed_timestamp: '1.2', consensus_timestamp: ts(created) }, created, now), 'executed');
  assert.equal(pendingState({ deleted: true, consensus_timestamp: ts(created) }, created, now), 'deleted');
  assert.equal(pendingState({ consensus_timestamp: ts(created), executed_timestamp: null, deleted: false }, created, now), 'waiting');
  assert.equal(pendingState({ consensus_timestamp: ts(now - 31 * 60e3), executed_timestamp: null, deleted: false }, created, now), 'stale');
  assert.equal(pendingState(null, created, now), 'unknown', 'mirror not readable inside the window');
  assert.equal(pendingState(null, now - 40 * 60e3, now), 'stale');
});

test('recordCycle: counts posts and schedules, prunes > 24 h, consecutive failures', () => {
  let s = { ...emptyLoopState(), posts: [now - 30 * H], schedules: [now - 30 * H] };
  s = recordCycle(s, { now, ok: true, posted: 2, scheduled: true, summary: 'scheduled p-1' });
  assert.deepEqual(s.posts, [now, now]); assert.deepEqual(s.schedules, [now]); assert.equal(s.fails, 0);
  s = recordCycle(s, { now, ok: false }); s = recordCycle(s, { now, ok: false }); s = recordCycle(s, { now, ok: false });
  assert.equal(s.fails, 3);
  assert.match(logLine({ now, rc: 1, mode: 'live', decision: 'error', loop: s, why: 'x' }), /ALERT=3_consecutive_failures/);
  assert.equal(recordCycle(s, { now, ok: true }).fails, 0);
});
test('logLine: one line, no control characters from the reason', () => {
  const l = logLine({ now, rc: 0, mode: 'live', decision: 'hold', id: 'p-1', share: 20.1, seq: 21, operatorHbar: 9.87654, loop: emptyLoopState(), why: 'inside\nband "15-25%"' });
  assert.equal(l.split('\n').length, 1);
  assert.match(l, /^2026-12-04T12:00:00.000Z rc=0 mode=live decision=hold id=p-1 sauce_share=20.1% hcs_seq=21 operator_hbar=9.877 schedules_24h=0\/2 /);
  assert.match(l, /why="inside band  15-25% "$/);
});

// holds go on the trail as their own type, with the allocation; a passing swap that was not scheduled says why
const rec = (o = {}) => ({ id: 'p-1', by: 'loop', proposal: { action: 'hold', from: 'HBAR', to: 'HBAR', amount: 0, expected_out: 0, reasons: ['SAUCE is 20.1%, inside 15-25%.'] },
  guard: { ok: true, violations: [] }, options: { share_now_pct: 20.1 }, policy: { hash: 'ab' }, live_quote: { out: 0 }, model: 'm', ...o });
test('trailType: hold / proposal / refused', () => {
  assert.equal(trailType(rec()), 'hold');
  assert.equal(trailType(rec({ proposal: { action: 'swap' } })), 'proposal');
  assert.equal(trailType(rec({ guard: { ok: false, violations: [{ rule: 'R7' }] } })), 'refused');
});
test('trailSummary: a hold carries the share, who decided and the reason; under 1024 bytes', () => {
  const m = trailSummary(rec());
  assert.equal(m.share_pct, 20.1); assert.equal(m.by, 'loop'); assert.deepEqual(m.reasons, ['SAUCE is 20.1%, inside 15-25%.']);
  assert.equal(m.scheduled, undefined);
  const n = trailSummary(rec({ proposal: { action: 'swap', from: 'HBAR', to: 'SAUCE', amount: 1, expected_out: 48, reasons: ['x'.repeat(280), 'y'.repeat(280), 'z'.repeat(280)] }, not_scheduled: 'daily cap: 2/2 schedules in 24 h' }));
  assert.equal(n.scheduled, false); assert.match(n.why_not, /daily cap/);
  assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, app: 'cosign', type: 'proposal', at: new Date(now).toISOString(), ...n })) <= 1024);
});

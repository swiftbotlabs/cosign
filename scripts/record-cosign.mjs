#!/usr/bin/env node
// Film the owner's co-sign on a phone-size page (390 x 844 CSS px at 2x = 780 x 1688) for the demo video, from a real proposal record.
//   node scripts/record-cosign.mjs <proposal id> <out dir>              rehearsal: scrolls, opens the co-sign sheet, presses Back
//   COSIGN_LIVE=1 node scripts/record-cosign.mjs <id> <out dir> --live  presses "Co-sign now": the owner key signs on Hedera testnet
//   node scripts/record-cosign.mjs <id> <out dir> --reject              rehearsal of a rejection: opens the Reject sheet, presses Back
//   COSIGN_LIVE=1 node scripts/record-cosign.mjs <id> <out dir> --reject --live   presses "Reject": the agent deletes the schedule
//                                                                        (ScheduleDelete) and posts the rejection on the HCS trail
//   node scripts/record-cosign.mjs <id> <out dir> --judge               a policy v2 decision, read-only (no button is pressed): the Judgment
//                                                                        panel (band rule vs the agent's choice, signals), the reasons, and for
//                                                                        an autonomous move its swap + repayment; writes <id>-judge.mp4/.events.json
// Frame-exact capture: every frame is a 2x screenshot with a duration (scroll steps 1/30 s, holds as one long frame), so the take
// is smooth and identical every time; only the wait for the ledger is real time (one frame every ~0.5 s, cut in the edit).
// Writes <out>/<id>[-reject][-live].mp4 (30 fps, system ffmpeg), <out>/<id>[-live].events.json (seconds into that video per step) and
// <out>/<id>[-live]-final-390.png. Own server on 127.0.0.1:8893, own headless browser (never the shared Chrome).
// Needs playwright: NODE_PATH=/data/motion/node_modules.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const [id, outDir] = process.argv.slice(2);
const LIVE = process.argv.includes('--live');
const REJECT = process.argv.includes('--reject');
const JUDGE = process.argv.includes('--judge');
if (JUDGE && (LIVE || REJECT)) { console.error('--judge records an existing decision: no --live, no --reject'); process.exit(2); }
if (!/^p-[a-z0-9-]{1,40}$/.test(id || '') || !outDir) { console.error('usage: record-cosign.mjs <p-id> <out dir> [--reject] [--live]'); process.exit(2); }
if (LIVE && process.env.COSIGN_LIVE !== '1') { console.error('--live needs COSIGN_LIVE=1 (the server refuses approve and reject otherwise)'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const { createServer } = await import('../server.mjs');
const port = Number(process.env.REC_PORT || 8893);
if (port === 8787) throw new Error('8787 is reserved');
const srv = createServer();
await new Promise((r) => srv.listen(port, '127.0.0.1', r));

const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, reducedMotion: 'no-preference' });
const page = await ctx.newPage();
const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
const base = path.join(outDir, `${id}${JUDGE ? '-judge' : ''}${REJECT ? '-reject' : ''}${LIVE ? '-live' : ''}`);
const framesDir = `${base}-frames`;
fs.rmSync(framesDir, { recursive: true, force: true }); fs.mkdirSync(framesDir, { recursive: true });
const frames = []; // { file, dur }
const events = [];
const clock = () => frames.reduce((s, f) => s + f.dur, 0);
const mark = (name) => { events.push({ name, t: +clock().toFixed(3) }); console.log(clock().toFixed(2).padStart(7), name); };
async function shot(dur) {
  const file = path.join(framesDir, `f${String(frames.length).padStart(5, '0')}.jpg`);
  await page.screenshot({ path: file, type: 'jpeg', quality: 92 });
  frames.push({ file, dur });
}
const hold = (s) => shot(s);
// eased scroll to an element (or a y), one frame per 1/30 s
async function glide(target, secs = 1.4, offset = 64) {
  const y1 = typeof target === 'number' ? target : await page.$eval(target, (el, off) => el.getBoundingClientRect().top + window.scrollY - off, offset);
  const y0 = await page.evaluate(() => window.scrollY);
  const n = Math.max(1, Math.round(secs * 30));
  for (let i = 1; i <= n; i++) {
    const k = i / n; const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
    await page.evaluate((y) => window.scrollTo(0, y), y0 + (y1 - y0) * e);
    await shot(1 / 30);
  }
}
// real-time stretch (a CSS transition or the ledger): one frame per `every` seconds of wall time, until done() or timeout
async function realtime(done, { every = 1 / 30, timeout = 1 }) {
  const end = Date.now() + timeout * 1000;
  while (Date.now() < end) {
    const t = Date.now(); await shot(every);
    if (done && await done()) return true;
    const left = every * 1000 - (Date.now() - t); if (left > 0) await page.waitForTimeout(left);
  }
  return false;
}

let ok = true;
try {
  await page.goto(`http://127.0.0.1:${port}/?id=${id}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#view:not([hidden])');
  await page.evaluate(() => { document.documentElement.style.scrollBehavior = 'auto'; }); // CSSOM, allowed by the page CSP
  if (JUDGE) {
    if (!(await page.$eval('#judge', (el) => !el.hidden).catch(() => false))) throw new Error(`${id} is not a policy v2 decision (no Judgment panel)`);
    mark('loaded'); await hold(2.5);
    mark('judge'); await glide('#h-judge', 1.0); await hold(5);
    mark('signals'); await glide('#judge-kv', 1.0, 200); await hold(4);
    mark('why'); await glide('#h-why', 1.0); await hold(5);
    if (await page.$eval('#recon', (el) => !el.hidden).catch(() => false)) { mark('recon'); await glide('#recon', 1.0); await hold(4.5); }
    mark('trail'); await glide('#h-trail', 1.0); await hold(4);
    await glide(0, 1.0); mark('top'); await hold(1);
    await page.screenshot({ path: `${base}-final-390.png`, fullPage: true });
    throw Object.assign(new Error('judge take done'), { done: true });
  }
  mark('loaded'); await hold(3);
  mark('why'); await glide('#h-why'); await hold(4);
  mark('policy'); await glide('#h-policy'); await hold(2.5);
  await glide('#rules li:nth-child(7)', 2.2); await hold(2);
  mark('numbers'); await glide('#numbers'); await hold(4.5);
  mark('treasury'); await glide('#band', 1.2, 360); await hold(3);
  const approvable = await page.$eval('#actions', (el) => !el.hidden).catch(() => false);
  if (REJECT && !approvable) { ok = false; mark('not_awaiting_owner'); }
  else if (REJECT) {
    // the owner says no: Reject -> the sheet ("No funds move") -> Reject. The server runs src/agent.mjs reject: ScheduleDelete with
    // the agent's admin key, then the rejection on the HCS trail. The page shows "Rejected by you" and the trail entry.
    mark('reject_tap'); await page.click('#btn-reject');
    await page.waitForSelector('#confirm-reject[open]'); mark('reject_sheet'); await realtime(null, { timeout: 0.4 }); await hold(3.5);
    if (LIVE) {
      mark('reject_go'); await page.click('#r-go');
      const done = await realtime(() => page.evaluate(() => /rejected/i.test(document.getElementById('chip')?.textContent || '')), { every: 0.5, timeout: 180 });
      if (!done) { ok = false; mark('timeout_waiting_for_ledger'); }
      const err = await page.$eval('#result', (el) => (el.className.includes('result-bad') ? el.textContent : '')).catch(() => '');
      if (err) { ok = false; console.error('page says:', err); }
      mark('rejected'); await realtime(null, { timeout: 0.8 }); await hold(1.5);
      // the trail ("Owner rejected") and, under it, "The agent deleted schedule ..." with its HashScan links, in one view
      mark('trail'); await glide('#h-trail'); await hold(4.5);
      mark('deleted_line'); await glide('#withdrawn', 1.0, 300); await hold(2);
    } else {
      await page.click('#confirm-reject button[value=back]'); await realtime(null, { timeout: 0.4 }); mark('sheet_closed_rehearsal'); await hold(1.5);
    }
  } else if (approvable) {
    mark('approve_tap'); await page.click('#btn-approve');
    await page.waitForSelector('#confirm[open]'); mark('sheet'); await realtime(null, { timeout: 0.4 }); await hold(4);
    if (LIVE) {
      mark('cosign_tap'); await page.click('#c-sign');
      const done = await realtime(() => page.evaluate(() => /executed|failed/i.test(document.getElementById('chip')?.textContent || '')), { every: 0.5, timeout: 240 });
      if (!done) { ok = false; mark('timeout_waiting_for_ledger'); }
      mark('executed'); await realtime(null, { timeout: 0.8 }); await hold(3.5);
      mark('recon'); await glide('#recon'); await hold(4);
      mark('trail'); await glide('#h-trail'); await hold(4.5);
    } else {
      await page.click('#c-back'); await realtime(null, { timeout: 0.4 }); mark('sheet_closed_rehearsal'); await hold(1.5);
    }
  } else {
    // not awaiting the owner (executed or refused): show its reconciliation and trail instead
    if (await page.$eval('#recon', (el) => !el.hidden).catch(() => false)) { mark('recon'); await glide('#recon'); await hold(4); }
    mark('trail'); await glide('#h-trail'); await hold(4.5);
  }
  await glide(0, 1.2); mark('top'); await hold(1.5);
  await page.screenshot({ path: `${base}-final-390.png`, fullPage: true });
} catch (e) { if (!e.done) { ok = false; console.error('FAIL', e.message); } }
finally {
  mark('end');
  await ctx.close(); await browser.close(); srv.close();
  const list = frames.map((f) => `file '${path.resolve(f.file)}'\nduration ${f.dur.toFixed(4)}`);
  if (frames.length) list.push(`file '${path.resolve(frames.at(-1).file)}'`);
  fs.writeFileSync(`${base}.frames.txt`, list.join('\n') + '\n');
  if (frames.length) execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', `${base}.frames.txt`, '-vf', 'fps=30,format=yuv420p', '-c:v', 'libx264', '-crf', '15', '-preset', 'medium', `${base}.mp4`]);
  fs.writeFileSync(`${base}.events.json`, JSON.stringify({ id, live: LIVE, mode: JUDGE ? 'judge' : REJECT ? 'reject' : 'approve', recorded_at: new Date().toISOString(), frames: frames.length, duration: +clock().toFixed(3), events, page_errors: errs }, null, 2));
  console.log('video', `${base}.mp4`, 'frames', frames.length, 'page errors', errs.length);
  if (!frames.length || errs.length || !ok) process.exitCode = 1;
}

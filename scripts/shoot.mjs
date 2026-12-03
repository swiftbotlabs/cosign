// Screenshots of the co-sign page from the fixtures, with console-error and off-host request checks.
// NODE_PATH=/data/motion/node_modules node scripts/shoot.mjs   (uses the installed Chrome; sends nothing)
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
process.env.FIXTURES = '1';
const { createServer } = await import('../server.mjs');
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(ROOT, 'web', 'shots');
fs.mkdirSync(OUT, { recursive: true });

const srv = createServer();
let port = 8890;
for (;; port++) {
  if (port === 8787) continue;
  const ok = await new Promise((res) => { srv.once('error', () => res(false)); srv.listen(port, '127.0.0.1', () => res(true)); });
  if (ok) break;
  if (port > 8990) throw new Error('no free port');
}
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
const problems = [];
const shots = [
  ['awaiting-390', '?id=p-1796318524288', { width: 390, height: 844 }],
  ['refused-390', '?id=p-fixture-refused', { width: 390, height: 844 }],
  ['executed-390', '?id=p-fixture-executed', { width: 390, height: 844 }],
  ['awaiting-public-390', '?id=p-1796318524288&view=public', { width: 390, height: 844 }],
  ['awaiting-1280', '?id=p-1796318524288', { width: 1280, height: 800 }],
];
const full = process.argv.includes('--full');
for (const [name, q, vp] of shots) {
  const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  let reqs = 0;
  let expect409 = false; // the deliberate approve click: the browser logs the 409 as a failed resource
  page.on('console', (m) => { if (m.type() !== 'error') return; if (expect409 && /status of 409/.test(m.text())) return; problems.push(`${name} console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${name} pageerror: ${e.message}`));
  page.on('request', (r) => { reqs++; const u = new URL(r.url()); if (!['127.0.0.1', 'localhost'].includes(u.hostname) && u.protocol !== 'data:') problems.push(`${name} off-host request: ${u.origin}`); });
  await page.goto(base + '/' + q, { waitUntil: 'networkidle' });
  await page.waitForSelector('#view:not([hidden])', { timeout: 5000 });
  await page.evaluate(() => document.fonts.ready);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  if (overflow) problems.push(`${name}: horizontal overflow`);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: false });
  if (full) await page.screenshot({ path: path.join(OUT, `${name}-full.png`), fullPage: true });
  if (name === 'awaiting-390') {
    await page.click('#btn-approve');
    await page.waitForSelector('#confirm[open]');
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, 'awaiting-confirm-390.png') });
    expect409 = true;
    await page.click('#c-sign');
    await page.waitForSelector('#result:not([hidden]).result-bad', { timeout: 5000 });
    const msg = await page.textContent('#result');
    if (!/live signing disabled in this build/.test(msg)) problems.push(`approve message wrong: ${msg}`);
    await page.screenshot({ path: path.join(OUT, 'awaiting-409-390.png') });
  }
  console.log(`${name}: ${reqs} requests`);
  if (reqs === 0) problems.push(`${name}: 0 requests seen`);
  await ctx.close();
}
await browser.close();
srv.close();
if (problems.length) { console.error('PROBLEMS:\n' + problems.join('\n')); process.exit(1); }
console.log('shots ok: 0 console errors, 0 off-host requests, no horizontal overflow');

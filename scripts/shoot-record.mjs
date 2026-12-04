// Screenshot one proposal record on the owner page (phone width), with console-error checks. Sends nothing.
//   COSIGN_DATA_DIR=<dir> NODE_PATH=/data/motion/node_modules node scripts/shoot-record.mjs <id> <out.png> [--public] [--full]
import { createRequire } from 'node:module';
import path from 'node:path';
const [id, out] = process.argv.slice(2);
if (!/^p-[a-z0-9-]{1,40}$/.test(id || '') || !out) { console.error('usage: shoot-record.mjs <id> <out.png> [--public] [--full]'); process.exit(2); }
const { createServer } = await import('../server.mjs');
const { chromium } = createRequire(import.meta.url)('playwright');
const srv = createServer();
let port = 8890;
for (;; port++) {
  if (port === 8787) continue;
  const ok = await new Promise((res) => { srv.once('error', () => res(false)); srv.listen(port, '127.0.0.1', () => res(true)); });
  if (ok) break;
  if (port > 8990) throw new Error('no free port');
}
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true });
const problems = [];
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/?id=${id}${process.argv.includes('--public') ? '&view=public' : ''}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('#view:not([hidden])', { timeout: 10000 });
  await page.screenshot({ path: path.resolve(out), fullPage: process.argv.includes('--full') });
  console.log(problems.length ? `PROBLEMS: ${problems.join(' | ')}` : `ok ${out}`);
} finally { await browser.close(); srv.close(); }
if (problems.length) process.exitCode = 1;

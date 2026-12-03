// Screenshot the page for one real proposal record from data/proposals (no fixtures). Usage: node scripts/shoot-real.mjs <id> <out.png>
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { createServer } = await import('../server.mjs');
const [id, out] = process.argv.slice(2);
const srv = createServer(); const port = 8960;
await new Promise((r) => srv.listen(port, '127.0.0.1', r));
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
const p = await b.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
const errs = []; p.on('pageerror', (e) => errs.push(e.message)); p.on('console', (m) => m.type() === 'error' && errs.push(m.text()));
await p.goto(`http://127.0.0.1:${port}/?id=${id}#${id}`, { waitUntil: 'networkidle' });
await p.screenshot({ path: out, fullPage: true });
console.log('errors', errs.length, errs.slice(0, 3));
await b.close(); srv.close();

// Co-sign page server: static serving, API, path traversal, owner actions refused in this build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(ROOT, 'server.mjs');

async function freePort(from = 8890) {
  for (let p = from; p < from + 200; p++) {
    if (p === 8787) continue;
    const ok = await new Promise((res) => {
      const s = net.createServer();
      s.once('error', () => res(false));
      s.listen(p, '127.0.0.1', () => s.close(() => res(true)));
    });
    if (ok) return p;
  }
  throw new Error('no free port');
}

async function start(env = {}) {
  const port = await freePort(8900 + Math.floor(Math.random() * 400)); // test files run in parallel: spread the ports
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, PORT: String(port), FIXTURES: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 20000);
    child.stdout.on('data', (d) => { if (String(d).includes('cosign page on')) { clearTimeout(t); resolve(); } });
    child.once('exit', (c) => { clearTimeout(t); reject(new Error('server exited ' + c)); });
  });
  return { port, stop: () => new Promise((r) => { child.once('exit', r); child.kill('SIGTERM'); }) };
}

// raw request: the path is sent exactly as given (fetch would normalise ../ away)
function req(port, method, rawPath, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}
const postJSON = (port, p, obj, extra = {}) => req(port, 'POST', p, { body: JSON.stringify(obj), headers: { 'Content-Type': 'application/json', ...extra } });

test('server: page, API, traversal, refusals', async (t) => {
  const srv = await start();
  t.after(srv.stop);
  const { port } = srv;

  await t.test('serves index with security headers', async () => {
    const r = await req(port, 'GET', '/');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /text\/html/);
    assert.match(r.text, /<title>Cosign/);
    assert.match(r.headers['content-security-policy'], /default-src 'self'/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    for (const f of ['/app.js', '/style.css', '/fonts/geist-sans-latin-400-normal.woff2']) assert.equal((await req(port, 'GET', f)).status, 200, f);
  });

  await t.test('lists the three fixtures, newest first, then each by id', async () => {
    const r = await req(port, 'GET', '/api/proposals');
    assert.equal(r.status, 200);
    const ids = r.json.proposals.map((p) => p.id);
    assert.equal(ids.length, 3);
    assert.deepEqual([...ids].sort(), ['p-1796318524288', 'p-fixture-executed', 'p-fixture-refused']);
    const ts = r.json.proposals.map((p) => Date.parse(p.created_at));
    for (let i = 1; i < ts.length; i++) assert.ok(ts[i - 1] >= ts[i]);
    for (const id of ids) {
      const d = await req(port, 'GET', `/api/proposals/${id}`);
      assert.equal(d.status, 200);
      assert.equal(d.json.id, id);
    }
  });

  await t.test('404 on bad or unknown id', async () => {
    for (const id of ['p-NOPE', 'x-1', 'p-', 'p-' + 'a'.repeat(41), 'p-1%2F..', '..%2F..%2Fpackage.json', 'p-unknown-1']) {
      const r = await req(port, 'GET', `/api/proposals/${id}`);
      assert.equal(r.status, 404, id);
    }
    assert.equal((await req(port, 'GET', '/api/nothing')).status, 404);
  });

  await t.test('path traversal is blocked', async () => {
    const canaryDir = path.join(ROOT, 'data');
    fs.mkdirSync(canaryDir, { recursive: true });
    const canary = path.join(canaryDir, 'traversal-canary.txt');
    fs.writeFileSync(canary, 'CANARY-OUTSIDE-WEB');
    t.after(() => fs.rmSync(canary, { force: true }));
    // control: a dot path that stays inside web/ is served, so the requests below really reach the resolver
    const inside = await req(port, 'GET', '/fonts/../fonts/OFL-Geist.txt');
    assert.equal(inside.status, 200);
    for (const p of ['/../data/traversal-canary.txt', '/..%2fdata%2ftraversal-canary.txt', '/%2e%2e/data/traversal-canary.txt',
      '/fonts/../../data/traversal-canary.txt', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/../server.mjs', '/..\\data\\traversal-canary.txt',
      '/%00index.html', '/.git/config', '/fixtures/../../package.json']) {
      const r = await req(port, 'GET', p);
      assert.notEqual(r.status, 200, p);
      assert.ok(!r.text.includes('CANARY-OUTSIDE-WEB'), p);
      assert.ok(!r.text.includes('root:'), p);
    }
  });

  await t.test('symlinks inside web/ are not followed', async () => {
    const link = path.join(ROOT, 'web', 'zz-test-link.txt');
    fs.rmSync(link, { force: true });
    fs.symlinkSync(path.join(ROOT, 'package.json'), link);
    t.after(() => fs.rmSync(link, { force: true }));
    const r = await req(port, 'GET', '/zz-test-link.txt');
    assert.equal(r.status, 404);
    assert.ok(!r.text.includes('cosign-treasury'));
  });

  await t.test('approve and reject answer 409 without COSIGN_LIVE', async () => {
    for (const a of ['approve', 'reject']) {
      const r = await postJSON(port, `/api/proposals/p-1796318524288/${a}`, {});
      assert.equal(r.status, 409, a);
      assert.equal(r.json.error, 'live signing disabled in this build');
    }
    assert.equal((await postJSON(port, '/api/proposals/p-BAD/approve', {})).status, 404);
    assert.equal((await req(port, 'GET', '/api/proposals/p-1796318524288/approve')).status, 405);
    assert.equal((await req(port, 'POST', '/api/proposals/p-1796318524288/approve', { body: 'a=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 415);
    assert.equal((await postJSON(port, '/api/proposals/p-1796318524288/approve', {}, { Origin: 'https://evil.example' })).status, 403);
    const big = await req(port, 'POST', '/api/proposals/p-1796318524288/approve', { body: JSON.stringify({ x: 'a'.repeat(5000) }), headers: { 'Content-Type': 'application/json' } });
    assert.equal(big.status, 413);
  });
});

test('server: live flag still refuses what it must', async (t) => {
  const srv = await start({ COSIGN_LIVE: '1' });
  t.after(srv.stop);
  const { port } = srv;
  // refused and executed proposals can never be co-signed
  assert.equal((await postJSON(port, '/api/proposals/p-fixture-refused/approve', {})).status, 409);
  assert.equal((await postJSON(port, '/api/proposals/p-fixture-executed/approve', {})).status, 409);
  // the body must match what the page showed
  const stale = await postJSON(port, '/api/proposals/p-1796318524288/approve', { amount: 2, expected_out: 41.4325395, policy_hash: 'x' });
  assert.equal(stale.status, 409);
  assert.match(stale.json.error, /changed/);
});

test('server: public copy refuses owner actions', async (t) => {
  const srv = await start({ PUBLIC: '1', COSIGN_LIVE: '1' });
  t.after(srv.stop);
  assert.equal((await postJSON(srv.port, '/api/proposals/p-1796318524288/approve', {})).status, 403);
});

test('server: refuses to start on port 8787', async () => {
  const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, PORT: '8787' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((r) => child.once('exit', r));
  assert.equal(code, 2);
  assert.match(err, /8787/);
});

test('identity API: the HCS-14 UAID of the agent account, no profile until registered', async () => {
  const s = await start();
  try {
    const r = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: s.port, path: '/api/identity' }, (res) => {
      let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    }).on('error', reject));
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.account, '0.0.11689387');
    assert.match(j.uaid, /^uaid:aid:[1-9A-HJ-NP-Za-km-z]{60,66};uid=0;registry=self;proto=rest;nativeId=hedera:testnet:0\.0\.11689387$/);
    assert.ok(j.profile_topic === null || /^0\.0\.\d+$/.test(j.profile_topic));
  } finally { await s.stop(); }
});

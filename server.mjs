// Cosign owner page server. Plain node:http, no dependencies.
// Serves web/ and a small JSON API over proposal records. It never signs or sends anything in this build:
// approve/reject answer 409 unless COSIGN_LIVE=1; then they run src/agent.mjs approve/reject (owner key loaded there, never here).
//
//   PORT=8891 node server.mjs            (default port 8891; 8787 is refused)
//   FIXTURES=1 node server.mjs           (always serve web/fixtures/*.json)
//   PUBLIC=1 node server.mjs             (read-only copy: approve/reject answer 403)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { uaidAid, cosignAidInputs, COSIGN } from './src/identity.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(ROOT, 'web');
const DATA = path.join(process.env.COSIGN_DATA_DIR ? path.resolve(process.env.COSIGN_DATA_DIR) : path.join(ROOT, 'data'), 'proposals');
const FIXT = path.join(WEB, 'fixtures');

const ID_RE = /^p-[a-z0-9-]{1,40}$/;
const MAX_BODY = 4096;
const MAX_RECORD_BYTES = 256 * 1024;
const MAX_RECORDS = 200;
const MAX_STATIC_BYTES = 2 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

// ---------------------------------------------------------------------------------------------------------------
// THE CO-SIGN STUB. This is where the owner's ScheduleSign gets wired in a later build.
// It must: load the owner key at runtime (never from the request), build ScheduleSignTransaction for
// record.schedule.id, sign with the owner key, execute, and return { tx, status }. Until then it refuses.
// ---------------------------------------------------------------------------------------------------------------
// Live signing runs the agent CLI in a child process (same code path as the terminal), one at a time.
// The owner key is loaded inside that process from the secrets file; it never passes through this server or the page.
let busy = false;
function runAgent(cmd, id) {
  if (busy) return Promise.reject(Object.assign(new Error('another signing is in progress'), { http: 409 }));
  busy = true;
  return new Promise((resolve, reject_) => {
    execFile(process.execPath, [path.join(ROOT, 'src/agent.mjs'), cmd, id], { cwd: ROOT, env: { ...process.env, COSIGN_LIVE: '1' }, timeout: 180000, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        busy = false;
        if (err) return reject_(Object.assign(new Error(String(stderr || err.message).split('\n').filter(Boolean).pop()?.slice(0, 200) || 'agent failed'), { http: 502 }));
        resolve({ ok: true, log: stdout.split('\n').filter(Boolean).slice(-4) });
      });
  });
}
async function cosign(record) { return runAgent('approve', record.id); }
async function reject(record) { return runAgent('reject', record.id); }

// ---------- records ----------
function readRecordsFrom(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names.filter((n) => n.endsWith('.json')).sort().slice(-MAX_RECORDS)) {
    const f = path.join(dir, n);
    try {
      const st = fs.lstatSync(f);
      if (!st.isFile() || st.size > MAX_RECORD_BYTES) continue; // no symlinks, no huge files
      const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (!rec || typeof rec !== 'object' || Array.isArray(rec) || typeof rec.id !== 'string' || !ID_RE.test(rec.id)) continue;
      out.push(rec);
    } catch { /* unreadable or bad JSON: skip */ }
  }
  return out;
}

function loadRecords() {
  let recs = process.env.FIXTURES === '1' ? [] : readRecordsFrom(DATA);
  if (!recs.length) recs = readRecordsFrom(FIXT);
  const t = (r) => { const v = Date.parse(r.created_at); return Number.isFinite(v) ? v : 0; };
  return recs.sort((a, b) => t(b) - t(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

const summary = (r) => ({
  id: r.id,
  created_at: typeof r.created_at === 'string' ? r.created_at : null,
  status: typeof r.status === 'string' ? r.status : null,
  action: r.proposal && typeof r.proposal.action === 'string' ? r.proposal.action : null,
  from: r.proposal && typeof r.proposal.from === 'string' ? r.proposal.from : null,
  to: r.proposal && typeof r.proposal.to === 'string' ? r.proposal.to : null,
  amount: r.proposal && typeof r.proposal.amount === 'number' ? r.proposal.amount : null,
});

// ---------- helpers ----------
function send(res, code, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Length': buf.length, ...headers });
  res.end(buf);
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_BODY) { reject(Object.assign(new Error('body too large'), { http: 413 })); req.resume(); return; }
    let over = false;
    req.on('data', (c) => {
      if (over) return; // discard the rest; the connection is closed after the 413 is sent
      size += c.length;
      if (size > MAX_BODY) { over = true; chunks.length = 0; reject(Object.assign(new Error('body too large'), { http: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// small per-address limiter for POSTs: 10 per minute
const hits = new Map();
function limited(addr) {
  const now = Date.now();
  const arr = (hits.get(addr) || []).filter((t) => now - t < 60e3);
  arr.push(now); hits.set(addr, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 10;
}

function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { return json(res, 400, { error: 'bad path' }); }
  if (rel.includes('\0')) return json(res, 400, { error: 'bad path' });
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.resolve(WEB, '.' + rel);
  if (full !== WEB && !full.startsWith(WEB + path.sep)) return json(res, 404, { error: 'not found' });
  if (full.split(path.sep).some((seg) => seg.startsWith('.'))) return json(res, 404, { error: 'not found' });
  const type = MIME[path.extname(full).toLowerCase()];
  if (!type) return json(res, 404, { error: 'not found' });
  let st;
  try { st = fs.lstatSync(full); } catch { return json(res, 404, { error: 'not found' }); }
  if (!st.isFile() || st.size > MAX_STATIC_BYTES) return json(res, 404, { error: 'not found' });
  // also refuse a path whose real location escapes web/ (symlinked parent directory)
  let real;
  try { real = fs.realpathSync(full); } catch { return json(res, 404, { error: 'not found' }); }
  if (!real.startsWith(WEB + path.sep)) return json(res, 404, { error: 'not found' });
  const cache = /\.(woff2)$/.test(full) ? 'public, max-age=86400' : 'no-cache';
  const body = req.method === 'HEAD' ? Buffer.alloc(0) : fs.readFileSync(real);
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': cache });
  res.end(body);
}

// ---------- API ----------
async function handleAction(req, res, id, action) {
  const addr = req.socket.remoteAddress || '?';
  if (limited(addr)) return json(res, 429, { error: 'too many requests' });
  // same-origin only: a browser form from another site cannot send application/json without CORS preflight
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') return json(res, 415, { error: 'content-type must be application/json' });
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) return json(res, 403, { error: 'cross-origin request refused' });
  let body;
  try { body = await readBody(req); } catch (e) {
    res.setHeader('Connection', 'close');
    res.on('finish', () => setTimeout(() => req.destroy(), 50).unref());
    return json(res, e.http || 400, { error: e.http === 413 ? 'body too large' : 'bad body' });
  }
  let payload = {};
  if (body.trim()) {
    try { payload = JSON.parse(body); } catch { return json(res, 400, { error: 'body is not JSON' }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return json(res, 400, { error: 'body must be an object' });
  }
  const rec = loadRecords().find((r) => r.id === id);
  if (!rec) return json(res, 404, { error: 'not found' });
  if (process.env.PUBLIC === '1') return json(res, 403, { error: 'read-only copy: owner actions are not available here' });
  if (process.env.COSIGN_LIVE !== '1') return json(res, 409, { error: 'live signing disabled in this build' });
  if (rec.status !== 'awaiting_owner') return json(res, 409, { error: `proposal is ${String(rec.status).slice(0, 40)}, not awaiting the owner` });
  if (action === 'approve') {
    // the owner approves exactly what the page showed: amount, expected output and policy hash must match the record
    const p = rec.proposal || {};
    if (payload.amount !== p.amount || payload.expected_out !== p.expected_out || payload.policy_hash !== p.policy_hash) {
      return json(res, 409, { error: 'proposal changed since the page loaded; reload and review again' });
    }
    if (!rec.schedule || typeof rec.schedule.id !== 'string') return json(res, 409, { error: 'no schedule on this proposal yet' });
  }
  try {
    const out = action === 'approve' ? await cosign(rec) : await reject(rec);
    return json(res, 200, { ok: true, ...out });
  } catch (e) {
    return json(res, e.http || 500, { error: e.http ? e.message : 'internal error' });
  }
}

// The agent's identity: the HCS-14 UAID (derived from public inputs, so it is known before registration) and, once
// scripts/identity.mjs has registered it, the HCS-11 profile topic (data/identity.json). Read-only.
function identity() {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const out = { account: COSIGN.agent, network: COSIGN.network, uaid: uaidAid(cosignAidInputs({ version })), profile_topic: null, trail_seq: null };
  try {
    const st = JSON.parse(fs.readFileSync(path.join(path.dirname(DATA), 'identity.json'), 'utf8'));
    if (typeof st.topic === 'string' && /^0\.0\.\d{1,12}$/.test(st.topic) && st.memo_tx && st.uaid === out.uaid) out.profile_topic = st.topic;
    if (Number.isInteger(st.trail_seq)) out.trail_seq = st.trail_seq;
  } catch { /* not registered yet */ }
  return out;
}

export function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://local');
      const p = u.pathname;
      if (p === '/api/proposals' && (req.method === 'GET' || req.method === 'HEAD')) {
        return json(res, 200, { proposals: loadRecords().map(summary) });
      }
      if (p === '/api/identity' && (req.method === 'GET' || req.method === 'HEAD')) return json(res, 200, identity());
      let m = p.match(/^\/api\/proposals\/([^/]+)$/);
      if (m) {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
        if (!ID_RE.test(m[1])) return json(res, 404, { error: 'not found' });
        const rec = loadRecords().find((r) => r.id === m[1]);
        return rec ? json(res, 200, rec) : json(res, 404, { error: 'not found' });
      }
      m = p.match(/^\/api\/proposals\/([^/]+)\/(approve|reject)$/);
      if (m) {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
        if (!ID_RE.test(m[1])) return json(res, 404, { error: 'not found' });
        return await handleAction(req, res, m[1], m[2]);
      }
      if (p.startsWith('/api/')) return json(res, 404, { error: 'not found' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
      return serveStatic(req, res, p);
    } catch {
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 8891);
  const host = process.env.HOST || '127.0.0.1';
  if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error('bad PORT'); process.exit(2); }
  if (port === 8787) { console.error('refusing port 8787: it is reserved for the controller on this machine'); process.exit(2); }
  createServer().listen(port, host, () => console.log(`cosign page on http://${host}:${port}/ (live signing ${process.env.COSIGN_LIVE === '1' ? 'ON' : 'off'})`));
}

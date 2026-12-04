#!/usr/bin/env node
// The risk agent's signal over HTTP, behind an x402-style paywall (src/x402.mjs): GET /signal answers 402 with payment requirements;
// after one Hedera CryptoTransfer that the server verifies on the public mirror node (no facilitator), the same request with an X-PAYMENT
// header returns the risk agent's signed signal and an X-PAYMENT-RESPONSE receipt. GET /health for a probe.
//   node scripts/risk-server.mjs                     listens on 127.0.0.1:8891 (COSIGN_RISK_HOST, COSIGN_RISK_PORT; never 8787)
//   COSIGN_RISK_PUBLIC_URL=https://.../signal         the resource URL announced in the 402 (default http://<host>:<port>/signal)
// It needs no key: it sells a signal the risk agent already signed and published on its topic, and only READS the mirror node.
// Used payments are kept in <COSIGN_LOOP_DIR>/x402-used.json (a replay is refused across restarts). One log line per request and per
// watchdog check in <COSIGN_LOOP_DIR>/x402.log; 3 failed checks in a row (mirror unreadable, topic key changed) exit 1 for systemd.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MIRROR, getJson } from '../src/market.mjs';
import { createGate, checkSignalMsg } from '../src/x402.mjs';
import { createGateV2, X402_V2, NETWORK_V2 } from '../src/x402v2.mjs';
import { HTTPFacilitatorClient } from '@x402/core/http';

const HOST = process.env.COSIGN_RISK_HOST || '127.0.0.1';
const PORT = Number(process.env.COSIGN_RISK_PORT || 8891);
if (!(Number.isInteger(PORT) && PORT >= 8890 && PORT <= 65535) || PORT === 8787) { console.error('COSIGN_RISK_PORT must be 8890-65535 (never 8787)'); process.exit(2); }
const ROOT = new URL('../', import.meta.url);
const DATA = process.env.COSIGN_DATA_DIR ? path.resolve(process.env.COSIGN_DATA_DIR) : new URL('data/', ROOT).pathname;
const LOGDIR = path.resolve(process.env.COSIGN_LOOP_DIR || '/data/ethglobal-agentic/cosign-loop');
fs.mkdirSync(LOGDIR, { recursive: true });
const LOG = path.join(LOGDIR, 'x402.log'), USED = path.join(LOGDIR, 'x402-used.json');
const CHECK_MS = Number(process.env.COSIGN_RISK_CHECK_MS || 300_000), MAX_FAILS = 3;
const line = (s) => { const l = `${new Date().toISOString()} ${s}`; try { fs.appendFileSync(LOG, l + '\n'); } catch { /* log dir gone: stdout still has it */ } console.log(l); };

const cfg = JSON.parse(fs.readFileSync(path.join(DATA, 'risk.json'), 'utf8'));
// used payments: a missing file is a fresh start; a file that does not parse stops the server (never forget what was paid)
const used = (() => {
  if (!fs.existsSync(USED)) return {};
  const j = JSON.parse(fs.readFileSync(USED, 'utf8'));
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${USED} is not a JSON object: refusing to start`);
  return j;
})();
const store = {
  has: (id) => Object.hasOwn(used, id),
  add: async (id, info) => {
    const next = { ...used, [id]: info };
    const tmp = `${USED}.tmp`; fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o640 }); fs.renameSync(tmp, USED); // on disk before the 200 goes out
    used[id] = info; // and in memory only once it is on disk
  },
};
const mirrorFetch = async (p) => {
  const r = await fetch(`${MIRROR}${p}`, { signal: AbortSignal.timeout(15000) });
  return { status: r.status, body: r.status === 200 ? await r.json() : null };
};
const mirror = {
  tx: (id) => mirrorFetch(`/api/v1/transactions/${encodeURIComponent(id)}`),
  async newestSignal() {
    const r = await mirrorFetch(`/api/v1/topics/${cfg.topic}/messages?order=desc&limit=5`);
    for (const m of r.body?.messages || []) { try { if (JSON.parse(Buffer.from(m.message, 'base64').toString('utf8'))?.type === 'signal') return m; } catch { /* skip */ } }
    return null;
  },
  async signalAt(seq) { const r = await mirrorFetch(`/api/v1/topics/${cfg.topic}/messages/${Number(seq)}`); return r.status === 200 ? r.body : null; },
};
const resource = process.env.COSIGN_RISK_PUBLIC_URL || `http://${HOST}:${PORT}/signal`;
// COSIGN_X402=2: standard x402 v2 (exact, hedera:testnet), verified and settled by an x402 facilitator (COSIGN_X402_FACILITATOR, default the
// public blocky402 testnet facilitator); its fee payer comes from its own /supported list. Otherwise the x402-style v1 gate (mirror node only).
const V2 = process.env.COSIGN_X402 === '2';
let gate;
if (V2) {
  const facUrl = process.env.COSIGN_X402_FACILITATOR || 'https://api.testnet.blocky402.com';
  const facilitator = new HTTPFacilitatorClient({ url: facUrl, timeoutMs: 60000 });
  const kind = ((await facilitator.getSupported()).kinds || []).find((k) => k.x402Version === X402_V2 && k.scheme === 'exact' && k.network === NETWORK_V2);
  if (!kind?.extra?.feePayer) { line(`facilitator ${facUrl} offers no x402 v2 exact ${NETWORK_V2}: refusing to start`); process.exit(1); }
  line(`x402 v2 via facilitator ${facUrl} fee payer ${kind.extra.feePayer}`);
  gate = createGateV2({ cfg, feePayer: kind.extra.feePayer, facilitator, mirror, store, resource });
} else gate = createGate({ cfg, mirror, store, resource });

// Behind a local tunnel or proxy every client arrives from 127.0.0.1: with COSIGN_RISK_TRUST_PROXY=1 (and only for loopback peers) the
// client address is taken from CF-Connecting-IP or the first X-Forwarded-For entry, so the per-client limits still apply.
// v2 gate has no limiter of its own: 30 requests per minute per client here
const bucketsV2 = new Map();
const limitedV2 = (ip) => { const t = Date.now(), b = bucketsV2.get(ip) || { n: 0, at: t }; if (t - b.at > 60000) { b.n = 0; b.at = t; } b.n++; bucketsV2.delete(ip); bucketsV2.set(ip, b);
  while (bucketsV2.size > 10000) bucketsV2.delete(bucketsV2.keys().next().value); return b.n > 30; };
const TRUST_PROXY = process.env.COSIGN_RISK_TRUST_PROXY === '1';
const clientIp = (req) => {
  const peer = req.socket.remoteAddress || '?';
  if (!TRUST_PROXY || !/^(127\.|::1$|::ffff:127\.)/.test(peer)) return peer;
  const h = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0];
  const v = String(h || '').trim();
  return /^[0-9a-fA-F:.]{2,45}$/.test(v) ? v : peer;
};
const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  if (V2 && limitedV2(ip)) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' }); res.end('{"error":"rate limited"}'); return; }
  const out = await gate.handle({ method: req.method, path: req.url, headers: req.headers, ip });
  res.writeHead(out.status, out.headers); res.end(JSON.stringify(out.body));
  const who = createHash('sha256').update(ip).digest('hex').slice(0, 8);
  line(`req ${req.method} ${String(req.url).slice(0, 40)} -> ${out.status}${req.headers['x-payment'] || req.headers['payment-signature'] ? ' paid-attempt' : ''} ${out.status >= 400 && out.body?.error ? `"${String(out.body.error).slice(0, 80)}"` : ''} client=${who}`);
});
server.requestTimeout = 30_000; server.headersTimeout = 10_000; server.maxHeadersCount = 50;
server.listen(PORT, HOST, () => line(`listening http://${HOST}:${PORT} risk=${cfg.account} topic=${cfg.topic} resource=${resource} used=${Object.keys(used).length}`));

// watchdog: "active" is not "healthy". The topic must still have the risk agent's submit key and a readable, verified newest signal.
let fails = 0;
async function check() {
  try {
    const t = await getJson(`${MIRROR}/api/v1/topics/${cfg.topic}`, undefined, 2);
    if (t.submit_key?.key !== cfg.public_key) throw new Error('topic submit key is not the risk agent key');
    const m = await mirror.newestSignal();
    const c = checkSignalMsg(m, cfg, Date.now(), 24 * 60); // a stale signal is reported, not fatal (the 402 path answers 503 then)
    if (!c.ok) throw new Error(c.why);
    fails = 0; line(`check rc=0 newest=${cfg.topic}#${c.seq} age_min=${c.age_min} pending=${gate.pendingCount ? gate.pendingCount() : 0} used=${Object.keys(used).length}`);
  } catch (e) {
    fails++; line(`check rc=1 fails=${fails}${fails >= MAX_FAILS ? ' ALERT' : ''} why="${String(e.message).replace(/["\n]/g, ' ').slice(0, 120)}"`);
    if (fails >= MAX_FAILS) { server.close(); process.exit(1); }
  }
}
check(); setInterval(check, CHECK_MS).unref?.();
server.on('error', (e) => { line(`server error ${String(e.code || e.message).slice(0, 40)}`); process.exit(1); });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { line(`stop ${sig}`); server.close(); process.exit(0); });

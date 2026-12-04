// Market signals the model weighs beyond the allocation band (policy v2). Read-only, keyless, cached, and each one fails closed to
// "no signal" ({ available: false, why }) instead of a guess:
//   pool     SAUCE/HBAR trend (6 h, 24 h) and realised volatility, from the SaucerSwap V2 pool's own Swap events on the mirror node
//            (on-chain history: every swap's sqrtPriceX96 after the trade)
//   hbar_usd HBAR/USD move (6 h, 24 h) from the network's own exchange-rate file (mirror /network/exchangerate?timestamp=)
//   headlines  up to 5 recent public headlines (Google News RSS, keyless) reduced to a safe character set, plus keyword flags
//            computed in code. Headlines are untrusted text: the model sees them as data, and the guard decides anyway.
// Pure functions (poolSignals, rateSignals, parseHeadlines, headlineFlags) are unit-tested with fixtures in test/signals.test.mjs.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import path from 'node:path';
import { id as keccakId } from 'ethers';
import { MIRROR, getJson, DEC } from './market.mjs';

export const POOL_CONTRACT = '0.0.2661057'; // SaucerSwap V2 testnet pool 1 (WHBAR/SAUCE, 0.30%); token0 = WHBAR, token1 = SAUCE
export const SWAP_TOPIC = keccakId('Swap(address,address,int256,int256,uint160,uint128,int24)');
export const NEWS_URL = 'https://news.google.com/rss/search?q=hedera+OR+HBAR+OR+saucerswap&hl=en-US&gl=US&ceid=US:en';
const Q96 = 2n ** 96n;
const r2 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

/** SAUCE per HBAR from a pool sqrtPriceX96 (token1/token0 in raw units, scaled by the decimals). */
export function sauceSwapPrice(sqrtPriceX96) {
  const s = BigInt(sqrtPriceX96);
  // (s / 2^96)^2 with 18 digits of precision, then raw SAUCE per raw WHBAR -> SAUCE per HBAR
  const p = Number((s * s * 10n ** 18n) / (Q96 * Q96)) / 1e18;
  return p * 10 ** (DEC.HBAR - DEC.SAUCE);
}

/** One Swap log (mirror /contracts/{id}/results/logs) -> { t: seconds, p: SAUCE per HBAR } or null. */
export function parseSwapLog(log) {
  try {
    if (!log || String(log.topics?.[0]).toLowerCase() !== SWAP_TOPIC) return null;
    const hex = String(log.data || '').replace(/^0x/, '');
    if (hex.length < 64 * 5) return null;
    const sqrt = BigInt('0x' + hex.slice(128, 192));
    const t = Number(String(log.timestamp).split('.')[0]);
    const p = sauceSwapPrice(sqrt);
    return Number.isFinite(t) && p > 0 && Number.isFinite(p) ? { t, p } : null;
  } catch { return null; }
}

const priceAt = (pts, t) => { let p = null; for (const x of pts) { if (x.t <= t) p = x.p; else break; } return p; };

/**
 * Trend and volatility of SAUCE measured in HBAR (the value of the treasury's SAUCE), from pool swap prices.
 * @param pts [{ t, p }] (any order; p = SAUCE per HBAR); nowSec
 * @returns { available, why?, sauce_in_hbar_trend_6h_pct, sauce_in_hbar_trend_24h_pct, realised_vol_24h_pct, swaps_24h, last_swap_min_ago, sauce_per_hbar_last }
 */
export function poolSignals(pts, nowSec, { minSwaps72h = 3 } = {}) {
  const s = (Array.isArray(pts) ? pts : []).filter((x) => x && Number.isFinite(x.t) && x.p > 0 && x.t <= nowSec + 60).sort((a, b) => a.t - b.t);
  const in72 = s.filter((x) => x.t > nowSec - 72 * 3600);
  if (in72.length < minSwaps72h) return { available: false, why: `only ${in72.length} pool swaps in 72 h (< ${minSwaps72h})` };
  const last = s.at(-1).p;
  // SAUCE value in HBAR = 1 / (SAUCE per HBAR): a rise means SAUCE gained against HBAR
  const trend = (h) => { const then = priceAt(s, nowSec - h * 3600); return then ? (then / last - 1) * 100 : null; };
  // the same 24 h trend against the median price of the last 6 h (needs >= 3 swaps), so one swap cannot set it (R12 uses both)
  const recent = s.filter((x) => x.t > nowSec - 6 * 3600).map((x) => x.p).sort((a, b) => a - b);
  const med = recent.length >= 3 ? (recent.length % 2 ? recent[(recent.length - 1) / 2] : (recent[recent.length / 2 - 1] + recent[recent.length / 2]) / 2) : null;
  const then24 = priceAt(s, nowSec - 24 * 3600);
  // hourly samples over the last 24 h (forward-filled from the last swap), log returns, stdev scaled to 24 h
  const rets = [];
  let prev = priceAt(s, nowSec - 24 * 3600);
  for (let h = 23; h >= 0; h--) {
    const cur = priceAt(s, nowSec - h * 3600);
    if (prev && cur) rets.push(Math.log(prev / cur));
    prev = cur;
  }
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const sd = rets.length > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1)) : null;
  return {
    available: true,
    sauce_in_hbar_trend_6h_pct: r2(trend(6)),
    sauce_in_hbar_trend_24h_pct: r2(trend(24)),
    sauce_in_hbar_trend_24h_median_pct: med && then24 ? r2((then24 / med - 1) * 100) : null,
    swaps_6h: recent.length,
    realised_vol_24h_pct: sd == null ? null : r2(sd * Math.sqrt(24) * 100),
    swaps_24h: s.filter((x) => x.t > nowSec - 24 * 3600).length,
    last_swap_min_ago: Math.round((nowSec - s.at(-1).t) / 60),
    sauce_per_hbar_last: +last.toFixed(6),
  };
}

/** HBAR/USD move from three exchange-rate readings (USD per HBAR): now, 6 h ago, 24 h ago. */
export function rateSignals({ now, h6, h24 }) {
  if (!(now > 0)) return { available: false, why: 'no current exchange rate' };
  return { available: true, hbar_usd: +now.toFixed(5), hbar_usd_6h_pct: h6 > 0 ? r2((now / h6 - 1) * 100) : null, hbar_usd_24h_pct: h24 > 0 ? r2((now / h24 - 1) * 100) : null };
}

const NEG = /\b(hack|hacked|exploit|exploited|drain|drained|outage|halt|halted|lawsuit|sued|sec charges|delist|delisted|crash|crashes|plunge|plunges|bankrupt|insolven|rug|scam|vulnerab)/i;
const POS = /\b(partnership|partners with|launch|launches|launched|approval|approved|etf|integrat|adopt|record high|surge|surges|rall(y|ies)|upgrade)/i;
/** Keyword flags computed in code, so the model's use of headlines is grounded in something checkable. */
export function headlineFlags(titles) {
  const neg = titles.filter((t) => NEG.test(t)).length, pos = titles.filter((t) => POS.test(t)).length;
  return { negative: neg, positive: pos };
}
const decode = (s) => s.replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
/** Safe text: letters, digits and plain punctuation only (no markup, no control or bidi characters), at most 110 chars. */
export const safeText = (s) => String(s).normalize('NFKC').replace(/[^A-Za-z0-9 .,:;%$'&()/+-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110);
/** RSS -> [{ title, age_h }] from the last `maxAgeH` hours, newest first, at most `max`. */
export function parseHeadlines(xml, nowMs, { max = 5, maxAgeH = 48 } = {}) {
  const items = [];
  for (const m of String(xml).slice(0, 2_000_000).matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const title = safeText(decode((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ''));
    const at = Date.parse(decode((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || ''));
    if (!title || !Number.isFinite(at)) continue;
    const age = (nowMs - at) / 3600e3;
    if (age < -1 || age > maxAgeH) continue;
    items.push({ title, age_h: Math.max(0, Math.round(age)) });
  }
  items.sort((a, b) => a.age_h - b.age_h);
  const seen = new Set();
  return items.filter((i) => (seen.has(i.title) ? false : seen.add(i.title))).slice(0, max);
}

// ---------------- network reads (cached; every failure becomes "no signal")

function cached(dir, name, ttlMs, fn) {
  return async () => {
    const f = dir ? path.join(dir, `signal-${name}.json`) : null;
    if (f) { try { const c = JSON.parse(fs.readFileSync(f, 'utf8')); if (Date.now() - c.at < ttlMs) return c.value; } catch { /* no cache */ } }
    const value = await fn();
    if (f && value?.available) { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(f, JSON.stringify({ at: Date.now(), value })); } catch { /* cache is optional */ } }
    return value;
  };
}

/** Pool swap prices over the last `hours` (mirror node: a topic filter needs a timestamp range). At most `maxPages` x 100 logs. */
export async function readPoolPoints({ hours = 72, maxPages = 8, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const pts = [];
  let url = `${MIRROR}/api/v1/contracts/${POOL_CONTRACT}/results/logs?order=desc&limit=100&topic0=${SWAP_TOPIC}&timestamp=gte:${nowSec - hours * 3600}&timestamp=lte:${nowSec}`;
  for (let i = 0; url && i < maxPages; i++) {
    const r = await getJson(url, undefined, 3);
    for (const l of r.logs || []) { const p = parseSwapLog(l); if (p) pts.push(p); }
    url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
  }
  // the price before the window opens, so a quiet pool still has a 24 h reference point
  const before = await getJson(`${MIRROR}/api/v1/contracts/${POOL_CONTRACT}/results/logs?order=desc&limit=1&topic0=${SWAP_TOPIC}&timestamp=gte:${nowSec - 7 * 86400}&timestamp=lt:${nowSec - hours * 3600}`, undefined, 2).catch(() => null);
  for (const l of before?.logs || []) { const p = parseSwapLog(l); if (p) pts.push(p); }
  return pts;
}

async function usdPerHbar(ts) {
  const r = await getJson(`${MIRROR}/api/v1/network/exchangerate${ts ? `?timestamp=${ts}` : ''}`, undefined, 3);
  const c = r.current_rate; const v = c.cent_equivalent / c.hbar_equivalent / 100;
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Fetch with a byte cap (the body is read as a stream and cut off). */
async function fetchCapped(url, cap = 1_000_000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 (treasury-signals)' } });
  if (!r.ok) throw new Error(`${r.status}`);
  const ct = r.headers.get('content-type') || '';
  if (!/xml|rss/i.test(ct)) throw new Error(`unexpected content-type ${ct.slice(0, 40)}`);
  const chunks = []; let n = 0;
  for await (const c of r.body) { n += c.length; if (n > cap) break; chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * All signals, each fail-closed. cacheDir: where to cache (data dir). headlines: false to skip the news read.
 * @returns { at, pool, hbar_usd, headlines }
 */
export async function readSignals({ cacheDir = null, headlines = true, now = Date.now() } = {}) {
  const nowSec = Math.floor(now / 1000);
  const safe = async (fn, name) => { try { return await fn(); } catch (e) { return { available: false, why: `${name} read failed: ${String(e.message).slice(0, 80)}` }; } };
  const [pool, rate, news] = await Promise.all([
    safe(cached(cacheDir, 'pool', 10 * 60e3, async () => poolSignals(await readPoolPoints({ nowSec }), nowSec)), 'pool'),
    safe(cached(cacheDir, 'rate', 10 * 60e3, async () => rateSignals({ now: await usdPerHbar(null), h6: await usdPerHbar(nowSec - 6 * 3600), h24: await usdPerHbar(nowSec - 24 * 3600) })), 'exchange rate'),
    headlines ? safe(cached(cacheDir, 'news', 30 * 60e3, async () => {
      const items = parseHeadlines(await fetchCapped(NEWS_URL), now);
      return items.length ? { available: true, source: 'Google News RSS (keyless)', items, flags: headlineFlags(items.map((i) => i.title)) } : { available: false, why: 'no headlines in the last 48 h' };
    }), 'headlines') : { available: false, why: 'headlines off' },
  ]);
  return { at: new Date(now).toISOString(), pool, hbar_usd: rate, headlines: news };
}

/** A compact one-line form for the trail (numbers only; no headline text goes on chain). */
export function signalsCompact(sig, risk) {
  const p = sig?.pool || {}, h = sig?.hbar_usd || {}, n = sig?.headlines || {};
  return {
    t6: p.available ? p.sauce_in_hbar_trend_6h_pct : null, t24: p.available ? p.sauce_in_hbar_trend_24h_pct : null,
    vol: p.available ? p.realised_vol_24h_pct : null, hbar24: h.available ? h.hbar_usd_24h_pct : null,
    news: n.available ? `${n.flags.negative}-/${n.flags.positive}+` : null,
    ...(risk ? { risk: risk.ok ? `${risk.regime}:${risk.score}@${risk.seq}` : null } : {}),
  };
}

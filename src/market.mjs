// Live market data, read-only: SaucerSwap V2 QuoterV2 through the mirror node (eth_call style), pool state and
// hourly candles from the SaucerSwap testnet API, and the HBAR/USD rate from the mirror node. No keys involved.
// Everything returned is numbers: token names and memos from the network never reach the model.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first'); // this network's IPv6 route times out
import { Interface, solidityPacked } from 'ethers';

export const MIRROR = 'https://testnet.mirrornode.hedera.com';
export const SS_API = 'https://test-api.saucerswap.finance';
export const IDS = { router: '0.0.1414040', quoter: '0.0.1390002', whbar: '0.0.15058', sauce: '0.0.1183558', fee: 3000, pool: 1 };
export const DEC = { HBAR: 8, SAUCE: 6 };
export const TOKEN = { HBAR: IDS.whbar, SAUCE: IDS.sauce };
export const longZero = (id) => '0x' + BigInt(id.split('.')[2]).toString(16).padStart(40, '0');

const quoterIface = new Interface(['function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)']);
export const pathFor = (from, to) => solidityPacked(['address', 'uint24', 'address'], [longZero(TOKEN[from]), IDS.fee, longZero(TOKEN[to])]);

export async function getJson(url, init, tries = 5) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) { if (i >= tries - 1) throw e; await new Promise((s) => setTimeout(s, 1500 * (i + 1))); }
  }
}
export const ethCall = (body) => getJson(`${MIRROR}/api/v1/contracts/call`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ block: 'latest', estimate: false, ...body }),
});

/** Live quote: amount (human units of `from`) -> { out (human units of `to`), raw } */
export async function quote(from, to, amount) {
  const raw = BigInt(Math.round(amount * 10 ** DEC[from]));
  const r = await ethCall({ to: longZero(IDS.quoter), data: quoterIface.encodeFunctionData('quoteExactInput', [pathFor(from, to), raw]) });
  const out = quoterIface.decodeFunctionResult('quoteExactInput', r.result).amountOut;
  return { in_raw: raw, out_raw: out, out: Number(out) / 10 ** DEC[to] };
}

/** A compact numeric snapshot for the model and the co-sign page. */
export async function snapshot() {
  const [pools, candles, rate] = await Promise.all([
    getJson(`${SS_API}/v2/pools`),
    getJson(`${SS_API}/tokens/prices/${TOKEN.SAUCE}?interval=HOUR&from=${Math.floor(Date.now() / 1000) - 7 * 86400}&to=${Math.floor(Date.now() / 1000)}`).catch(() => []),
    getJson(`${MIRROR}/api/v1/network/exchangerate`),
  ]);
  const pool = pools.find((p) => p.id === IDS.pool);
  const hbarUsd = rate.current_rate.cent_equivalent / rate.current_rate.hbar_equivalent / 100;
  const q1 = await quote('HBAR', 'SAUCE', 1);
  const closes = (Array.isArray(candles) ? candles : []).map((c) => Number(c.closeUsd)).filter(Number.isFinite);
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const sauceUsd = Number(pool?.tokenB?.priceUsd) || null;
  // testnet candles are often junk (thin, fake trades): only pass them on when they are self-consistent
  const sane = closes.length >= 25 && sauceUsd && closes.every((c) => c > sauceUsd / 3 && c < sauceUsd * 3);
  return {
    at: new Date().toISOString(),
    hbar_usd: +hbarUsd.toFixed(5),
    sauce_per_hbar: +q1.out.toFixed(6),
    sauce_usd_7d_avg: sane ? +avg(closes).toFixed(5) : null,
    sauce_usd_24h_change_pct: sane ? +((closes.at(-1) / closes.at(-25) - 1) * 100).toFixed(2) : null,
    candles_7d: closes.length,
    pool_liquidity: pool ? Number(pool.liquidity) : null,
    pool_tick: pool?.tickCurrent ?? null,
  };
}

/** Gas price for contract calls in tinybar per gas (mirror /network/fees). Informational: shown to the model and the owner. */
export async function gasPriceTinybar() {
  const f = await getJson(`${MIRROR}/api/v1/network/fees`, undefined, 3).catch(() => null);
  const g = f?.fees?.find((x) => x.transaction_type === 'ContractCall')?.gas;
  return Number.isFinite(g) && g > 0 && g < 100000 ? g : null;
}

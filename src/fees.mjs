// Network cost of a move and the route it takes (policy v2: R10 fee share, R11 autonomy tier). Pure functions: the guard, the options
// generator and verify-claims use the same arithmetic.
//   cosign route:      ScheduleCreate of a contract call ($0.10 in the Hedera fee schedule) + the owner's ScheduleSign + the swap's gas
//   autonomous route:  the agent's own swap (gas) + the approved transfer that pays the agent back from the treasury's allowance
// Gas is billed on the gas LIMIT at the live gas price (the treasury's 4 Dec buy: limit 450,000 x 177 tinybar = 0.7965 HBAR charged,
// 183,240 used), so the limit is part of the cost and is kept tight.

/** Gas limit for a buy: the mirror node's estimate from the sender's own address + 15%, clamped to the policy's floor and ceiling. */
export function buyGasLimit(estimate, fees) {
  const lo = fees?.buy_gas_limit_min ?? 220_000, hi = fees?.buy_gas_limit_max ?? 300_000;
  return Number.isFinite(estimate) && estimate > 0 ? Math.min(hi, Math.max(lo, Math.ceil(estimate * 1.15))) : hi;
}

/**
 * Upper-bound network fee for a move, in HBAR.
 * @param route 'cosign' | 'autonomous'; direction 'buy' | 'sell'
 * @param inputs { gas_price_tinybar, hbar_usd, buy_gas_limit? }
 * @returns { fee_hbar, parts } or { fee_hbar: null, why } when an input is missing (fail closed: R10 refuses)
 */
export function moveFeeHbar({ route, direction, fees, inputs }) {
  const g = inputs?.gas_price_tinybar, usd = inputs?.hbar_usd;
  if (!(g > 0 && g < 100_000) || !(usd > 0) || !fees) return { fee_hbar: null, why: 'no gas price or exchange rate' };
  const gas = direction === 'buy' ? (inputs.buy_gas_limit || fees.buy_gas_limit_max) : fees.sell_gas_limit;
  const parts = { swap_gas: (gas * g) / 1e8 };
  if (route === 'cosign') { parts.schedule_create = fees.schedule_create_usd / usd; parts.schedule_sign = fees.schedule_sign_usd / usd; }
  else if (route === 'autonomous') parts.approved_transfer = fees.transfer_usd / usd;
  else return { fee_hbar: null, why: `unknown route ${route}` };
  const fee = Object.values(parts).reduce((a, b) => a + b, 0);
  return { fee_hbar: +fee.toFixed(6), gas_limit: gas, parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, +v.toFixed(6)])) };
}

/**
 * The route for a move of `hbarValue` (policy v2, R11). Decided in code, never by the model.
 * @param allowance { granted_hbar, remaining_hbar } read from the mirror node (null: no allowance on the ledger)
 * @returns { route: 'autonomous'|'cosign', why }
 */
export function routeFor({ policy, from, to, hbarValue, allowance }) {
  const A = policy.autonomy;
  if (!A) return { route: 'cosign', why: 'no autonomy tier in this policy' };
  if (!A.directions.includes(`${from}->${to}`)) return { route: 'cosign', why: `${from}->${to} is not in the autonomy tier` };
  if (!(hbarValue <= A.max_move_hbar)) return { route: 'cosign', why: `${+hbarValue.toFixed(4)} HBAR > tier ${A.max_move_hbar}` };
  if (!allowance || !(allowance.granted_hbar > 0)) return { route: 'cosign', why: 'no allowance on the ledger' };
  if (allowance.granted_hbar > A.max_allowance_hbar + 1e-9) return { route: 'cosign', why: `allowance ${allowance.granted_hbar} HBAR above the policy cap ${A.max_allowance_hbar}` };
  if (!(allowance.remaining_hbar >= hbarValue)) return { route: 'cosign', why: `allowance left ${allowance.remaining_hbar} HBAR < ${+hbarValue.toFixed(4)}` };
  return { route: 'autonomous', why: `within the tier (<= ${A.max_move_hbar} HBAR) and the allowance (${allowance.remaining_hbar} HBAR left)` };
}

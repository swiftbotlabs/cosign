// The risk agent: a second, separate agent with its own Hedera account, key and HCS topic. It reads the market itself, classifies the
// regime, signs the signal with its own key and publishes it on its own topic (scripts/risk-agent.mjs). Cosign reads the newest signal,
// checks it (payer = the risk agent's account, topic submit key = its key, signature valid, fresh), pays for it per signal with a small
// HBAR transfer whose memo names the signal's topic and sequence number, and cites it in its decision.
// Pure parts (scoring, signing format, verification) are tested in test/risk.test.mjs.
import { createHash } from 'node:crypto';
import { PublicKey } from '@hiero-ledger/sdk';
import { MIRROR, getJson } from './market.mjs';

export const RISK_PRICE_HBAR = 0.01;      // what Cosign pays per signal it uses
export const RISK_VALID_MIN = 90;         // a signal older than this is not used (and not paid)
export const REGIMES = ['calm', 'trending-up', 'trending-down', 'volatile', 'stressed', 'unknown'];

const canon = (v) => Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`
  : JSON.stringify(v);
/** The bytes the risk agent signs: sha256 of the canonical JSON of the message without its `sig` field. */
export const signedBytes = (body) => { const { sig, ...rest } = body; return createHash('sha256').update(canon(rest)).digest(); };

/** Regime and a 0-100 risk score from the signals (src/signals.mjs readSignals). Deterministic, so anyone can recompute it. */
export function scoreRisk(sig) {
  const p = sig?.pool || {}, h = sig?.hbar_usd || {}, n = sig?.headlines || {};
  const basis = {
    t6: p.available ? p.sauce_in_hbar_trend_6h_pct : null, t24: p.available ? p.sauce_in_hbar_trend_24h_pct : null,
    vol: p.available ? p.realised_vol_24h_pct : null, hbar24: h.available ? h.hbar_usd_24h_pct : null,
    neg: n.available ? n.flags.negative : null, pos: n.available ? n.flags.positive : null,
  };
  if (!p.available) return { regime: 'unknown', score: null, basis };
  const vol = basis.vol ?? 0, t24 = basis.t24 ?? 0;
  const score = Math.max(0, Math.min(100, Math.round(vol * 4 + Math.max(0, -t24) * 3 + Math.abs(basis.hbar24 ?? 0) * 2 + (basis.neg ?? 0) * 10)));
  const regime = score >= 60 || (basis.neg ?? 0) >= 2 ? 'stressed'
    : t24 <= -3 ? 'trending-down' : t24 >= 3 ? 'trending-up' : vol >= 6 ? 'volatile' : 'calm';
  return { regime, score, basis };
}

/** The signal message (before signing). */
export function riskMessage(scored, at = new Date().toISOString()) {
  return { v: 1, app: 'cosign-risk', type: 'signal', at, regime: scored.regime, score: scored.score, basis: scored.basis, valid_min: RISK_VALID_MIN };
}
export async function signRisk(body, key) { return { ...body, sig: Buffer.from(await key.sign(signedBytes(body))).toString('hex') }; }

/** Check one parsed message against the risk agent's public key (raw compressed ECDSA hex). */
export function verifyRisk(body, publicKeyHex) {
  try {
    if (!body || body.app !== 'cosign-risk' || body.type !== 'signal' || !REGIMES.includes(body.regime) || typeof body.sig !== 'string' || !/^[0-9a-f]{128}$/.test(body.sig)) return false;
    // field types too: these values reach the prompt and the trail
    if (!(body.score === null || (Number.isInteger(body.score) && body.score >= 0 && body.score <= 100))) return false;
    if (!(Number.isFinite(body.valid_min) && body.valid_min > 0 && body.valid_min <= RISK_VALID_MIN)) return false;
    if (body.basis != null && (typeof body.basis !== 'object' || Array.isArray(body.basis) || Object.keys(body.basis).length > 12
      || !Object.entries(body.basis).every(([k, v]) => /^[a-z0-9_]{1,40}$/.test(k) && (v == null || Number.isFinite(v))))) return false;
    return PublicKey.fromStringECDSA(publicKeyHex).verify(signedBytes(body), Buffer.from(body.sig, 'hex'));
  } catch { return false; }
}

/**
 * The newest usable signal on the risk agent's topic.
 * @param cfg { account, topic, public_key } (data/risk.json, public values only)
 * @returns { ok: true, regime, score, basis, seq, ts, age_min, topic, account } or { ok: false, why }
 */
export async function readRiskSignal(cfg, now = Date.now()) {
  if (!cfg?.topic || !cfg?.account || !cfg?.public_key) return { ok: false, why: 'no risk agent configured' };
  try {
    const t = await getJson(`${MIRROR}/api/v1/topics/${cfg.topic}`, undefined, 2);
    if (t.submit_key?.key !== cfg.public_key) return { ok: false, why: 'risk topic submit key is not the risk agent key' };
    const r = await getJson(`${MIRROR}/api/v1/topics/${cfg.topic}/messages?order=desc&limit=5`, undefined, 2);
    for (const m of r.messages || []) {
      let body; try { body = JSON.parse(Buffer.from(m.message, 'base64').toString('utf8')); } catch { continue; }
      if (body?.type !== 'signal') continue;
      if (m.payer_account_id !== cfg.account) return { ok: false, why: `newest signal paid by ${m.payer_account_id}, not the risk agent` };
      if (!verifyRisk(body, cfg.public_key)) return { ok: false, why: `signal #${m.sequence_number}: bad signature` };
      const age = (now / 1000 - Number(String(m.consensus_timestamp).split('.')[0])) / 60;
      if (!(age <= Math.min(RISK_VALID_MIN, body.valid_min))) return { ok: false, why: `newest signal #${m.sequence_number} is ${Math.round(age)} min old` };
      return { ok: true, regime: body.regime, score: body.score, basis: body.basis, seq: m.sequence_number, ts: m.consensus_timestamp, age_min: Math.round(age), topic: cfg.topic, account: cfg.account };
    }
    return { ok: false, why: 'no signal on the risk topic yet' };
  } catch (e) { return { ok: false, why: `risk topic read failed: ${String(e.message).slice(0, 60)}` }; }
}

/** The memo of the payment for one signal (<= 100 bytes): verify-claims matches it to the signal. */
export const riskPaymentMemo = (topic, seq) => `cosign pays risk signal ${topic}#${seq}`;

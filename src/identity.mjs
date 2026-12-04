// On-chain agent identity, pure functions (unit-tested in test/identity.test.mjs; scripts/identity.mjs registers and checks).
//
// HCS-14 (Universal Agent ID, https://hol.org/docs/standards/hcs-14), AID form: SHA-384 over the canonical JSON of exactly six
// fields (registry, name, version, protocol, nativeId, skills), strings trimmed, registry and protocol lowercased, skills sorted
// ascending, object keys in alphabetical order; the digest Base58-encoded (Bitcoin alphabet). Then
//   uaid:aid:<base58>;uid=0;registry=self;proto=rest;nativeId=hedera:testnet:0.0.11689387
// (parameter order uid, registry, proto, nativeId as the spec requires; registry "self" = a self-sovereign agent; nativeId CAIP-10).
// HCS-14 itself needs no transaction: anyone can re-derive the id from the inputs. It is published in an HCS-11 profile
// (https://hol.org/docs/standards/hcs-11: the account memo "hcs-11:hcs://1/<topic>" points to the profile; the profile carries a
// top-level uaid), stored per HCS-1 (https://hol.org/docs/standards/hcs-1): zstd-compressed, base64, chunks {"o","c"} of at most
// 1024 bytes, the first prefixed "data:application/json;base64,", on a topic whose memo is "<sha256 of the file>:zstd:base64",
// with a submit key and no admin key.
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';

export const COSIGN = Object.freeze({ network: 'testnet', agent: '0.0.11689387', treasury: '0.0.11717257', trail: '0.0.11717630' });

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** Base58 (Bitcoin alphabet); leading zero bytes become '1'. */
export function base58(bytes) {
  const b = Buffer.from(bytes);
  let n = BigInt('0x' + (b.toString('hex') || '0')), out = '';
  while (n > 0n) { out = ALPHABET[Number(n % 58n)] + out; n /= 58n; }
  for (const x of b) { if (x !== 0) break; out = '1' + out; }
  return out;
}

const sortKeys = (v) => Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v;

/** The six hashed fields, normalised as HCS-14 says. Throws on a missing or malformed field. */
export function canonicalAid(input) {
  const s = (k) => { const v = input?.[k]; if (typeof v !== 'string' || !v.trim()) throw new Error(`HCS-14: ${k} is required`); return v.trim(); };
  const skills = input?.skills;
  if (!Array.isArray(skills) || skills.some((x) => !Number.isInteger(x) || x < 0 || (x >= 40 && x < 100))) throw new Error('HCS-14: skills must be integers (0-39 or OASF >= 100)');
  return sortKeys({ registry: s('registry').toLowerCase(), name: s('name'), version: s('version'), protocol: s('protocol').toLowerCase(), nativeId: s('nativeId'), skills: [...skills].sort((a, b) => a - b) });
}
export const canonicalJson = (input) => JSON.stringify(canonicalAid(input));

/** uaid:aid:<base58(sha384(canonical json))>;uid=..;registry=..;proto=..;nativeId=.. */
export function uaidAid(input, { uid = '0' } = {}) {
  const c = canonicalAid(input);
  const id = base58(createHash('sha384').update(JSON.stringify(c), 'utf8').digest());
  for (const v of [uid, c.registry, c.protocol, c.nativeId]) if (/[;?#\s]/.test(v)) throw new Error('HCS-14: parameter values may not contain ; ? # or spaces');
  return `uaid:aid:${id};uid=${uid};registry=${c.registry};proto=${c.protocol};nativeId=${c.nativeId}`;
}

/** The Cosign agent's identity inputs (what is hashed). */
export function cosignAidInputs({ version = '0.1.0' } = {}) {
  return { registry: 'self', name: 'Cosign', version, protocol: 'rest', nativeId: `hedera:${COSIGN.network}:${COSIGN.agent}`, skills: [9, 10, 18] };
}

/** HCS-11 AI agent profile (type 1) with the top-level uaid, and the facts a verifier needs in properties. */
export function cosignProfile({ policyHash, policyName, model = 'gemini-3-flash-preview (fallbacks gemini-flash-latest, openai/gpt-oss-120b)', version = '0.1.0' }) {
  if (!/^[0-9a-f]{64}$/.test(policyHash)) throw new Error('policy hash must be 64 hex chars');
  const inputs = cosignAidInputs({ version });
  return {
    version: '1.0',
    type: 1,
    display_name: 'Cosign',
    uaid: uaidAid(inputs),
    alias: 'cosign_treasury_agent',
    bio: 'Treasury agent on Hedera testnet. Proposes SaucerSwap moves for a 2-of-2 treasury; the owner co-signs every move.',
    properties: {
      network: `hedera:${COSIGN.network}`,
      operator_account: COSIGN.agent,
      treasury: COSIGN.treasury,
      treasury_key: 'threshold 2 of 2: agent key + owner key',
      decision_trail_topic: COSIGN.trail,
      policy_name: policyName,
      policy_sha256: policyHash,
      uaid_inputs: inputs,
    },
    aiAgent: { type: 1, capabilities: [9, 10, 18], model, creator: 'Swift Bot Labs' },
  };
}

export const PREFIX = 'data:application/json;base64,';
/** HCS-1 encoding of a JSON file: { memo, chunks: [{o, c}], sha256, bytes }. Every chunk message <= 1024 bytes. */
export function hcs1Encode(obj, { chunkChars = 900 } = {}) {
  const file = Buffer.from(JSON.stringify(obj), 'utf8');
  const sha256 = createHash('sha256').update(file).digest('hex');
  const b64 = zlib.zstdCompressSync(file, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 10 } }).toString('base64');
  const chunks = [];
  for (let i = 0, o = 0; i < b64.length; o++) {
    const room = chunkChars - (o === 0 ? PREFIX.length : 0);
    chunks.push({ o, c: (o === 0 ? PREFIX : '') + b64.slice(i, i + room) });
    i += room;
  }
  for (const ch of chunks) if (Buffer.byteLength(JSON.stringify(ch)) > 1024) throw new Error('HCS-1 chunk over 1024 bytes');
  return { memo: `${sha256}:zstd:base64`, chunks, sha256, bytes: file.length };
}

/** HCS-1 decoding: sort by o, join, strip the data prefix, base64 -> zstd -> bytes; the sha256 must match the topic memo. */
export function hcs1Decode(messages, memo) {
  const m = /^([0-9a-f]{64}):(zstd|brotli):base64$/.exec(String(memo || ''));
  if (!m) throw new Error('HCS-1: topic memo is not <sha256>:<zstd|brotli>:base64');
  const parts = messages.filter((x) => x && Number.isInteger(x.o) && typeof x.c === 'string').sort((a, b) => a.o - b.o);
  if (!parts.length || parts.some((p, i) => p.o !== i)) throw new Error('HCS-1: chunks missing or out of order');
  let joined = parts.map((p) => p.c).join('');
  const pre = /^data:[a-z0-9.+/-]{1,80};base64,/i.exec(joined);
  if (pre) joined = joined.slice(pre[0].length);
  const comp = Buffer.from(joined, 'base64');
  const file = m[2] === 'zstd' ? zlib.zstdDecompressSync(comp, { maxOutputLength: 1 << 20 }) : zlib.brotliDecompressSync(comp, { maxOutputLength: 1 << 20 });
  const sha = createHash('sha256').update(file).digest('hex');
  if (sha !== m[1]) throw new Error(`HCS-1: sha256 ${sha.slice(0, 12)}… does not match the topic memo ${m[1].slice(0, 12)}…`);
  return { file, mime: pre ? pre[0].slice(5, -8) : null, sha256: sha };
}

/** Checks a decoded profile: the uaid re-derives from its own inputs, names the agent account, and the facts match. */
export function checkProfile(profile, { policyHash }) {
  const errs = [];
  const p = profile?.properties || {};
  let again = null;
  try { again = uaidAid(p.uaid_inputs || {}); } catch (e) { errs.push(e.message); }
  if (again && again !== profile.uaid) errs.push('uaid does not re-derive from uaid_inputs');
  if (!String(profile?.uaid || '').includes(`nativeId=hedera:${COSIGN.network}:${COSIGN.agent}`)) errs.push('uaid nativeId is not the agent account');
  if (profile?.type !== 1 || !profile?.aiAgent || !Array.isArray(profile.aiAgent.capabilities) || typeof profile.aiAgent.model !== 'string') errs.push('not an HCS-11 AI agent profile');
  if (!profile?.version || !profile?.display_name) errs.push('HCS-11 base fields missing');
  if (p.treasury !== COSIGN.treasury || p.decision_trail_topic !== COSIGN.trail) errs.push('treasury/trail do not match');
  if (policyHash && p.policy_sha256 !== policyHash) errs.push('policy hash differs from policy.json');
  return { ok: errs.length === 0, errors: errs };
}

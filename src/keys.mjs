// Hedera Key protobuf, decoded without the SDK so a sceptic can read it: Key field 5 = ThresholdKey { 1 threshold, 2 KeyList },
// KeyList { 1 repeated Key }, Key field 7 = ECDSA secp256k1 public key (33 bytes compressed). Used by scripts/verify-claims.mjs.
export function fields(buf) {
  const out = []; let i = 0;
  const varint = () => { let x = 0n, s = 0n; for (;;) { const b = buf[i++]; if (b === undefined) throw new Error('truncated'); x |= BigInt(b & 0x7f) << s; if (!(b & 0x80)) return x; s += 7n; } };
  while (i < buf.length) {
    const tag = Number(varint()), f = tag >> 3, w = tag & 7;
    if (w === 0) out.push([f, varint()]);
    else if (w === 2) { const n = Number(varint()); if (i + n > buf.length) throw new Error("truncated"); out.push([f, buf.subarray(i, i + n)]); i += n; }
    else throw new Error(`wire type ${w}`);
  }
  return out;
}
export function thresholdKey(hex) {
  const top = fields(Buffer.from(hex, 'hex'));
  const tk = top.find(([f]) => f === 5); if (!tk) return null;
  const inner = fields(tk[1]);
  const threshold = Number(inner.find(([f]) => f === 1)?.[1] ?? 0);
  const list = inner.find(([f]) => f === 2)?.[1];
  const keys = list ? fields(list).filter(([f]) => f === 1).map(([, k]) => fields(k).find(([f]) => f === 7)?.[1]?.toString('hex') ?? 'other') : [];
  return { threshold, keys };
}


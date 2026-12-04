import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { base58, canonicalJson, uaidAid, cosignAidInputs, cosignProfile, hcs1Encode, hcs1Decode, checkProfile, COSIGN } from '../src/identity.mjs';
import { policyHash } from '../src/policy.mjs';

const policy = JSON.parse(fs.readFileSync(new URL('../policy.json', import.meta.url)));
const PH = policyHash(policy);

test('base58: Bitcoin alphabet vectors, leading zeros', () => {
  assert.equal(base58(Buffer.from('hello world')), 'StV1DL6CwTryKyV');
  assert.equal(base58(Buffer.from([0, 0, 1])), '112');
  assert.equal(base58(Buffer.from([0])), '1');
});
test('HCS-14 canonical JSON: six fields, sorted keys, trimmed, registry/protocol lowercased, skills ascending', () => {
  const a = canonicalJson({ skills: [18, 9, 10], nativeId: ' hedera:testnet:0.0.1 ', protocol: 'REST', version: '1.0.0', name: 'Cosign', registry: 'Self', extra: 'ignored' });
  assert.equal(a, '{"name":"Cosign","nativeId":"hedera:testnet:0.0.1","protocol":"rest","registry":"self","skills":[9,10,18],"version":"1.0.0"}');
});
test('uaid: deterministic, order-independent, 48-byte digest in Base58, parameters in spec order', () => {
  const i = cosignAidInputs();
  const u = uaidAid(i);
  assert.equal(u, uaidAid({ ...i, skills: [...i.skills].reverse(), registry: ' SELF ' }));
  assert.match(u, /^uaid:aid:[1-9A-HJ-NP-Za-km-z]{60,66};uid=0;registry=self;proto=rest;nativeId=hedera:testnet:0\.0\.11689387$/);
});
test('uaid: any hashed field change gives a different id (positive control for the check)', () => {
  const i = cosignAidInputs(); const u = uaidAid(i);
  for (const [k, v] of [['name', 'Cosign2'], ['version', '0.1.1'], ['protocol', 'a2a'], ['nativeId', 'hedera:testnet:0.0.1'], ['registry', 'hol'], ['skills', [9, 10]]])
    assert.notEqual(uaidAid({ ...i, [k]: v }).split(';')[0], u.split(';')[0], k);
});
test('uaid: missing fields and reserved skills 40-99 are refused', () => {
  assert.throws(() => uaidAid({ ...cosignAidInputs(), name: ' ' }), /name is required/);
  assert.throws(() => uaidAid({ ...cosignAidInputs(), skills: [9, 50] }), /skills/);
});
test('HCS-1: round trip; memo is sha256:zstd:base64; every chunk message <= 1024 bytes; first chunk carries the data prefix', () => {
  const prof = cosignProfile({ policyHash: PH, policyName: policy.name });
  const e = hcs1Encode(prof);
  assert.match(e.memo, /^[0-9a-f]{64}:zstd:base64$/);
  assert.ok(e.chunks[0].c.startsWith('data:application/json;base64,'));
  for (const c of e.chunks) assert.ok(Buffer.byteLength(JSON.stringify(c)) <= 1024);
  const d = hcs1Decode([...e.chunks].reverse(), e.memo);
  assert.deepEqual(JSON.parse(d.file.toString()), prof);
  assert.equal(d.mime, 'application/json');
  // small chunks: several messages, same file
  const many = hcs1Encode(prof, { chunkChars: 120 });
  assert.ok(many.chunks.length > 3);
  assert.deepEqual(JSON.parse(hcs1Decode(many.chunks, many.memo).file.toString()), prof);
});
test('HCS-1: a tampered chunk, a wrong memo or a missing chunk fails (positive controls)', () => {
  const prof = cosignProfile({ policyHash: PH, policyName: policy.name });
  const e = hcs1Encode(prof, { chunkChars: 120 });
  const otherMemo = hcs1Encode({ ...prof, bio: 'x' }).memo;
  assert.throws(() => hcs1Decode(e.chunks, otherMemo), /does not match/);
  assert.throws(() => hcs1Decode(e.chunks.slice(1), e.memo), /missing/);
  assert.throws(() => hcs1Decode(e.chunks, 'plain memo'), /topic memo/);
  const bad = e.chunks.map((c) => (c.o === 2 ? { ...c, c: c.c.slice(0, -4) + 'AAAA' } : c));
  assert.throws(() => hcs1Decode(bad, e.memo));
});
test('HCS-11 profile: AI agent type, top-level uaid, facts; checkProfile catches a swapped uaid or policy', () => {
  const prof = cosignProfile({ policyHash: PH, policyName: policy.name });
  assert.equal(prof.type, 1); assert.equal(prof.aiAgent.type, 1); assert.deepEqual(prof.aiAgent.capabilities, [9, 10, 18]);
  assert.equal(prof.properties.treasury, COSIGN.treasury); assert.equal(prof.properties.decision_trail_topic, COSIGN.trail);
  assert.equal(checkProfile(prof, { policyHash: PH }).ok, true);
  const other = uaidAid({ ...cosignAidInputs(), name: 'Imposter' });
  assert.equal(checkProfile({ ...prof, uaid: other }, { policyHash: PH }).ok, false);
  assert.equal(checkProfile(prof, { policyHash: 'f'.repeat(64) }).ok, false);
});

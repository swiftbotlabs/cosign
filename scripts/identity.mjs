#!/usr/bin/env node
// The Cosign agent's on-chain identity: an HCS-14 UAID inside an HCS-11 profile stored per HCS-1 (see src/identity.mjs).
//   node scripts/identity.mjs                 dry: print the profile, the UAID, the HCS-1 memo and chunks; nothing is sent
//   COSIGN_LIVE=1 node scripts/identity.mjs   register (resume-safe, state in data/identity.json):
//        1 TopicCreate  memo "<sha256>:zstd:base64", submit key = agent key, NO admin key (HCS-1: the file can never change)
//        2 the profile chunks as HCS messages
//        3 AccountUpdate on the agent account 0.0.11689387: memo "hcs-11:hcs://1/<topic>"
//        4 an "identity" message on the decision trail (uaid, profile, policy hash)
//   node scripts/identity.mjs --check         read-only, no keys: account memo -> topic -> chunks -> sha256 -> profile -> UAID re-derived
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MIRROR, getJson } from '../src/market.mjs';
import { policyHash } from '../src/policy.mjs';
import { COSIGN, cosignProfile, hcs1Encode, hcs1Decode, checkProfile } from '../src/identity.mjs';

const ROOT = new URL('../', import.meta.url);
const policy = JSON.parse(fs.readFileSync(new URL('policy.json', ROOT)));
const PH = policyHash(policy);
const pkg = JSON.parse(fs.readFileSync(new URL('package.json', ROOT)));

/** Read-only check from the mirror node. Returns { ok, lines, uaid, topic }. */
export async function checkIdentity({ account = COSIGN.agent } = {}) {
  const lines = []; const say = (ok, msg) => { lines.push(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); return ok; };
  const acct = await getJson(`${MIRROR}/api/v1/accounts/${account}`);
  const m = /^hcs-11:hcs:\/\/1\/(0\.0\.\d{1,12})$/.exec(acct.memo || '');
  if (!say(!!m, `account ${account} memo points to an HCS-11 profile: "${String(acct.memo || '').slice(0, 60)}"`)) return { ok: false, lines };
  const topic = m[1];
  const t = await getJson(`${MIRROR}/api/v1/topics/${topic}`);
  let ok = say(!t.admin_key && !!t.submit_key, `profile topic ${topic}: no admin key (immutable), submit key set (HCS-1)`);
  ok = say(t.submit_key?.key === acct.key?.key, `profile topic ${topic} submit key = the agent account's key`) && ok;
  const msgs = [];
  let url = `${MIRROR}/api/v1/topics/${topic}/messages?limit=100&order=asc`;
  for (let i = 0; url && i < 5; i++) {
    const r = await getJson(url);
    for (const x of r.messages || []) { try { msgs.push(JSON.parse(Buffer.from(x.message, 'base64').toString('utf8'))); } catch { /* not a chunk */ } }
    url = r.links?.next ? `${MIRROR}${r.links.next}` : null;
  }
  let profile = null;
  try { const d = hcs1Decode(msgs, t.memo); profile = JSON.parse(d.file.toString('utf8')); ok = say(true, `HCS-1 file: ${msgs.length} chunk(s), zstd, sha256 ${d.sha256.slice(0, 16)}… = topic memo`) && ok; }
  catch (e) { return { ok: say(false, `HCS-1 file: ${e.message}`) && false, lines }; }
  const c = checkProfile(profile, { policyHash: PH });
  ok = say(c.ok, `HCS-11 profile: ${c.ok ? `uaid re-derived from its six inputs (SHA-384, Base58): ${profile.uaid}` : c.errors.join('; ')}`) && ok;
  return { ok, lines, uaid: profile?.uaid, topic, profile };
}

async function register() {
  const { LIVE, loadKeys, makeClient, submit, trail } = await import('../src/hedera.mjs');
  const { TopicCreateTransaction, TopicMessageSubmitTransaction, AccountUpdateTransaction, AccountId } = await import('@hiero-ledger/sdk');
  const keys = loadKeys();
  const acct = await getJson(`${MIRROR}/api/v1/accounts/${keys.agentEvm}`);
  if (acct.account !== COSIGN.agent) throw new Error(`the agent key's account is ${acct.account}, expected ${COSIGN.agent}`);
  const state = JSON.parse(fs.readFileSync(new URL('data/state.json', ROOT)));
  if (state.treasury !== COSIGN.treasury || state.topic !== COSIGN.trail) throw new Error('data/state.json does not match the Cosign treasury/trail');
  const profile = cosignProfile({ policyHash: PH, policyName: policy.name, version: pkg.version });
  const enc = hcs1Encode(profile);
  console.log(JSON.stringify(profile, null, 2));
  console.log(`uaid    ${profile.uaid}\nmemo    ${enc.memo}\nchunks  ${enc.chunks.length} (file ${enc.bytes} bytes)`);
  if (!LIVE) { console.log('dry: nothing sent. COSIGN_LIVE=1 to register.'); return; }
  const SF = new URL('data/identity.json', ROOT);
  const st = fs.existsSync(SF) ? JSON.parse(fs.readFileSync(SF)) : {};
  if (st.sha256 && st.sha256 !== enc.sha256) throw new Error('data/identity.json is for a different profile; move it away to register a new one');
  Object.assign(st, { sha256: enc.sha256, uaid: profile.uaid, account: COSIGN.agent });
  const saveSt = () => fs.writeFileSync(SF, JSON.stringify(st, null, 2));
  const client = makeClient(COSIGN.agent, keys.agent);
  try {
    if (!st.topic) {
      // HCS-1: a submit key and NO admin key, so the profile file can never be changed or deleted
      const r = await submit(new TopicCreateTransaction().setSubmitKey(keys.agent.publicKey).setTopicMemo(enc.memo), client, 'profile topic create');
      st.topic = r.receipt.topicId.toString(); st.topic_tx = r.txId; saveSt(); console.log('profile topic', st.topic);
    }
    st.sent = st.sent || [];
    for (const ch of enc.chunks) {
      if (st.sent.includes(ch.o)) continue;
      const tx = new TopicMessageSubmitTransaction().setTopicId(st.topic).setMessage(JSON.stringify(ch)).freezeWith(client);
      await tx.sign(keys.agent);
      await submit(tx, client, `profile chunk ${ch.o}`); st.sent.push(ch.o); saveSt(); console.log('chunk', ch.o, 'sent');
    }
    const memo = `hcs-11:hcs://1/${st.topic}`;
    if (!st.memo_tx) {
      const r = await submit(new AccountUpdateTransaction().setAccountId(AccountId.fromString(COSIGN.agent)).setAccountMemo(memo), client, 'account memo');
      st.memo = memo; st.memo_tx = r.txId; saveSt(); console.log('account memo set:', memo);
    }
    if (!st.trail_seq) {
      const m = await trail({ client, agentKey: keys.agent, topicId: COSIGN.trail, type: 'identity', body: { uaid: profile.uaid, profile: `hcs://1/${st.topic}`, account: COSIGN.agent, standard: 'HCS-14 uaid:aid in an HCS-11 profile (HCS-1)', policy_hash: PH } });
      st.trail_seq = m.seq; st.registered_at = new Date().toISOString(); saveSt(); console.log('trail seq', m.seq);
    }
  } finally { client.close(); }
  console.log('waiting 8 s for the mirror node, then checking'); await new Promise((r) => setTimeout(r, 8000));
  const c = await checkIdentity();
  for (const l of c.lines) console.log(l);
  if (!c.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  (process.argv.includes('--check')
    ? checkIdentity().then((c) => { for (const l of c.lines) console.log(l); if (!c.ok) process.exitCode = 1; })
    : register()
  ).catch((e) => { console.error('FAIL', e.message); process.exit(1); });
}

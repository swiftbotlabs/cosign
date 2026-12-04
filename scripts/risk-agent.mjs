#!/usr/bin/env node
// The risk agent: a second agent, separate from Cosign, with its own account, key and HCS topic. It reads the market itself (pool swaps,
// exchange rate, headlines), scores the regime (src/risk.mjs scoreRisk), signs the signal with its own key and publishes it on its own
// topic. Cosign reads it, checks the signature and pays 0.01 HBAR per signal it uses (memo names the signal), and cites it.
//   COSIGN_LIVE=1 node scripts/risk-agent.mjs create --fund=5   new ECDSA key (written to ~/agent/secrets/hedera_risk_agent.env, mode 600,
//                                                              never printed), new account funded from the operator account, new topic
//                                                              whose submit key is the risk key; public coordinates -> data/risk.json
//   COSIGN_LIVE=1 node scripts/risk-agent.mjs publish           one signal (a timer runs this every hour at :20, ops/cosign-risk.timer)
//   node scripts/risk-agent.mjs publish                          dry: computes and signs the signal, prints it, sends nothing
//   node scripts/risk-agent.mjs status                           read-only: the newest signal on the topic, verified
// One log line per run in <COSIGN_LOOP_DIR>/risk.log; 3 consecutive failures write ALERT and exit 2.
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountCreateTransaction, Client, Hbar, PrivateKey, TopicCreateTransaction, TopicMessageSubmitTransaction, AccountId } from '@hiero-ledger/sdk';
import { LIVE, loadKeys, submit } from '../src/hedera.mjs';
import { MIRROR, getJson } from '../src/market.mjs';
import { readSignals } from '../src/signals.mjs';
import { scoreRisk, riskMessage, signRisk, verifyRisk, readRiskSignal } from '../src/risk.mjs';

const ROOT = new URL('../', import.meta.url);
const DATA = process.env.COSIGN_DATA_DIR ? path.resolve(process.env.COSIGN_DATA_DIR) : new URL('data/', ROOT).pathname;
const CFG = path.join(DATA, 'risk.json');
const SECRET = process.env.RISK_ENV_FILE || path.join(os.homedir(), 'agent/secrets/hedera_risk_agent.env');
const LOGDIR = path.resolve(process.env.COSIGN_LOOP_DIR || '/data/ethglobal-agentic/cosign-loop', LIVE ? '.' : 'dry');
fs.mkdirSync(LOGDIR, { recursive: true });
const LOG = path.join(LOGDIR, 'risk.log'), STATE = path.join(LOGDIR, 'risk-state.json');
const [cmd = 'status', ...rest] = process.argv.slice(2);
const arg = (k) => (rest.find((a) => a.startsWith(`--${k}=`)) || '').split('=')[1];

function readSecret() {
  const st = fs.lstatSync(SECRET);
  if (st.isSymbolicLink()) throw new Error('risk key file is a symlink: refused');
  if ((st.mode & 0o077) !== 0) throw new Error('risk key file must be mode 600');
  const env = Object.fromEntries(fs.readFileSync(SECRET, 'utf8').split('\n').map((l) => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim()]));
  if (!env.RISK_KEY || !/^0\.0\.\d+$/.test(env.RISK_ACCOUNT || '')) throw new Error('risk key file incomplete (RISK_KEY, RISK_ACCOUNT)');
  return { key: PrivateKey.fromStringECDSA(env.RISK_KEY), account: env.RISK_ACCOUNT };
}
const readCfg = () => JSON.parse(fs.readFileSync(CFG, 'utf8'));
const line = (rc, what) => { const l = `${new Date().toISOString()} rc=${rc} mode=${LIVE ? 'live' : 'dry'} ${what}`; fs.appendFileSync(LOG, l + '\n'); console.log(l); };

async function makeTopic(key, account) {
  const client = Client.forTestnet().setOperator(AccountId.fromString(account), key); client.setDefaultMaxTransactionFee(new Hbar(2));
  try {
    const t = await submit(new TopicCreateTransaction().setSubmitKey(key.publicKey).setTopicMemo('Cosign risk agent: signed regime signals'), client, 'risk topic create');
    const cfg = { account, topic: t.receipt.topicId.toString(), public_key: key.publicKey.toStringRaw(), created_at: new Date().toISOString() };
    fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2));
    console.log(`risk agent account ${account}, topic ${cfg.topic} (public key and ids in ${CFG}; the key file was written, not printed)`);
  } finally { client.close(); }
}

async function create() {
  if (fs.existsSync(CFG)) throw new Error(`a risk agent exists already (${CFG}): refusing to make another`);
  if (fs.existsSync(SECRET)) {
    // resume: the account was created but the topic was not (a run cut off in between)
    const { key, account } = readSecret();
    if (!LIVE) { console.log(`dry: would resume: topic for ${account}`); return; }
    return makeTopic(key, account);
  }
  const fund = Number(arg('fund') || 5);
  if (!(fund > 0 && fund <= 10)) throw new Error('--fund must be 0-10 HBAR');
  if (!LIVE) { console.log(`dry: would create a key, an account funded with ${fund} HBAR by the operator account, and a topic; nothing sent`); return; }
  const op = loadKeys(); // the operator (Cosign's account) only pays for the creation; it never holds the risk key's powers
  const opAcct = (await getJson(`${MIRROR}/api/v1/accounts/${op.agentEvm}`)).account;
  const key = PrivateKey.generateECDSA();
  fs.mkdirSync(path.dirname(SECRET), { recursive: true, mode: 0o700 });
  fs.writeFileSync(SECRET, `RISK_KEY=${key.toStringRaw()}\n`, { mode: 0o600, flag: 'wx' });
  const opClient = Client.forTestnet().setOperator(AccountId.fromString(opAcct), op.agent); opClient.setDefaultMaxTransactionFee(new Hbar(5));
  let account;
  try {
    const a = await submit(new AccountCreateTransaction().setKeyWithoutAlias(key.publicKey).setInitialBalance(new Hbar(fund)).setAccountMemo('Cosign risk agent'), opClient, 'risk account create');
    account = a.receipt.accountId.toString();
  } finally { opClient.close(); }
  fs.appendFileSync(SECRET, `RISK_ACCOUNT=${account}\n`);
  await makeTopic(key, account);
}

async function publish() {
  const st = (() => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { fails: 0 }; } })();
  try {
    const sig = await readSignals({ cacheDir: path.join(DATA, 'risk-cache') });
    const scored = scoreRisk(sig);
    if (!LIVE) {
      const k = PrivateKey.generateECDSA(); // dry: a throwaway key, so the shape and the signature check are shown without the real key
      const m = await signRisk(riskMessage(scored), k);
      line(0, `signal=${scored.regime}:${scored.score} verify=${verifyRisk(m, k.publicKey.toStringRaw())} bytes=${Buffer.byteLength(JSON.stringify(m))} (throwaway key; nothing sent)`);
      console.log(JSON.stringify(m)); return;
    }
    const { key, account } = readSecret(); const cfg = readCfg();
    if (cfg.account !== account || cfg.public_key !== key.publicKey.toStringRaw()) throw new Error('data/risk.json does not match the key file');
    const m = await signRisk(riskMessage(scored), key);
    const client = Client.forTestnet().setOperator(AccountId.fromString(account), key); client.setDefaultMaxTransactionFee(new Hbar(1));
    try {
      const tx = new TopicMessageSubmitTransaction().setTopicId(cfg.topic).setMessage(JSON.stringify(m)).freezeWith(client);
      await tx.sign(key);
      const r = await submit(tx, client, 'risk signal');
      st.fails = 0; fs.writeFileSync(STATE, JSON.stringify(st));
      line(0, `signal=${scored.regime}:${scored.score} topic=${cfg.topic} seq=${r.receipt.topicSequenceNumber} basis=${JSON.stringify(scored.basis)}`);
    } finally { client.close(); }
  } catch (e) {
    st.fails = (st.fails || 0) + 1; fs.writeFileSync(STATE, JSON.stringify(st));
    line(1, `error fails=${st.fails}${st.fails >= 3 ? ' ALERT' : ''} why="${String(e.message).replace(/["\n]/g, ' ').slice(0, 160)}"`);
    process.exitCode = st.fails >= 3 ? 2 : 1;
  }
}

async function status() {
  if (!fs.existsSync(CFG)) { console.log('no risk agent yet (run create)'); return; }
  const cfg = readCfg();
  console.log(JSON.stringify({ cfg, newest: await readRiskSignal(cfg) }, null, 2));
}

const run = { create, publish, status }[cmd];
if (!run) { console.error('usage: risk-agent.mjs create --fund=<hbar> | publish | status'); process.exit(2); }
run().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

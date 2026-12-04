// The owner's Reject, end to end inside the agent: record awaiting_owner -> ScheduleDelete for exactly that schedule, signed by the
// agent (the schedule's admin key) -> `reject` on the HCS trail with the schedule id and the delete tx -> record rejected_by_owner.
// Throwaway keys and a throwaway data dir; transactions go to a recording stand-in for `submit`, never to the network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrivateKey, Client, AccountId, ScheduleDeleteTransaction, TopicMessageSubmitTransaction } from '@hiero-ledger/sdk';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosign-reject-'));
const agentKey = PrivateKey.generateECDSA(), ownerKey = PrivateKey.generateECDSA();
fs.writeFileSync(path.join(dir, 'keys.env'), `HEDERA_TESTNET_KEY_A=${agentKey.toStringRaw()}\nHEDERA_TESTNET_KEY_B=${ownerKey.toStringRaw()}\nADDR_A=0x0000000000000000000000000000000000000000\n`, { mode: 0o600 });
process.env.HEDERA_ENV_FILE = path.join(dir, 'keys.env');
process.env.COSIGN_DATA_DIR = path.join(dir, 'data');
delete process.env.COSIGN_LIVE;
const client = Client.forTestnet().setOperator(AccountId.fromString('0.0.1001'), agentKey);
let agent;
const ID = 'p-1000000000001', SCH = '0.0.7777001', TOPIC = '0.0.7777002';
const recPath = () => path.join(dir, 'data', 'proposals', `${ID}.json`);
function plant(status = 'awaiting_owner') {
  fs.mkdirSync(path.join(dir, 'data', 'proposals'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'state.json'), JSON.stringify({ treasury: '0.0.7777000', topic: TOPIC, history: [], paused: null }));
  fs.writeFileSync(recPath(), JSON.stringify({ id: ID, status, proposal: { action: 'swap', from: 'HBAR', to: 'SAUCE', amount: 0.8 }, schedule: { id: SCH, scheduled_tx: '0.0.7777000@1.1' }, trail: [] }));
}
function recorder({ failOn } = {}) {
  const sent = [];
  const send = async (tx, _client, label) => {
    sent.push({ tx, label });
    if (failOn && label.startsWith(failOn)) throw new Error(`${label}: SCHEDULE_ALREADY_EXECUTED`);
    return { txId: `0.0.1001@170000000${sent.length}.000000000`, receipt: { topicSequenceNumber: 41 + sent.length } };
  };
  return { sent, send };
}
const signedBy = (tx, key) => tx._signedTransactions.list.every((st) => st.sigMap.sigPair.some((p) => Buffer.from(p.pubKeyPrefix).equals(Buffer.from(key.publicKey.toBytesRaw()))));

before(async () => { agent = await import('../src/agent.mjs'); });
after(() => { client.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('reject: ScheduleDelete for that schedule, signed by the agent, then the reject message on the trail', async () => {
  plant();
  const { sent, send } = recorder();
  const rec = await agent.rejectProposal(client, ID, { send });
  assert.equal(sent.length, 2);
  const [del, msg] = sent;
  assert.ok(del.tx instanceof ScheduleDeleteTransaction);
  assert.equal(del.tx.scheduleId.toString(), SCH);
  assert.ok(signedBy(del.tx, agentKey), 'delete signed by the agent (admin key)');
  assert.ok(!signedBy(del.tx, ownerKey), 'the owner key is not needed to withdraw');
  assert.ok(msg.tx instanceof TopicMessageSubmitTransaction);
  assert.equal(msg.tx.topicId.toString(), TOPIC);
  const body = JSON.parse(Buffer.from(msg.tx.message).toString('utf8'));
  assert.equal(body.app, 'cosign'); assert.equal(body.type, 'reject'); assert.equal(body.id, ID); assert.equal(body.schedule, SCH);
  assert.equal(body.by, 'owner'); assert.equal(body.delete_tx, '0.0.1001@1700000001.000000000');
  const saved = JSON.parse(fs.readFileSync(recPath()));
  assert.equal(saved.status, 'rejected_by_owner');
  assert.equal(saved.schedule.deleted.tx, '0.0.1001@1700000001.000000000');
  assert.equal(saved.trail.at(-1).type, 'reject'); assert.equal(saved.trail.at(-1).seq, 43);
  assert.equal(rec.status, 'rejected_by_owner');
});

test('reject: if the delete fails (already executed), nothing goes on the trail and the record is unchanged', async () => {
  plant();
  const { sent, send } = recorder({ failOn: 'schedule delete' });
  await assert.rejects(agent.rejectProposal(client, ID, { send }), /SCHEDULE_ALREADY_EXECUTED/);
  assert.equal(sent.length, 1, 'only the delete was attempted');
  assert.equal(JSON.parse(fs.readFileSync(recPath())).status, 'awaiting_owner');
});

test('reject: only a proposal awaiting the owner can be rejected; nothing is sent otherwise', async () => {
  for (const st of ['executed', 'refused_by_guard', 'rejected_by_owner', 'expired']) {
    plant(st);
    const { sent, send } = recorder();
    await assert.rejects(agent.rejectProposal(client, ID, { send }), new RegExp(`is ${st}`));
    assert.equal(sent.length, 0);
  }
  await assert.rejects(agent.rejectProposal(client, '../state', {}), /bad id/);
});

test('reject: the real send path stays behind the send guard (no COSIGN_LIVE)', async () => {
  plant();
  await assert.rejects(agent.rejectProposal(client, ID), /send guard: schedule delete not submitted/);
  assert.equal(JSON.parse(fs.readFileSync(recPath())).status, 'awaiting_owner');
});

// verify-claims' rejection check and its Markdown formatter, on planted ledger data (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRejection, formatter, mirrorTxId } from '../src/claims.mjs';

const AGENT = '0.0.100', TREASURY = '0.0.200', SCH = '0.0.300';
const agentKey = '02' + 'aa'.repeat(32), ownerKey = '02' + 'bb'.repeat(32);
const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64');
const ids = { agent: AGENT, treasury: TREASURY, agentKey, ownerKey };
const msg = (seq, ts, body) => ({ seq, ts, payer: AGENT, body: { app: 'cosign', ...body } });
function good() {
  const msgs = [
    msg(1, '1000.000000001', { type: 'policy' }),
    msg(2, '1001.000000001', { type: 'proposal', id: 'p-1', action: 'swap' }),
    msg(3, '1002.000000001', { type: 'scheduled', id: 'p-1', schedule: SCH }),
    msg(4, '1100.000000001', { type: 'reject', id: 'p-1', schedule: SCH, delete_tx: `${AGENT}@1099.5` }),
  ];
  const sch = { schedule_id: SCH, creator_account_id: AGENT, payer_account_id: TREASURY, admin_key: { key: agentKey }, deleted: true, executed_timestamp: null,
    consensus_timestamp: '1002.000000000', signatures: [{ public_key_prefix: b64(agentKey), consensus_timestamp: '1002.000000000' }] };
  const delTx = { name: 'SCHEDULEDELETE', result: 'SUCCESS', entity_id: SCH, transaction_id: `${AGENT}-1099-5`, consensus_timestamp: '1100.000000000' };
  return { rej: msgs[3], msgs, sch, delTx, ids };
}

test('rejection: a clean owner rejection passes every check', () => {
  const r = checkRejection(good());
  assert.ok(r.ok, JSON.stringify(r.checks.filter(([, ok]) => !ok)));
  assert.equal(r.checks.length, 7);
  assert.equal(r.proposal.seq, 2); assert.equal(r.scheduled.seq, 3);
});

// positive controls: each planted lie makes the claim fail
const planted = {
  'schedule executed anyway': (g) => { g.sch.executed_timestamp = '1050.0'; },
  'schedule not deleted': (g) => { g.sch.deleted = false; },
  'owner key signed it': (g) => { g.sch.signatures.push({ public_key_prefix: b64(ownerKey), consensus_timestamp: '1050.0' }); },
  'delete for another schedule': (g) => { g.delTx.entity_id = '0.0.301'; },
  'delete failed': (g) => { g.delTx.result = 'SCHEDULE_ALREADY_EXECUTED'; },
  'no delete found': (g) => { g.delTx = null; },
  'delete paid by someone else': (g) => { g.delTx.transaction_id = '0.0.999-1099-5'; },
  'reject posted before the delete': (g) => { g.delTx.consensus_timestamp = '1200.0'; },
  'no scheduled message on the trail': (g) => { g.msgs.splice(2, 1); },
  'approval after the reject': (g) => { g.msgs.push(msg(5, '1200.0', { type: 'approval', id: 'p-1' })); },
  'not the agent\'s schedule (other admin)': (g) => { g.sch.admin_key = { key: ownerKey }; },
  'payer is not the treasury': (g) => { g.sch.payer_account_id = AGENT; },
  'reject names another schedule': (g) => { g.rej.body.schedule = '0.0.301'; },
};
for (const [name, plant] of Object.entries(planted)) {
  test(`rejection: planted "${name}" fails`, () => {
    const g = good(); plant(g);
    assert.equal(checkRejection(g).ok, false);
  });
}

test('mirrorTxId converts SDK ids and refuses anything else', () => {
  assert.equal(mirrorTxId('0.0.11689387@1796354308.141870475'), '0.0.11689387-1796354308-141870475');
  for (const bad of [null, '', '0.0.1@x', '../x', '0.0.1@1.2/../../']) assert.equal(mirrorTxId(bad), null);
});

test('formatter: text mode prints plain values; Markdown links every time, id and trail number to HashScan', () => {
  const msgs = [msg(7, '1796354312.268528157', { type: 'hold' })];
  const t = formatter({ md: false, msgs });
  assert.equal(t.ts('1796354312.268528157'), '2026-12-04T03:18:32Z');
  assert.equal(t.seq(7), '#7'); assert.equal(t.ent('schedule', SCH), SCH);
  const m = formatter({ md: true, msgs, known: { '0.0.11723203': 'topic' } });
  assert.equal(m.ts('1796354312.268528157'), '[2026-12-04T03:18:32Z](https://hashscan.io/testnet/transaction/1796354312.268528157)');
  assert.equal(m.seq(7), '[#7](https://hashscan.io/testnet/transaction/1796354312.268528157)');
  assert.equal(m.seq(8), '#8'); // unknown sequence: no link
  assert.equal(m.ent('schedule', SCH), `[${SCH}](https://hashscan.io/testnet/schedule/${SCH})`);
  assert.equal(m.ids('memo hcs://1/0.0.11723203 and 0.0.5'), 'memo hcs://1/[0.0.11723203](https://hashscan.io/testnet/topic/0.0.11723203) and 0.0.5');
});

test('formatter: Markdown strips link and HTML syntax from trail-sourced strings (planted injection)', () => {
  const m = formatter({ md: true });
  const s = m.safe('gemini [click](https://evil.example) <img src=x onerror=alert(1)> `code` *b*');
  assert.ok(!/[[\]<>`*]/.test(s), s);
  assert.equal(formatter({ md: false }).safe('[x](y)'), '[x](y)'); // text mode prints as is
});

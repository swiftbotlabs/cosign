// Pure checks used by scripts/verify-claims.mjs (no network here, so the tests can plant bad ledger data).

/** HashScan (testnet) URLs. A consensus timestamp opens the transaction that reached consensus at that moment. */
export const HS = 'https://hashscan.io/testnet';
export const hsUrl = (kind, id) => `${HS}/${kind}/${id}`;

/** "0.0.123@1796.000000042" (SDK transaction id) -> "0.0.123-1796-000000042" (mirror node form), or null. */
export function mirrorTxId(txId) {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(String(txId || ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * An owner rejection on the trail, checked against the ledger.
 *   rej       the trail message { seq, ts, body: { type: 'reject', id, schedule, delete_tx? } }
 *   msgs      every trail message, in order
 *   sch       the schedule from the mirror node (/api/v1/schedules/<id>)
 *   delTx     the ScheduleDelete transaction from the mirror node (or null if it was not found)
 *   ids       { agent, treasury, agentKey, ownerKey }
 * Returns { ok, checks: [[name, ok]], proposal, scheduled } (the trail messages it found for the same proposal).
 */
export function checkRejection({ rej, msgs, sch, delTx, ids }) {
  const id = rej?.body?.id, schId = rej?.body?.schedule;
  const proposal = msgs.find((m) => m.body?.type === 'proposal' && m.body.id === id) || null;
  const scheduled = msgs.find((m) => m.body?.type === 'scheduled' && m.body.id === id && m.body.schedule === schId) || null;
  const sigKeys = (sch?.signatures || []).map((s) => Buffer.from(s.public_key_prefix, 'base64').toString('hex'));
  const checks = [
    ['the reject names a proposal and a schedule', !!(id && schId && sch?.schedule_id === schId)],
    ['the proposal and its schedule are on the trail before the reject', !!(proposal && scheduled && proposal.seq < rej.seq && scheduled.seq < rej.seq)],
    ['the schedule was the agent\'s: created by the agent account, payer = treasury, admin key = agent key',
      !!(sch && sch.creator_account_id === ids.agent && sch.payer_account_id === ids.treasury && sch.admin_key?.key === ids.agentKey)],
    ['the schedule is deleted and was never executed', !!(sch && sch.deleted === true && !sch.executed_timestamp)],
    ['the owner key never signed it', !!(sch && !sigKeys.includes(ids.ownerKey))],
    ['a successful ScheduleDelete for exactly this schedule, paid by the agent account, before the reject was posted',
      !!(delTx && delTx.name === 'SCHEDULEDELETE' && delTx.result === 'SUCCESS' && delTx.entity_id === schId
        && String(delTx.transaction_id || '').startsWith(`${ids.agent}-`) && Number(delTx.consensus_timestamp) <= Number(rej.ts))],
    ['nothing after it: no approval and no reconciliation for this proposal',
      !msgs.some((m) => ['approval', 'reconciliation'].includes(m.body?.type) && m.body.id === id)],
  ];
  return { ok: checks.every(([, ok]) => ok), checks, proposal, scheduled };
}

/**
 * Formatting for verify-claims: plain text for the terminal, or Markdown where every timestamp, id and trail number links to
 * HashScan. Strings that come from the trail are reduced to a safe character set in Markdown (no links or HTML can be injected).
 */
export function formatter({ md, msgs = [], known = {} }) {
  const tsIso = (ts) => new Date(Number(String(ts).split('.')[0]) * 1000).toISOString().replace('.000Z', 'Z');
  const link = (text, url) => (md ? `[${text}](${url})` : text);
  const safe = (s) => (md ? String(s).replace(/[^A-Za-z0-9 .,:;/+%=@()'"…#-]/g, '') : String(s));
  const bySeq = new Map(msgs.map((m) => [m.seq, m]));
  return {
    md, tsIso, link, safe,
    /** a consensus timestamp, shown as ISO, linked to the transaction at that moment */
    ts: (ts) => link(tsIso(ts), hsUrl('transaction', ts)),
    /** an entity id linked to its HashScan page */
    ent: (kind, id) => link(id, hsUrl(kind, id)),
    /** a trail sequence number, linked to that topic message's transaction */
    seq: (n) => { const m = bySeq.get(Number(n)); return m ? link(`#${n}`, hsUrl('transaction', m.ts)) : `#${n}`; },
    /** link the known entity ids inside a line written elsewhere (identity check lines) */
    ids: (line) => (md ? safe(line).replace(/\b0\.0\.\d+\b/g, (id) => (known[id] ? link(id, hsUrl(known[id], id)) : id)) : line),
  };
}

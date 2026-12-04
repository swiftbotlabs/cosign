#!/usr/bin/env node
// Probe the facilitator with a payment that CANNOT settle: the payer account is named, but the transfer is signed with a fresh throwaway key,
// so /verify must refuse it on the payer signature. Shows the request shape gets past the facilitator's schema checks. No money can move:
// /settle is never called. Usage: node scripts/x402v2-probe.mjs [facilitator URL] [payer account] [payTo account]
import { PrivateKey } from '@hiero-ledger/sdk';
import { HTTPFacilitatorClient } from '@x402/core/http';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { cosignHederaSigner, requirementsV2, txIdOf, X402_V2, NETWORK_V2 } from '../src/x402v2.mjs';

const [url = 'https://api.testnet.blocky402.com', payer = '0.0.11689387', payTo = '0.0.11728337'] = process.argv.slice(2);
const fac = new HTTPFacilitatorClient({ url, timeoutMs: 30000 });
const sup = await fac.getSupported();
const kind = (sup.kinds || []).find((k) => k.x402Version === X402_V2 && k.scheme === 'exact' && k.network === NETWORK_V2);
if (!kind) { console.log('facilitator offers no x402 v2 exact hedera:testnet'); process.exit(1); }
const feePayer = kind.extra?.feePayer;
console.log('supported: exact', NETWORK_V2, 'feePayer', feePayer);
const req = requirementsV2({ payTo, feePayer, seq: 1, topic: '0.0.11728338' });
const signer = cosignHederaSigner({ accountId: payer, privateKey: PrivateKey.generateECDSA() });
const { payload } = await new ExactHederaScheme(signer).createPaymentPayload(X402_V2, req);
console.log('signed (throwaway key) tx', txIdOf(payload.transaction));
const pl = { x402Version: X402_V2, resource: { url: 'http://127.0.0.1/signal', description: 'probe', mimeType: 'application/json' }, accepted: req, payload };
try { const v = await fac.verify(pl, req); console.log('verify ->', JSON.stringify(v).slice(0, 300)); }
catch (e) { console.log('verify threw ->', String(e?.message || e).slice(0, 300), e?.invalidReason ? `reason=${e.invalidReason}` : ''); }

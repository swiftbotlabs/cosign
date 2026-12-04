#!/usr/bin/env python3
"""After the first LIVE x402 v2 purchase: rewrite the README's x402 lines to say what is now on chain.
Usage: python3 scripts/readme-x402v2.py <settled tx id 0.0.x@sec.nanos> <consensus ts sec.nanos> <decision id> <trail seq> <signal topic#seq>
Refuses to run on malformed input; every replaced line must exist exactly once (asserts)."""
import re, sys
tx, cons, did, seq, sig = sys.argv[1:6]
assert re.fullmatch(r"0\.0\.\d+@\d+\.\d+", tx) and re.fullmatch(r"\d+\.\d+", cons) and re.fullmatch(r"p-\d+", did) and seq.isdigit() and re.fullmatch(r"0\.0\.\d+#\d+", sig)
fee_payer = tx.split("@")[0]
hs = f"https://hashscan.io/testnet/transaction/{cons}"
p = "README.md"; s = open(p).read()

def rep(a, b):
    global s
    assert s.count(a) == 1, a[:70]
    s = s.replace(a, b)

rep("- **Paid agent-to-agent signal, x402-style** (`scripts/risk-server.mjs`, `src/x402.mjs`).",
    "- **Paid agent-to-agent signal, standard x402 v2** (`scripts/risk-server.mjs` with `COSIGN_X402=2`, `src/x402v2.mjs`). Since 5 Dec the risk\n"
    "  agent's `GET /signal` speaks x402 protocol v2: a `402` with a `PAYMENT-REQUIRED` header (scheme `exact`, network `hedera:testnet`,\n"
    "  asset HBAR `0.0.0`, amount 1,000,000 tinybar, `payTo` = the risk agent, `extra.feePayer` = the facilitator's fee payer, `extra.signal` =\n"
    "  the signal sold). Cosign signs one TransferTransaction with `@x402/hedera`'s `ExactHederaScheme` (agent -> risk agent, exactly the price,\n"
    "  transaction id = the fee payer) and retries with `PAYMENT-SIGNATURE`; the server has the public x402 facilitator\n"
    "  (api.testnet.blocky402.com) `/verify` and `/settle` it, then returns the signed signal with a `PAYMENT-RESPONSE` header. Cosign trusts\n"
    "  the receipt only after it reads the settled transfer on the mirror node (agent debited exactly the price, the facilitator paid the fee),\n"
    f"  and cites the transaction in the decision. First v2 purchase: signal {sig}, decision `{did}` (trail #{seq}), settled by fee payer\n"
    f"  `{fee_payer}`: [{tx}]({hs}). `verify-claims --x402v2 1` checks it. Before that (rounds 4-5) it was the x402-style flow below.\n"
    "- **Earlier: paid agent-to-agent signal, x402-style** (`src/x402.mjs`, still served with `COSIGN_X402` unset).")
rep("| \"Pays for its own data via x402\" | x402-style:",
    f"| \"Pays for its own data via x402\" | **Standard x402 v2** (`exact`, `hedera:testnet`), settled by the public blocky402 facilitator: Cosign signs the transfer with `@x402/hedera`, the facilitator submits it; first purchase [{tx}]({hs}) for signal {sig}, decision `{did}`; `verify-claims --x402v2 1`. Before 5 Dec, x402-style:")
rep("- The paid signal is x402-style, not x402 with a facilitator: the payment is a plain Hedera transfer Cosign submits itself and the\n"
    "  risk agent's server only verifies on the mirror node.",
    "- The paid signal now settles through a third-party x402 facilitator (blocky402, testnet), so it depends on that service being up; if it\n"
    "  is not, the decision reads the same signal from the risk topic and pays nothing over HTTP. The earlier x402-style flow (a plain Hedera\n"
    "  transfer Cosign submitted itself, verified by the server on the mirror node) stays in `src/x402.mjs`.")
open(p, "w").write(s)
print("README x402 v2 lines written")

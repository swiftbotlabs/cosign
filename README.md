# Cosign

A DeFi treasury agent on Hedera that can propose a move but can never make one alone.

The treasury account's key is a **2-of-2 threshold key**: the agent holds one key, the owner holds the other. The agent reads live
SaucerSwap data, asks a model for a proposal, checks it against a written policy in plain code, and wraps the swap in a **scheduled
transaction** that it signs. The swap runs only when the owner co-signs from a phone page that shows the proposal, the reasons, the
live quote and every policy rule. Each step is written to an **HCS topic**, and after execution the agent checks what the ledger says
happened against what it said would happen, pausing itself if they differ.

Status: in development for ETHGlobal Agentic Markets (3-6 Dec 2026). Hedera testnet only.

## How the agent decides
1. **Read the market** (`src/market.mjs`, read-only): a live quote from SaucerSwap V2 QuoterV2 through the mirror node's
   `contracts/call`, the WHBAR/SAUCE pool state, the HBAR/USD rate from the mirror node, and the treasury's balances.
   Only numbers go further: token names and memos from the network never reach the model.
2. **Do the arithmetic in code.** The treasury's SAUCE share and the HBAR amount that would bring it to target are computed before the
   model sees anything, so the model reasons about a decision, not about sums.
3. **Ask the model** (`src/brain.mjs`) for strict JSON: `{action, from, to, amount, reasons[], policy_rules_cited[], expected_out,
   max_slippage, policy_hash}`. Primary Gemini, fallback Groq. The model holds no key and its output is treated as untrusted input.
4. **Check it against the policy** (`src/policy.mjs`, `policy.json`), deterministic code:

   | Rule | Check |
   |---|---|
   | R1 | Only allowed pairs (HBAR <-> SAUCE, pool fee 0.30%) |
   | R2 | At most 2 HBAR per move |
   | R3 | At most 5 HBAR in a rolling 24 hours |
   | R4 | Slippage at most 3% |
   | R5 | At least 30 minutes between moves |
   | R6 | The treasury keeps at least 1 HBAR |
   | R7 | The model's expected output matches the live quote within 0.5% |
   | R8 | Every move is co-signed by the owner (enforced by the network, not by code) |
   | R9 | Target 20% of value in SAUCE: rebalance only outside 15-25%, only toward 20%, and land inside the band |

   Plus schema checks: unknown or missing fields, invented rule ids, control characters in reasons, and a stale policy hash all refuse.
   A refusal is recorded and posted to the trail; nothing is scheduled.
5. **Schedule, don't execute** (`src/hedera.mjs`): `ScheduleCreate` wrapping a `ContractExecute` on the SaucerSwap V2 router, with the
   treasury as payer. The agent's signature is one of two; the network will not run it on that alone. The agent is the schedule's admin,
   so it can withdraw its own proposal but never execute it.
6. **Owner co-signs** on the page (`web/`, `server.mjs`): Approve sends `ScheduleSign` with the owner key and the swap executes;
   Reject withdraws the schedule.
7. **Reconcile** (`src/reconcile.mjs`): the amount the treasury received, read from the mirror node, against the expected output and
   the minimum. Outside 1% or under the minimum: the agent posts `pause` to the trail and refuses to propose until the owner resumes.

## Why a compromised model can't drain it
The worst a prompt-injected or wrong model can do is produce a proposal that the guard refuses, or one that the owner sees on the page
and rejects. Moving funds needs the owner's key, and that requirement is in the account's key on the ledger, not in this code.

## Run it
```
npm ci --ignore-scripts
npm test                                   # guard, scheduler, reconciliation, server (no network sends)
node src/agent.mjs propose                 # dry: live market + model + guard; the scheduled swap is built and signed offline
node server.mjs                            # co-sign page on http://localhost:8891 (approve/reject refuse unless COSIGN_LIVE=1)
COSIGN_LIVE=1 node src/agent.mjs setup     # testnet: 2-of-2 treasury + HCS trail topic + policy hash
COSIGN_LIVE=1 node src/agent.mjs propose   # testnet: proposal posted to HCS, swap scheduled and signed by the agent
COSIGN_LIVE=1 node server.mjs              # owner approves on the page -> ScheduleSign -> swap -> reconciliation
node spike/spike.mjs --dry-run             # the first end-to-end proof, one script
```
Keys: `HEDERA_TESTNET_KEY_A` (agent), `HEDERA_TESTNET_KEY_B` (owner), `ADDR_A` in an env file (`HEDERA_ENV_FILE`). Model keys:
`GEMINI_API_KEY`, `GROQ_API_KEY`.

## Testnet ids
SaucerSwap V2 SwapRouter 0.0.1414040, QuoterV2 0.0.1390002, WHBAR 0.0.15058, SAUCE 0.0.1183558.

## License
MIT. Design notes: [DESIGN.md](DESIGN.md).

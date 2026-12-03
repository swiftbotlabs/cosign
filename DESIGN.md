# Cosign: design (one page, frozen at hour 1)

**What it is.** A treasury agent for a small business on Hedera. It watches live SaucerSwap data, proposes a DeFi move with its reasons, and
can never move funds alone. The treasury account's key is a threshold KeyList (agent key + owner key, 2 of 2). The agent wraps every move in a
scheduled transaction and signs it; the move executes only when the owner co-signs from a phone page that shows the proposal, the live quote,
a simulation and the policy rules it cites. Every step is written to an HCS topic, and the agent reconciles the result against the mirror node.

## Components
| Part | Does | Trust |
|---|---|---|
| Watcher | SaucerSwap V2 pool data + QuoterV2 quotes (mirror `contracts/call`, read-only) + mirror exchange rate | data only |
| Brain (LLM) | Proposes `{action, amount, reasons[], policy_rules_cited[], expected_out, max_slippage}` as strict JSON | untrusted output |
| Policy guard | Plain code. Checks each proposal against `policy.json` (allowed pairs, per-move and per-day limits, slippage cap, cooldown). Rejects anything else. | deterministic |
| Scheduler | `ScheduleCreate` wrapping the swap (`ContractExecute` on SwapRouter, payer = treasury), signed with the agent key only | agent key = 1 of 2 |
| Co-sign page | Phone-first page: proposal, reasons, live quote, simulated outcome, cited rules; Approve -> `ScheduleSign` with the owner key; Reject -> `ScheduleDelete` | owner key = 2 of 2 |
| Trail | One HCS topic (submit key = agent key): policy hash, proposal, approval/reject, execution, reconciliation, pause | public, append-only |
| Reconciler | After execution: expected vs actual from the mirror node; outside tolerance -> post `pause` and stop proposing | |

## Why it is safe
- The agent key alone cannot sign any treasury transaction: the network requires both keys, so a prompt-injected or wrong model can at most
  create a proposal that the owner sees and rejects.
- The LLM never sees a key. Token names and memos from the network are data: they are escaped on the page and never reach the prompt unfiltered.
- The policy document is hashed on HCS at start; every proposal cites that hash, so a judge can check which rules were in force.

## Testnet ids (SaucerSwap V2)
SwapRouter 0.0.1414040, QuoterV2 0.0.1390002, WHBAR token 0.0.15058, SAUCE 0.0.1183558, pool WHBAR/SAUCE fee 3000.

## Build order
1. Spike (12-03): prove the riskiest path on testnet: 2-of-2 treasury, scheduled swap, co-sign, HCS, mirror read-back (`spike/spike.mjs`).
2. Agent loop + policy guard + tests (12-04). 3. Co-sign page, reconciliation, auto-pause, UAID record (12-05). 4. README, video, submit (12-06).

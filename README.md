# Cosign

**A DeFi treasury agent on Hedera that can propose a move but can never make one alone.**

The treasury account's key is a 2-of-2 threshold key: the agent holds one key, the owner holds the other. The agent reads live
SaucerSwap data, decides whether to rebalance and why, checks its own proposal against a written policy in plain code, rehearses
the exact swap read-only, and wraps it in a scheduled transaction that it signs. The swap runs only when the owner co-signs on a
phone page that shows the reasons, the live quote and every policy rule. Every step goes to an HCS topic, and after the swap the
agent checks what the ledger says happened against what it said would happen, pausing itself if they differ.

Hedera testnet. Built for ETHGlobal Agentic Markets (3-6 Dec 2026), Start from Scratch track.

<p align="center"><img src="web/shots/real-executed-390.png" width="300" alt="The owner's page for a real executed proposal: the model's reasons, 9 of 9 policy rules passing, the numbers, the reconciliation and the HCS trail"></p>

## What is on chain (Hedera testnet)

| What | Id | Link |
|---|---|---|
| Treasury, key = threshold 2 of 2 (agent + owner) | `0.0.11717257` | [account](https://hashscan.io/testnet/account/0.0.11717257) |
| Decision trail (HCS topic, submit key = agent) | `0.0.11717630` | [topic](https://hashscan.io/testnet/topic/0.0.11717630) |
| Agent / operator account | `0.0.11689387` | [account](https://hashscan.io/testnet/account/0.0.11689387) |
| SaucerSwap V2 SwapRouter / QuoterV2 | `0.0.1414040` / `0.0.1390002` | pool WHBAR/SAUCE, fee 0.30% |
| Policy in force (sha256 of `policy.json`, posted as trail message #1) | `704bceae…aac6ea` | [trail #1](https://hashscan.io/testnet/topic/0.0.11717630) |

Runs (each row is a proposal record in `data/proposals/` and messages on the trail):

<!-- runs:start -->
| When (UTC) | Proposal | Decision | Guard | Outcome | Links |
|---|---|---|---|---|---|
| 2026-12-03 18:51 | spike (script, no model) | 0.5 HBAR -> SAUCE | n/a | executed after the owner's co-sign: 25.971559 SAUCE | [schedule](https://hashscan.io/testnet/schedule/0.0.11717451), [topic](https://hashscan.io/testnet/topic/0.0.11717493) |
| 2026-12-03 19:14 | `p-1796325281064` (gemini-3-flash-preview) | buy 1.026182 HBAR -> SAUCE (SAUCE was 6.55%), said 53.29355 | pass | executed 19:18, got 53.293513 vs 53.29355 expected (0%) | [schedule](https://hashscan.io/testnet/schedule/0.0.11717730), [swap](https://hashscan.io/testnet/transaction/1796325484.678640301), trail #2-#8 |
| 2026-12-03 20:17 | `p-1796329032589` (gemini-3-flash-preview) | sell 23.73416 SAUCE -> HBAR (SAUCE was 28.55%), said 0.492084 | **refused R7** | nothing scheduled: live quote 0.48909448 | trail #10 |
| 2026-12-03 20:18 | `p-1796329110811` (openai/gpt-oss-120b) | sell 23.75 SAUCE -> HBAR (SAUCE was 28.55%), said 0.4925 | **refused R7** | nothing scheduled: live quote 0.4894209 | trail #11 |
| 2026-12-04 03:18 | `p-1796354288008` (gemini-3-flash-preview) | sell 23.745593 SAUCE -> HBAR (SAUCE was 28.55%), said 0.48947135 | pass, option sell-100 | executed 03:18, got 0.48947135 vs 0.48947135 expected (0%) | [schedule](https://hashscan.io/testnet/schedule/0.0.11722585), [swap](https://hashscan.io/testnet/transaction/1796354312.268528158), trail #12-#15 |
| 2026-12-04 03:50 | `p-1796356226533` (gemini-3-flash-preview) | buy 0.663453 HBAR -> SAUCE (SAUCE was 12.69%), said 31.992779 | pass, option buy-100 | executed 03:51, got 31.992779 vs 31.992779 expected (0%) | [schedule](https://hashscan.io/testnet/schedule/0.0.11722883), [swap](https://hashscan.io/testnet/transaction/1796356262.178439105), trail #17-#20 |
<!-- runs:end -->

Two honest notes from these runs. The first live reconciliation read 0 SAUCE (it looked at the parent transaction's token list; HTS
moves made inside a contract are child records), so the agent paused itself as designed (trail #5, #6); the reader was fixed to use
the contract result, the recheck found 0.000% deviation and lifted the pause (#7, #8). The two refused sells are why the agent now
gets its numbers from code (see step 2 below): the model had priced a sell at the marginal rate of a 1 HBAR buy, which ignores the
second 0.30% pool fee and price impact. The guard caught it both times; nothing was scheduled.

## Architecture

```mermaid
flowchart TD
  A["Live data, read-only<br/>SaucerSwap QuoterV2 via mirror contracts/call,<br/>pool state, HBAR/USD, treasury balances"] --> B["Options, in code<br/>candidate sizes toward the target,<br/>a live quote for each exact amount,<br/>pre-checked against the policy"]
  B --> C["Model (Gemini, Groq fallback)<br/>picks one option or holds,<br/>writes the reasons (strict JSON)"]
  C --> D{"Policy guard, plain code<br/>R1-R9 + schema<br/>against a fresh quote"}
  D -- refused --> T[("HCS trail topic")]
  D -- pass --> E["Dress rehearsal<br/>the exact swap simulated<br/>from the treasury, read-only"]
  E --> F["ScheduleCreate: swap on SaucerSwap V2,<br/>payer = treasury, signed by the agent (1 of 2)"]
  F --> G["Owner's phone page<br/>reasons, rules, numbers, Approve / Reject"]
  G -- "Approve: ScheduleSign with the owner key (2 of 2)" --> H["Network executes the swap"]
  G -- Reject --> X["ScheduleDelete (agent is admin)"]
  H --> R["Reconcile against the mirror node<br/>off by > 1% or under the minimum: pause"]
  F --> T
  G --> T
  R --> T
```

| Part | File | Trust |
|---|---|---|
| Market reader | `src/market.mjs` | read-only, numbers only (token names and memos never reach the model) |
| Options | `src/options.mjs` | code: sizes, quotes, allocation after the move, gas cap |
| Model | `src/brain.mjs` | untrusted output; holds no key |
| Policy guard | `src/policy.mjs`, `policy.json` | deterministic; planted bad proposals for every rule the code enforces (R8 is enforced by the network) |
| Scheduler, co-sign, trail | `src/hedera.mjs` | nothing is sent unless `COSIGN_LIVE=1` |
| Agent CLI | `src/agent.mjs` | `setup`, `propose`, `approve`, `reject`, `recheck`, `allow`, `deposit`, `resume`, `status` |
| Reconciler | `src/reconcile.mjs` | reads the contract result from the mirror node |
| Owner page + server | `web/`, `server.mjs` | the owner key never passes through the server or the page |

## How the agent decides

**Inputs** (one snapshot per decision, all live): the treasury's HBAR and SAUCE balances from the mirror node; a QuoterV2 quote for
1 HBAR (the marginal rate); SaucerSwap pool state; HBAR/USD from the mirror node's exchange rate; the moves of the last 24 hours;
the gas price for contract calls. Testnet price candles are often junk, so 7-day stats are passed on only when they are consistent.

1. **Arithmetic in code** (`src/options.mjs`). The treasury's SAUCE share and the HBAR amount that would bring it back to target
   are computed first. If the share is outside the band, code builds candidate moves (100%, 75% and 50% of the way to target, capped
   by the per-move, daily and reserve limits), asks QuoterV2 for a live quote for **each exact amount** (pool fee and price impact
   included), computes the share each would land at and the most gas it can cost, and runs the policy guard on each as a pre-check.
2. **The model decides** (`src/brain.mjs`). Prompt: the policy rules and hash, the treasury, the target, the last 24 h of moves,
   the market numbers and the options. It must answer with strict JSON
   `{action, from, to, amount, reasons[1-3], policy_rules_cited[], expected_out, max_slippage, policy_hash}`: either hold, or
   one option copied exactly, with reasons a business owner can read. Models: `gemini-3-flash-preview`, then `gemini-flash-latest`,
   then Groq `openai/gpt-oss-120b`; temperature 0.2, JSON mode. A hold is a decision too, and it is posted to the trail.
3. **The guard checks it** (`src/policy.mjs`), with a fresh live quote for the proposed amount. Numbers come from `policy.json`:

   | Rule | Check | Number |
   |---|---|---|
   | R1 | Allowed pairs only | HBAR <-> SAUCE on SaucerSwap V2, pool fee 0.30% |
   | R2 | Per move | at most 2 HBAR (or its SAUCE worth at the live quote) |
   | R3 | Rolling 24 hours | at most 5 HBAR in total |
   | R4 | Slippage tolerance | at most 3% |
   | R5 | Cooldown | at least 30 minutes between moves |
   | R6 | Reserve | the treasury keeps at least 1 HBAR; never sells more SAUCE than it holds |
   | R7 | Honest numbers | the stated expected output matches the live quote within 0.5% |
   | R8 | Owner co-signs every move | 2-of-2 threshold key: enforced by the network, not by this code |
   | R9 | Target allocation | 20% of value in SAUCE; act only outside 15-25%, only toward 20%, and land inside the band |

   Plus schema checks: unknown or missing fields, invented rule ids, control characters in reasons, non-numbers, and a policy hash
   that is not the one in force all refuse. A refusal is posted to the trail and nothing is scheduled.
4. **Dress rehearsal.** The exact swap (same calldata, same minimum) is simulated read-only from the treasury's own address through
   the mirror node. A revert or an output under the minimum refuses (this catches a missing allowance or a short balance).
5. **Schedule, don't execute** (`src/hedera.mjs`). `ScheduleCreate` wraps a `ContractExecute` on the SwapRouter: buys send HBAR
   with `exactInput` + `refundETH`; sells use `exactInput` to the router + `unwrapWHBAR` to the treasury (a capped SAUCE allowance,
   signed by both keys at setup). The minimum output is the live quote less the proposal's slippage. Payer = treasury, so the
   network needs both keys. The agent signs (1 of 2) and is the schedule's admin: it can withdraw its proposal, never execute it.
6. **The human co-signs** on the page (`web/`): what the agent wants to do, why, the 9 rules with pass marks, the live quote, the
   minimum received, the option chosen, the simulated output, the gas cap and the allocation before and after. Approve sends
   `ScheduleSign` with the owner key and the network runs the swap at once. Reject deletes the schedule. **Human co-sign threshold:
   every move** (2 of 2), not only large ones, because the treasury key is the threshold key.
7. **Reconcile** (`src/reconcile.mjs`): the amount actually received, from the contract result on the mirror node, against the
   expected output and the minimum. Off by more than 1% or under the minimum: the agent posts `pause` and refuses to propose until
   a recheck clears it or the owner resumes.

**The HCS trail** (`0.0.11717630`, only the agent key can post): `policy` (hash, treasury, threshold), `proposal` / `refused` (move,
expected out, live quote, option, simulated out, model, guard verdict, reasons), `scheduled`, `approval`, `reject`, `reconciliation`,
`pause`, `resume`, `allowance`, `deposit`. Each message is JSON under 1024 bytes. Read it back with
`node scripts/trail.mjs 0.0.11717630`.

**Why a compromised model can't drain it.** The worst a wrong or prompt-injected model can do is propose something the guard refuses,
or something the owner sees on the page and rejects. Moving funds needs the owner's key, and that requirement lives in the
account's key on the ledger, not in this code.

## Setup

Node 22+. Nothing below sends a transaction unless `COSIGN_LIVE=1`.

```bash
npm ci --ignore-scripts
npm test                                    # 62 tests: guard, options, scheduler, reconciliation, server (no network sends)
node src/agent.mjs propose                  # dry: live market + options + model + guard + rehearsal; the schedule is built and signed offline
node server.mjs                             # owner page on http://localhost:8891 (approve/reject refuse unless COSIGN_LIVE=1)

COSIGN_LIVE=1 node src/agent.mjs setup      # testnet: 2-of-2 treasury + HCS topic + policy hash (or --treasury=<id> to reuse one)
COSIGN_LIVE=1 node src/agent.mjs allow 100  # both keys: capped SAUCE allowance to the router (needed for sells)
COSIGN_LIVE=1 node src/agent.mjs propose    # proposal on the trail, swap scheduled and signed by the agent
COSIGN_LIVE=1 node server.mjs               # owner approves on the page -> ScheduleSign -> swap -> reconciliation
node scripts/show.mjs --last                # one record with HashScan links
node scripts/trail.mjs                      # the decision trail, read back from the mirror node
```

Keys are read from an env file (`HEDERA_ENV_FILE`): `HEDERA_TESTNET_KEY_A` (agent), `HEDERA_TESTNET_KEY_B` (owner), `ADDR_A`.
Model keys: `GEMINI_API_KEY`, `GROQ_API_KEY`. `COSIGN_DATA_DIR` keeps a rehearsal's records apart; `COSIGN_MODEL=offline` swaps the
model for a rule-based stand-in in dry runs only (refused when live, and the record says so).

## How the judging checklist maps to this repo

| Hedera "Smartest DeFi Agent" asks for | Where it is shown |
|---|---|
| An AI agent decides on and executes a DeFi action on testnet | `p-1796325281064`: the model chose the buy, the swap executed on SaucerSwap V2 ([swap](https://hashscan.io/testnet/transaction/1796325484.678640301)); runs table above |
| README with setup, architecture, how the agent decides | this file: Setup, Architecture, How the agent decides |
| Video of 5 minutes or less showing a decision and the action | linked on the submission page |
| Reacts to live data | live QuoterV2 quotes per exact amount, pool state and balances each cycle; the guard re-quotes before scheduling (`src/market.mjs`, `src/options.mjs`) |
| Guardrails: spending limits, human approval for large moves | R2-R6 limits in code + 2-of-2 threshold key: every move needs the owner (`policy.json`, treasury key on HashScan) |
| Useful decision audit trail on HCS | topic `0.0.11717630`: policy hash, every proposal and refusal with its guard verdict (and, from 12-04, the live quote and the model's reasons), schedule, approval, reconciliation, pause/resume |
| Multiple agents, x402, ERC-8004 / HCS-14 identity | not built (see Limits) |

## Limits, plainly

- Testnet only, one pair (HBAR/SAUCE), one venue (SaucerSwap V2), and a tiny treasury. Fees are large next to these moves: a
  scheduled swap costs the operator about 2 HBAR to create, and a sell through this router uses about 0.9M gas (about 1.5 HBAR, paid
  by the treasury). R9 measures the allocation before fees, so a small sell can land above 20% once gas is paid.
- The model chooses among moves that code sized and priced; it does not invent prices. That is deliberate (see the refused sells),
  but it means the "decision" is whether to act, which size, and why, within one rebalancing policy.
- In this demo the owner key sits on the same machine as the page's server (the page calls `src/agent.mjs approve` in a child
  process). In production the owner signs `ScheduleSign` on their own device or wallet; the scheduled transaction id is all it needs.
- Sells need a standing, capped allowance (100 SAUCE) from the treasury to the router, signed by both keys at setup.
- No multi-agent coordination, no x402 payments, no on-chain agent identity (ERC-8004 / HCS-14). Hedera Agent Kit is not used: the
  agent talks to the network through the Hiero JS SDK and the mirror node directly.
- The HCS trail is append-only, so it keeps the early mistakes (the false 0 reading and its pause) next to their corrections.

## License

MIT. Design notes: [DESIGN.md](DESIGN.md).

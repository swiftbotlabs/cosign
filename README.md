# Cosign

**A DeFi treasury agent on Hedera that judges the market but cannot spend past what the owner allowed: anything above a small allowance the network caps needs the owner's co-signature.**

The treasury account's key is a 2-of-2 threshold key: the agent holds one key, the owner holds the other. Every 30 minutes the agent reads
live SaucerSwap data and market signals, decides whether to rebalance (fully or partly), hold, or wait, names the signals behind the
decision, checks its own proposal against a written policy in plain code and rehearses the exact swap read-only. Under policy v1
(the first four swaps) every move was a scheduled transaction the agent signed and the owner co-signed on a phone page. Under
[policy v2](#policy-v2-judgment-fees-an-autonomy-tier-and-a-second-agent) (in force since trail #39), a buy of up to 2.5 HBAR runs
on the agent key alone, inside an HBAR allowance that only both keys could grant and that the network caps; larger moves still wait
for the owner's co-signature, and a move whose network fees exceed 25% of its value is refused. [Policy v3](#policy-v3-the-agent-can-sell-too)
adds sells of up to 2.5 HBAR to the tier, repaid from a SAUCE allowance, so the agent can act in both directions on its own key. Every decision, including
each hold and each refusal, goes to an HCS topic, and after a swap the agent checks what the ledger says happened against what it
said would happen, pausing itself if they differ.

Hedera testnet. Built for ETHGlobal Agentic Markets (3-6 Dec 2026), Start from Scratch track: the first commit is
`42d715720ae24ae0c1a31ce241232628e90472fa` (2026-12-03 17:13:13 UTC; the hackathon started 17:00 UTC).

<p align="center"><img src="web/shots/real-executed-390.png" width="300" alt="The owner's page for a real executed proposal: the model's reasons, 9 of 9 policy rules passing, the numbers, the reconciliation and the HCS trail"></p>

## Check it yourself: one command, no keys

```bash
npm ci --ignore-scripts && node scripts/verify-claims.mjs
```

Expected: one `PASS` line per claim, ending with `61/61 claims PASS` and exit code 0 (count on 5 Dec 17:52 UTC, after the first live autonomous sell; it grows by a
line for each new executed move or owner rejection). Any `FAIL` line says which number did not match, and the exit code is 1.

It reads only the public testnet mirror node and prints PASS or FAIL for each claim with the numbers it recomputed: the treasury's
key is threshold 2 of 2 (agent + owner); only the agent key posts to the trail and its sequence has no gaps; the policy in this repo
hashes to the hash published as trail message #1, every decision cites the policy in force, and the switch to policy v2 (#39) is
signed by the owner key; each schedule was signed by the agent at creation and
executed in the same consensus second as the owner's signature; each swap was paid by and paid to the treasury on the SaucerSwap V2
router, with the HBAR leg matching the ledger's own transfer list; each reconciliation matches the amount the ledger shows; the
executed moves stayed inside R2, R3 and R5; the refused proposals are on the trail and were never scheduled. With `--autonomy 1`: the agent-key swap was sent by
the agent, paid to the treasury and repaid exactly once from the allowance, and the allowance cap held; with `--risk 1`: the risk
agent's signal was verified against its key and paid for once. Exit code 1 if any claim fails. A copy of the repo with one planted
change (the per-move limit cut to 0.5 HBAR in `policy.json`) fails 4 of 30 claims, and `--readme` then refuses to touch this file.
`--loop <n>` adds "at least n loop decisions on the trail" and `--identity` adds the on-chain identity check below.

With every flag (`--loop 6 --identity --reject --autonomy 2 --risk 1 --override 1 --x402 1 --x402v2 1 --customer 1`) the full
output is pinned below, with every timestamp, id and trail message linked to HashScan, so each claim can be checked by a click. If an
owner rejection is on the trail, the script also checks it: the schedule was deleted by the agent, never executed, never signed by the
owner, and the rejection is on the trail (`--reject` requires one).

## Policy v2: judgment, fees, an autonomy tier and a second agent

Policy v1 above is a rebalancing mandate: out of the 15-25% band, move back toward 20%. In v1 the band does most of the deciding.
Policy v2 ([`policy-v2.json`](policy-v2.json), rules R1-R13) gives the model real choices and makes fees, autonomy and a second
agent part of the decision. The owner switches it on with `node src/agent.mjs policy v2`: the owner key signs the new policy hash,
and the agent posts it on the trail (verify-claims checks that signature against the owner key inside the treasury's threshold key).

### Round 4, live on 4 Dec (trail [#38 to #47](https://hashscan.io/testnet/topic/0.0.11717630))

| Trail | When (UTC) | What happened | On the ledger |
|---|---|---|---|
| #38 | 12:21:05 | Risk agent registered: account `0.0.11728337`, topic `0.0.11728338` (submit key = its own key), 0.01 HBAR per signal. Its first signed signal, `trending-up`, score 33, is seq 1 on its topic (12:20:55); it publishes hourly at :20 | [risk topic](https://hashscan.io/testnet/topic/0.0.11728338), [risk account](https://hashscan.io/testnet/account/0.0.11728337) |
| #39 | 12:21:12 | Policy switched to v2 (`policy-v2.json`, hash `c3bb12e0f28a456e…`), replacing v1 `704bceae…`; the owner key signed the hash | [trail](https://hashscan.io/testnet/topic/0.0.11717630) |
| #40 | 12:21:21 | 5 HBAR allowance from the treasury to the agent account `0.0.11689387`, signed by both keys. | [CryptoApproveAllowance](https://hashscan.io/testnet/transaction/1796386879.876219165), [allowances](https://hashscan.io/testnet/account/0.0.11717257) |
| #41, #42 | 12:21:38, 12:21:44 | Two 10 HBAR deposits, sent from our own agent account as stand-ins for customer payments: SAUCE fell to 8.19% of the treasury (29.86 HBAR + 128.41 SAUCE), below the 15-25% band | [trail](https://hashscan.io/testnet/topic/0.0.11717630) |
| #43 | 12:25:12 | Decision `p-1796387109607` (gemini-3-flash-preview): buy 2.5 HBAR of SAUCE (`buy-tier`, `rebalance_partial`), naming band, trend, fees, risk agent and headlines. Signals: SAUCE +11.87% against HBAR over 24 h, 8.13% volatility, HBAR/USD -0.4%, risk agent `trending-up:33`. The band rule's answer was the same (no override). Options it was given: `buy-100` 3.84 HBAR co-signed, fees 66.3% (R10 refused); `buy-75` 2.88 co-signed, 88.4% (R10); `buy-25` 0.96 autonomous, 46.3% (R10); `buy-50` 1.92 autonomous, 23.2%; `buy-floor-a` 1.81 autonomous, 24.5%; `buy-tier` 2.5 autonomous, 17.8%. Risk signal #1 paid 0.01 HBAR before the decision | [risk payment](https://hashscan.io/testnet/transaction/1796387110.570498104) |
| #44 | 12:25:31 | Autonomous swap on the agent key alone: 2.5 HBAR -> 120.505471 SAUCE, sent by `0.0.11689387` with the treasury as recipient (fee 0.349 HBAR), then repaid 2.5 HBAR from the treasury by an approved transfer (fee 0.002 HBAR) | [swap](https://hashscan.io/testnet/transaction/1796387115.432427853), [repayment](https://hashscan.io/testnet/transaction/1796387128.196767268) |
| #45 | 12:25:33 | Reconciliation: 120.505471 expected, 120.505471 received (0%) | |
| #46 | 12:26:00 | Hourly loop under v2: hold (SAUCE 15.88%, inside the band; the 30-minute cooldown R5 blocks every move) | |
| #47 | 12:29:52 | Correction of #44: #44 posted `allowance_left` 5, read from the mirror node before it showed this move's debit; the ledger shows 2.5 left of 5. The code now waits for the mirror node before recording it (commit b86377d); the trail is append-only, so the correction sits next to the error | [allowances](https://hashscan.io/testnet/account/0.0.11717257) |

On the ledger now: allowance granted 5 HBAR, 2.5 left (`/api/v1/accounts/0.0.11717257/allowances/crypto`). No override has happened
yet: in the one live v2 decision so far the trend argued for buying, and the model agreed with the band rule.
`node scripts/verify-claims.mjs --override 1` exits 1 until one does; the override path is covered by the tests
`judgment: falling SAUCE -> the model holds out of band; the guard accepts, and it is an override of the band rule` and
`override: needs the decision before it and two different answers`.


- **Signals beyond the band** (`src/signals.mjs`, read-only, keyless, cached, each one fails closed to "no signal"): the 6 h and 24 h
  trend and the realised 24 h volatility of SAUCE against HBAR, computed from the pool's own `Swap` events on the mirror node
  (sqrtPriceX96 after every trade); the HBAR/USD move over 6 h and 24 h from the network's exchange-rate file; price impact per
  option from QuoterV2; up to five recent headlines (Google News RSS, keyless) reduced to a safe character set, with keyword flags
  computed in code. Headlines are untrusted text: the prompt marks them as data and the guard bounds any answer anyway.
- **Judgment** (`src/judgment.mjs`, `src/brain.mjs`). Code sizes the options (100/75/50/25% of the way to target, the largest move
  the autonomy tier can run, and the smallest move whose fees pass R10), each with a live quote, its route, fee share and price
  impact. The model may rebalance fully or partly, hold while out of band (a falling SAUCE trend: don't catch the knife), or make a
  small pre-emptive move inside the band when the 24 h trend is at least 3%, measured both to the last swap and to the median of the last 6 h (R12). It must name the signals that drove the decision
  (R13; citing a signal that was not available is refused). Code also computes what the plain band rule would have done. When the
  two differ, an `override` message goes on the trail with both answers, the signals, and the model's first reasons.
- **Fees are a rule** (R10, `src/fees.mjs`). A co-signed move costs about 2.5 HBAR in network fees (ScheduleCreate of a contract call
  is $0.10 in the fee schedule; this agent was charged 2.08 HBAR for it; the swap's gas is billed on the gas limit, so the limit is
  now the mirror node's estimate + 15%, about 250,000 instead of 450,000). An autonomous move costs about 0.44 HBAR. R10 refuses a
  move whose fees exceed 25% of its value; the refusal names the fee and the share. At this treasury's size that rule is binding,
  and it is meant to be: a fee-dominated rebalance is not worth doing.
- **An autonomy tier the network enforces** (R11, `src/autonomy.mjs`). The treasury grants the agent an HBAR allowance on the ledger
  (`CryptoApproveAllowance`, at most 5 HBAR, signed by both keys: `node src/agent.mjs grant-tier 5`). An HBAR -> SAUCE move of at
  most 2.5 HBAR then runs on the agent key alone: the agent calls the SaucerSwap V2 router from its own account with the treasury as
  the recipient, so the SAUCE lands in the treasury, and only after that swap succeeded does it pay itself back with an approved
  transfer from the treasury (`addApprovedHbarTransfer`). That order, and the repayment equal to the swap's input, are enforced by
  this code and checked afterwards by `verify-claims` (memo, amount, one repayment per swap); what the network enforces is the total:
  the agent key alone can never move more than the allowance left, whatever the code does. Each transaction id is saved before it
  is sent, and a rerun settles from the ledger, so a crash cannot cause a second swap or a second repayment. The route is
  decided in code, never by the model; sells, larger moves and moves past the allowance go through the co-signed schedule as before.
  Under v2 the tier is buy-only; [policy v3](#policy-v3-the-agent-can-sell-too) adds sells.
- **A second agent** (`scripts/risk-agent.mjs`, `src/risk.mjs`). The risk agent has its own account, its own ECDSA key and its own HCS
  topic (submit key = its key). Each hour it reads the market itself, scores the regime (calm, trending up or down, volatile,
  stressed, with a 0-100 score from a published formula), signs the signal with its key and posts it. Cosign reads the newest signal,
  checks the topic's submit key, the payer and the signature, uses it only if it is under 90 minutes old, pays 0.01 HBAR for each
  new signal it reads for a decision (memo `cosign pays risk signal <topic>#<seq>`, once per signal), and cites it in the decision.
- **Paid agent-to-agent signal, standard x402 v2** (`scripts/risk-server.mjs` with `COSIGN_X402=2`, `src/x402v2.mjs`). Since 4 Dec (19:52 UTC) the risk
  agent's `GET /signal` speaks x402 protocol v2: a `402` with a `PAYMENT-REQUIRED` header (scheme `exact`, network `hedera:testnet`,
  asset HBAR `0.0.0`, amount 1,000,000 tinybar, `payTo` = the risk agent, `extra.feePayer` = the facilitator's fee payer, `extra.signal` =
  the signal sold). Cosign signs one TransferTransaction with `@x402/hedera`'s `ExactHederaScheme` (agent -> risk agent, exactly the price,
  transaction id = the fee payer) and retries with `PAYMENT-SIGNATURE`; the server has the public x402 facilitator
  (api.testnet.blocky402.com) `/verify` and `/settle` it, then returns the signed signal with a `PAYMENT-RESPONSE` header. Cosign trusts
  the receipt only after it reads the settled transfer on the mirror node (agent debited exactly the price, the facilitator paid the fee),
  and cites the transaction in the decision. First v2 purchase: signal 0.0.11728338#9, decision `p-1796413953922` (trail #63), settled by fee payer
  `0.0.7162784`: [0.0.7162784@1796413935.683040884](https://hashscan.io/testnet/transaction/1796413942.115678489). `verify-claims --x402v2 1` checks it. Before that (rounds 4-5) it was the x402-style flow below.
- **Earlier: paid agent-to-agent signal, x402-style** (`src/x402.mjs`, still served with `COSIGN_X402` unset). The risk agent also serves its signal
  over HTTP. `GET /signal` answers `402 Payment Required` with x402-shaped requirements (`x402Version`, `accepts[{ scheme: "exact",
  network: "hedera-testnet", maxAmountRequired` in tinybars, `payTo` = the risk agent's account, `asset: "HBAR"`, `resource`,
  `maxTimeoutSeconds` }]) and a fresh nonce. Cosign (`propose` with `COSIGN_RISK_URL` set) pays with one CryptoTransfer whose memo
  binds that nonce and the signal (`cosign pays risk signal <topic>#<seq> x402 <nonce>`) and retries with an `X-PAYMENT` header
  naming the transaction and a claim token that never goes on chain (so nobody who reads the payment on the mirror node can claim
  the signal first). The server reads the transaction on the public mirror node and checks it (succeeded, plain transfer, paid
  by the payer named, exactly the price to `payTo`, the memo with this nonce, after the nonce was issued and before it expired, never
  used before) and only then returns the signed signal with an `X-PAYMENT-RESPONSE` receipt. Cosign refuses to pay any other account
  or a higher price, checks the signal's signature against the registered key and against the copy on the risk topic. Honest naming:
  this is **x402-style with Hedera-native settlement verified on the mirror node, and no facilitator**; it is not the EVM `exact`
  scheme (EIP-3009). The same transfer is the per-signal payment, so a signal is never paid twice. `verify-claims --x402 N` checks
  the payment and that its memo binds the nonce the decision names; the HTTP 402 exchange itself is not on the ledger (the server's
  log and used-payments file record it).
- **Deposits from a separate customer account** (`node src/agent.mjs customer-setup <hbar>`, `deposit <hbar> --from customer`). A demo
  customer: a separate testnet account that we created and funded from the operator account, with its own key (not the agent's,
  not the owner's). It pays the treasury and its own fee, and the trail's `deposit` message names the payer account. It is still our
  money moving through a second account, not a real customer. `verify-claims --customer N` checks the payer, its key, the amount
  and the order.
- **Refunds out of the treasury** (`node src/agent.mjs refund <hbar>`, cap 20). The treasury pays the demo customer back with a plain
  transfer signed by both keys (owner + agent), the agent's account paying the fee; no allowance is used. The transaction id is saved
  before it is sent, so a rerun cannot pay twice. The trail's `payment` message names the recipient (#98, 14 HBAR on 5 Dec).
- **A live page** (`site/`: one static HTML page, no build step, no server) reads the mirror node in the browser: treasury balances
  and the SAUCE share against the band (with a live quoter price), the allowance left, the loop's last decision, the risk
  agent's newest signal and the last 15 trail messages decoded, each linked to HashScan. When a decision's model call fell back
  (e.g. Gemini answered 503), the trail says so (`fallback`) and the page shows it next to the model.
**Round 5, 4 Dec (live on testnet):**
- **Override on its own schedule:** in the 13:26 UTC hourly cycle the band rule said hold (SAUCE 15.88%, inside 15-25%); the agent chose a pre-emptive 2.269134 HBAR buy on the +11.9% 24 h trend, inside the autonomy tier. Trail #48 proposal, #49 override (both answers), #50 the swap on the agent key ([tx](https://hashscan.io/testnet/transaction/1796390847.139131104)), #51 reconciliation 0%. Gemini did not answer (a manual check about three minutes later got 503 "high demand" from gemini-3-flash-preview and a timeout from gemini-flash-latest), so the decision came from the fallback model `openai/gpt-oss-120b`.
- **Allowance re-granted** by both keys, 5 HBAR, trail #52.
- **A separate (demo) customer account** `0.0.11729166` with its own key paid 5 HBAR into the treasury, trail #53 ([tx](https://hashscan.io/testnet/transaction/1796391720.158427104)). We created and funded it; it is not an outside customer.
- **x402-style paid signal:** the risk agent's signal is sold behind HTTP 402 (`scripts/risk-server.mjs`); Cosign paid 0.01 HBAR with a nonce-bound memo, the server checked the payment on the mirror node and delivered signal #3; the decision (#54, hold) cites it. Payment: [0.0.11689387@1796392710.945323389](https://hashscan.io/testnet/transaction/1796392718.895172426). Settlement is Hedera-native, checked on the mirror node, with no facilitator.
- **Live page:** https://apps.swiftbotlab.workers.dev/cosign/ reads the treasury, the allowance, the risk signal and the last 15 trail messages from the mirror node in your browser.


**Why a threshold key plus a network allowance, rather than limits in a contract.** With contract-only limits (a vault or a
smart-account module), the funds sit in a contract and the limits are code the agent's key calls into: they hold only if that code
and its upgrade and admin paths are correct, and checking them means auditing the contract. Here the treasury is a native account
whose key is a 2-of-2 key list, checked by the consensus nodes on every transaction type that touches it, and the agent's
spending power is a native allowance that the network decrements and enforces. There is no custom contract to exploit, and both
facts are one mirror-node read away (`/accounts/<id>` for the key, `/accounts/<id>/allowances/crypto` for the cap). The trade-off: a
native allowance is a total, not a per-move or per-day rule, so per-move size, cooldown and the daily limit stay in the agent's
guard. The network bounds the worst case to the allowance; a contract could express richer limits, at the cost of the audit.

**Check each one:**

| Feature | One command (read-only) |
|---|---|
| Signals the next decision will see | `node src/agent.mjs signals` |
| Overrides of the band rule on the trail | `node scripts/verify-claims.mjs --override 1` |
| Autonomous moves, and the allowance cap held on every approved debit | `node scripts/verify-claims.mjs --autonomy 1` |
| Risk signals verified and paid once each | `node scripts/verify-claims.mjs --risk 1` (and `node scripts/risk-agent.mjs status`) |
| Policy change signed by the owner key | `node scripts/verify-claims.mjs` (the policy claim lists each policy and its signature) |
| R10, R11, R12, R13 with planted failures and positive controls | `node --test test/judgment.test.mjs test/claims-v2.test.mjs test/autonomy-risk.test.mjs` |

## Policy v3: the agent can sell too

Under v2 the agent could only buy on its own key; a sell always waited for the owner. Policy v3 ([`policy-v3.json`](policy-v3.json))
changes only R2, R11, the autonomy block and one fee field: a sell worth up to 2.5 HBAR runs on the agent key alone, in the same order
as a buy (the agent fronts the move, the treasury pays only after it has received what it is owed):

1. The agent swaps SAUCE from **its own float** for WHBAR paid to itself (`exactInput` on the SaucerSwap V2 router, agent key only).
2. The agent pays the treasury exactly the swap's output in native HBAR (a plain transfer, memo `Cosign <id>: proceeds <swap tx>`).
3. Only after that payment is on the ledger, the agent pays itself back exactly the SAUCE it sold, with an **approved token transfer**
   from the treasury, which the network allows only up to the SAUCE allowance the treasury granted it with both keys (at most 250).

Why not the router's own sell path: our co-signed sell on 4 Dec used 910,393 gas, and the router's `unwrapWHBAR` step alone took
765,311 of it (an HTS `approve` inside it: 705,424, read from the
[call trace](https://hashscan.io/testnet/transaction/1796354312.268528158)). Gas is billed on the limit (195 tinybar per gas on
5 Dec), so that path, with its 1,000,000 limit, costs about 1.95 HBAR: 78% of a 2.5 HBAR move, and R10 would refuse every sell the tier
could ever make. Without the unwrap the swap itself used about 118,000 gas, so the autonomous sell gets a 250,000 limit: about 0.49 HBAR,
20% of a 2.5 HBAR sell. The agent keeps the WHBAR (its own inventory).

What stops the agent key from draining SAUCE: the allowance (granted by both keys, capped by the network), the tier (R2/R11 in the
guard), the order above (the repayment is never built before the proceeds transfer succeeded on the ledger), and `verify-claims`,
which checks each autonomous sell (swap paid to the agent, proceeds equal to the swap's output, repayment after the proceeds and equal
to the SAUCE sold, memos) and that every approved SAUCE debit of the treasury is a sell's repayment. Each transaction id is saved
before it is sent and every step reads the ledger first, so a crash cannot send a second proceeds payment or a second repayment.
Switching it on takes the owner's signature: `node src/agent.mjs policy v3` posts the owner-signed hash, `grant-tier-sauce 250` is
signed by both keys, and `sell-setup` and `float 2.7` prepare the agent's own account (associations, router allowance, a 130 SAUCE
float). Until then the agent runs v2 and the sell path is inert. Tests: `test/autonomy-sell.test.mjs` (each check with a planted fault).

**The first live autonomous sell (5 Dec, UTC).** At 17:33 the treasury refunded our demo customer 14 HBAR, signed by both keys
([#98](https://hashscan.io/testnet/transaction/0.0.11689387@1796492026.856215883), `refund 14`), which left SAUCE at 30.29% of the
treasury, above its band. Nobody told the agent to sell. At the next 30-minute cycle (17:49) gemini-3.5-flash chose `rebalance_full`,
the same as the band rule; the guard passed it on the autonomous route (estimated fees 20.3% of the move, under R10's 25%), and the agent
sold 121.716193 SAUCE from its own float for 2.36063809 HBAR
([swap](https://hashscan.io/testnet/transaction/0.0.11689387@1796492979.006904484)), paid the treasury exactly that
([proceeds](https://hashscan.io/testnet/transaction/0.0.11689387@1796492993.010835532)), and only then drew 121.716193 SAUCE back from
its allowance ([repayment](https://hashscan.io/testnet/transaction/0.0.11689387@1796492994.413135129); 128.283807 of 250 left). Trail
#99 (decision), #100 (the move), #101 (reconciliation: 0% off the quote). Network fees for the whole move: 0.298769 HBAR.

## Decisions vs the plain band rule, with P&L after fees

Every decision since policy v2, read back from the HCS trail by `node scripts/decisions-table.mjs` (no keys: trail, fees and prices from
the mirror node and the pool's quoter). "Band rule" is what the plain rule would have done at that moment ("outside 15-25% SAUCE, move
back toward 20%; inside, hold"); "Override" marks where the agent's answer differed. Regenerate with `node scripts/decisions-table.mjs --readme`.

<!-- decisions-table -->
Decisions on trail 0.0.11717630 since policy v2, read from the mirror node at 2026-12-05T17:51Z. SAUCE marked at 51.253919 SAUCE per HBAR (pool quote for 1 HBAR now).

**44 decisions**: 41 agree with the band rule, 3 override it (1 executed, 2 refused by the guard). Moves executed: 3. By model: gemini-3-flash-preview 7, openai/gpt-oss-120b 9 (3 overrides), gemini-flash-latest 7, gemini-3.1-flash-lite 5, gemini-3.5-flash 16.

| Trail # | Time (UTC) | Model | Band rule | Agent | Override | Outcome | Tx | Fees (HBAR) | Move value (HBAR) | P&L now, agent (HBAR) | P&L now, band rule (HBAR) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 43 | 2026-12-04 12:25Z | gemini-3-flash-preview | 2.5 HBAR→SAUCE | 2.5 HBAR→SAUCE (rebalance_partial) | no | executed (autonomous) | [swap](https://hashscan.io/testnet/transaction/0.0.11689387@1796387106.646410582) | 0.350636 | 2.5 | -0.4995 (exit -0.5138) | -0.4995 (exit -0.5138) |
| 46 | 2026-12-04 12:26Z | gemini-3-flash-preview | hold | hold | no | hold | – | 0 | 0 | 0 | 0 |
| 48 | 2026-12-04 13:27Z | openai/gpt-oss-120b | hold | 2.269134 HBAR→SAUCE (preemptive) | **yes** | executed (autonomous) | [swap](https://hashscan.io/testnet/transaction/0.0.11689387@1796390839.948786374) | 0.348688 | 2.269134 | -0.4842 (exit -0.4972) | +0.0000 |
| 54 | 2026-12-04 13:58Z | gemini-3-flash-preview | hold | hold | no | hold | – | 0 | 0 | 0 | 0 |
| 55 | 2026-12-04 14:27Z | openai/gpt-oss-120b | hold | 1.171441 HBAR→SAUCE (preemptive) | **yes** | refused by guard [R10: fees 37.1%] | – | 0 | 0 | +0.0000 | +0.0000 |
| 57 | 2026-12-04 15:28Z | openai/gpt-oss-120b | hold | 1.165852 HBAR→SAUCE (preemptive) | **yes** | refused by guard [R10: fees 37.9%] | – | 0 | 0 | +0.0000 | +0.0000 |
| 59–97 | 2026-12-04 16:28Z – 2026-12-05 17:19Z | gemini-3-flash-preview, openai/gpt-oss-120b, gemini-flash-latest, gemini-3.1-flash-lite, gemini-3.5-flash | hold | hold (37×) | no | hold | – | 0 | 0 | 0 | 0 |
| 99 | 2026-12-05 17:49Z | gemini-3.5-flash (gemini-3.6-flash) | 121.716193 SAUCE→HBAR | 121.716193 SAUCE→HBAR (rebalance_full) | no | executed (autonomous) | [swap](https://hashscan.io/testnet/transaction/0.0.11689387@1796492979.006904484) | 0.298769 | 2.360638 | -0.3129 (exit -0.2984) | -0.3129 (exit -0.2984) |

**Total, mark-to-market after fees**: agent -1.2966 HBAR (exit value -1.3095; fees 0.998093 over 3 moves) vs band rule only -0.8124 HBAR (exit value -0.8122; fees 0.649405 over 2 moves). Difference from the agent's own judgment: -0.4842 HBAR at the marginal rate, -0.4972 HBAR at exit value.

Method: a move's P&L = value now of what the treasury received − what it gave − the network fees that move paid (read from the mirror node: the swap's and the repayment's `charged_tx_fee`). SAUCE is marked at the pool's marginal rate now and, more conservatively, at its exit value (what it would fetch sold now in one swap, pool fee and price impact included). The band-rule column uses the same executed move where the agent agreed, the option the band rule picked at that moment (decision-time quote and fee) where it would have swapped and the agent did not, and 0 where it would have held. Holds move nothing; every cycle also pays one HCS message (≈0.0008 USD) and, for a new risk signal, 0.01 HBAR, whichever rule decides. Limits: this is a thin testnet pool whose price a handful of swaps (ours included) can move, so read the sign and the method, not the size; the counterfactual is evaluated on the path that actually happened and does not re-simulate later decisions.
<!-- /decisions-table -->

## The claims, checked: pinned output with HashScan links

<!-- claims:start -->
Output of `node scripts/verify-claims.mjs --loop 6 --identity --reject --autonomy 2 --risk 1 --override 1 --x402 1 --x402v2 1 --customer 1 --md`, run 2026-12-05T17:51:46Z against the public testnet mirror node: **70/70 claims PASS**. Every time, id and trail number below links to HashScan (testnet): a time opens the transaction that reached consensus at that moment. Regenerate with `node scripts/verify-claims.mjs --loop 6 --identity --reject --autonomy 2 --risk 1 --override 1 --x402 1 --x402v2 1 --customer 1 --md --readme`.

1. **PASS** Treasury [0.0.11717257](https://hashscan.io/testnet/account/0.0.11717257) needs 2 of 2 keys: the agent's and the owner's  
   threshold 2 of 2 ECDSA keys; agent key (= account [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387)) 0273cb6ecc… is one, owner key 02c6f2691b… the other
2. **PASS** Decision trail [0.0.11717630](https://hashscan.io/testnet/topic/0.0.11717630): only the agent key can post; 101 messages, sequence 1..101 without gaps  
   submit key = agent key: true; contiguous: true; every message paid by [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387) and parses as a Cosign record: true
3. **PASS** The policy in this repo (policy.json) is the one the agent published first on the trail  
   sha256(canonical policy.json) = 704bceae6f20336b…; trail [#1](https://hashscan.io/testnet/transaction/1796324793.059178068) = 704bceae6f20336b… (policy, treasury 0.0.11717257, 2of2)
4. **PASS** Every decision on the trail cites the policy in force; each policy change is signed by the owner key  
   59 decisions (proposals, refusals, holds); policies: [#1](https://hashscan.io/testnet/transaction/1796324793.059178068) policy.json 704bceae6f20…, [#39](https://hashscan.io/testnet/transaction/1796386872.402185386) policy-v2.json c3bb12e0f28a… owner signature valid, [#73](https://hashscan.io/testnet/transaction/1796447016.650119677) policy-v3.json 252837ff8b38… owner signature valid: true
5. **PASS** Schedule [0.0.11717730](https://hashscan.io/testnet/schedule/0.0.11717730) (p-1796325281064): the agent signed at creation; it executed only when the owner's key signed  
   payer = treasury, admin = agent key; agent signature [2026-12-03T19:14:46Z](https://hashscan.io/testnet/transaction/1796325286.919202646), owner signature [2026-12-03T19:18:04Z](https://hashscan.io/testnet/transaction/1796325484.678640300), executed [2026-12-03T19:18:04Z](https://hashscan.io/testnet/transaction/1796325484.678640301) (3.3 min waiting for the owner)
6. **PASS** Swap for p-1796325281064: 1.026182 HBAR -> 53.293513 SAUCE on the SaucerSwap V2 router, paid by and paid to the treasury  
   scheduled [CONTRACTCALL](https://hashscan.io/testnet/transaction/1796325484.678640301) SUCCESS on [0.0.1414040](https://hashscan.io/testnet/contract/0.0.1414040), gas used 197003; recipient treasury; amountIn = proposed 1.026182; minimum 52.760577; treasury HBAR leg -3.01802614 incl. fee 1.99184414: matches
7. **PASS** Reconciliation for p-1796325281064: the agent's posted result matches the ledger  
   expected 53.29355 (trail [#2](https://hashscan.io/testnet/transaction/1796325282.958819394)), ledger 53.293513, recomputed deviation 0.000%, trail says 0% (earlier reading on the trail: [#5](https://hashscan.io/testnet/transaction/1796325498.959394419) said 0; corrected by [#7](https://hashscan.io/testnet/transaction/1796326244.223465953))
8. **PASS** Schedule [0.0.11722585](https://hashscan.io/testnet/schedule/0.0.11722585) (p-1796354288008): the agent signed at creation; it executed only when the owner's key signed  
   payer = treasury, admin = agent key; agent signature [2026-12-04T03:18:10Z](https://hashscan.io/testnet/transaction/1796354290.525657353), owner signature [2026-12-04T03:18:32Z](https://hashscan.io/testnet/transaction/1796354312.268528157), executed [2026-12-04T03:18:32Z](https://hashscan.io/testnet/transaction/1796354312.268528158) (0.4 min waiting for the owner)
9. **PASS** Swap for p-1796354288008: 23.745593 SAUCE -> 0.48947135 HBAR on the SaucerSwap V2 router, paid by and paid to the treasury  
   scheduled [CONTRACTCALL](https://hashscan.io/testnet/transaction/1796354312.268528158) SUCCESS on [0.0.1414040](https://hashscan.io/testnet/contract/0.0.1414040), gas used 910393; recipient treasury; amountIn = proposed 23.745593; minimum 0.48457663; treasury HBAR leg -1.19052865 incl. fee 1.68: matches
10. **PASS** Reconciliation for p-1796354288008: the agent's posted result matches the ledger  
   expected 0.48947135 (trail [#12](https://hashscan.io/testnet/transaction/1796354288.821024104)), ledger 0.48947135, recomputed deviation 0.000%, trail says 0%
11. **PASS** Schedule [0.0.11722883](https://hashscan.io/testnet/schedule/0.0.11722883) (p-1796356226533): the agent signed at creation; it executed only when the owner's key signed  
   payer = treasury, admin = agent key; agent signature [2026-12-04T03:50:29Z](https://hashscan.io/testnet/transaction/1796356229.842848512), owner signature [2026-12-04T03:51:02Z](https://hashscan.io/testnet/transaction/1796356262.178439104), executed [2026-12-04T03:51:02Z](https://hashscan.io/testnet/transaction/1796356262.178439105) (0.5 min waiting for the owner)
12. **PASS** Swap for p-1796356226533: 0.663453 HBAR -> 31.992779 SAUCE on the SaucerSwap V2 router, paid by and paid to the treasury  
   scheduled [CONTRACTCALL](https://hashscan.io/testnet/transaction/1796356262.178439105) SUCCESS on [0.0.1414040](https://hashscan.io/testnet/contract/0.0.1414040), gas used 196907; recipient treasury; amountIn = proposed 0.663453; minimum 31.672851; treasury HBAR leg -1.419453 incl. fee 0.756: matches
13. **PASS** Reconciliation for p-1796356226533: the agent's posted result matches the ledger  
   expected 31.992779 (trail [#17](https://hashscan.io/testnet/transaction/1796356227.359888324)), ledger 31.992779, recomputed deviation 0.000%, trail says 0%
14. **PASS** Schedule [0.0.11727769](https://hashscan.io/testnet/schedule/0.0.11727769) (p-1796383630132): created by the agent, never executed  
   deleted true; signatures 1
15. **PASS** Schedule [0.0.11727794](https://hashscan.io/testnet/schedule/0.0.11727794) (p-1796383727390): the agent signed at creation; it executed only when the owner's key signed  
   payer = treasury, admin = agent key; agent signature [2026-12-04T11:28:50Z](https://hashscan.io/testnet/transaction/1796383730.171666132), owner signature [2026-12-04T11:29:18Z](https://hashscan.io/testnet/transaction/1796383758.240588901), executed [2026-12-04T11:29:18Z](https://hashscan.io/testnet/transaction/1796383758.240588902) (0.5 min waiting for the owner)
16. **PASS** Swap for p-1796383727390: 0.848435 HBAR -> 40.902394 SAUCE on the SaucerSwap V2 router, paid by and paid to the treasury  
   scheduled [CONTRACTCALL](https://hashscan.io/testnet/transaction/1796383758.240588902) SUCCESS on [0.0.1414040](https://hashscan.io/testnet/contract/0.0.1414040), gas used 183240; recipient treasury; amountIn = proposed 0.848435; minimum 40.49337; treasury HBAR leg -1.644935 incl. fee 0.7965: matches
17. **PASS** Reconciliation for p-1796383727390: the agent's posted result matches the ledger  
   expected 40.902394 (trail [#34](https://hashscan.io/testnet/transaction/1796383728.242371141)), ledger 40.902394, recomputed deviation 0.000%, trail says 0%
18. **PASS** At least 3 model-chosen swaps executed with both keys  
   4 executed: p-1796325281064, p-1796354288008, p-1796356226533, p-1796383727390
19. **PASS** Autonomous move for p-1796387109607: 2.5 HBAR -> 120.505471 SAUCE on the agent key alone, paid to the treasury, then repaid from the allowance  
   swap [CONTRACTCALL](https://hashscan.io/testnet/transaction/1796387115.432427853) [2026-12-04T12:25:15Z](https://hashscan.io/testnet/transaction/1796387115.432427853) sent by [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387), recipient treasury; repaid by [approved transfer](https://hashscan.io/testnet/transaction/1796387128.196767268) [2026-12-04T12:25:28Z](https://hashscan.io/testnet/transaction/1796387128.196767268); trail [#44](https://hashscan.io/testnet/transaction/1796387131.453058193)
20. **PASS** Autonomous move for p-1796390841356: 2.269134 HBAR -> 109.354353 SAUCE on the agent key alone, paid to the treasury, then repaid from the allowance  
   swap [CONTRACTCALL](https://hashscan.io/testnet/transaction/1796390847.139131104) [2026-12-04T13:27:27Z](https://hashscan.io/testnet/transaction/1796390847.139131104) sent by [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387), recipient treasury; repaid by [approved transfer](https://hashscan.io/testnet/transaction/1796390859.199681163) [2026-12-04T13:27:39Z](https://hashscan.io/testnet/transaction/1796390859.199681163); trail [#50](https://hashscan.io/testnet/transaction/1796390869.399738104)
21. **PASS** Autonomous sell for p-1796492984302: 121.716193 SAUCE -> 2.36063809 HBAR on the agent key alone; the treasury got the HBAR before it repaid the SAUCE from its allowance  
   swap [CONTRACTCALL](https://hashscan.io/testnet/transaction/1796492987.268925496) [2026-12-05T17:49:47Z](https://hashscan.io/testnet/transaction/1796492987.268925496) sent by [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387); proceeds [transfer](https://hashscan.io/testnet/transaction/1796493000.353230943) [2026-12-05T17:50:00Z](https://hashscan.io/testnet/transaction/1796493000.353230943); repaid by [approved SAUCE transfer](https://hashscan.io/testnet/transaction/1796493002.575057104) [2026-12-05T17:50:02Z](https://hashscan.io/testnet/transaction/1796493002.575057104); trail [#100](https://hashscan.io/testnet/transaction/1796493009.956309669)
22. **PASS** Executed moves stayed inside the policy: <= 2 HBAR each (R2), <= 5 HBAR per 24 h (R3), >= 30 min apart (R5)  
   HBAR value per move 1.0262, 0.4895, 0.6635, 0.8484, 2.5000 (autonomous), 2.2691 (autonomous), 2.3606 (autonomous); minutes between moves 480, 32, 458, 56, 62, 1702; limits of the policy each move was made under
23. **PASS** The guard's refusals are on the trail, and nothing was scheduled for them  
   [#10](https://hashscan.io/testnet/transaction/1796329033.513475104) [2026-12-03T20:17:13Z](https://hashscan.io/testnet/transaction/1796329033.513475104) swap 23.73416 SAUCE->HBAR said 0.492084: refused R7 (gemini-3-flash-preview)  
   [#11](https://hashscan.io/testnet/transaction/1796329111.993467056) [2026-12-03T20:18:31Z](https://hashscan.io/testnet/transaction/1796329111.993467056) swap 23.75 SAUCE->HBAR said 0.4925: refused R7 (openai/gpt-oss-120b)  
   [#55](https://hashscan.io/testnet/transaction/1796394461.929672673) [2026-12-04T14:27:41Z](https://hashscan.io/testnet/transaction/1796394461.929672673) swap 1.171441 HBAR->SAUCE said 56.446355 vs quote 56.446355: refused R10 (openai/gpt-oss-120b)  
   [#57](https://hashscan.io/testnet/transaction/1796398094.201962872) [2026-12-04T15:28:14Z](https://hashscan.io/testnet/transaction/1796398094.201962872) swap 1.165852 HBAR->SAUCE said 56.121176 vs quote 56.121176: refused R10 (openai/gpt-oss-120b)
24. **PASS** Owner rejection of p-1796383630132: schedule [0.0.11727769](https://hashscan.io/testnet/schedule/0.0.11727769) was deleted by the agent and never executed; the rejection is on the trail  
   proposal [#31](https://hashscan.io/testnet/transaction/1796383631.098843104), scheduled [#32](https://hashscan.io/testnet/transaction/1796383636.806852203) [2026-12-04T11:27:13Z](https://hashscan.io/testnet/transaction/1796383633.499966104); [ScheduleDelete](https://hashscan.io/testnet/transaction/1796383656.902536328) SUCCESS [2026-12-04T11:27:36Z](https://hashscan.io/testnet/transaction/1796383656.902536328); deleted true, executed never, signatures 1 (owner: never); reject [#33](https://hashscan.io/testnet/transaction/1796383658.579921057) [2026-12-04T11:27:38Z](https://hashscan.io/testnet/transaction/1796383658.579921057)
25. **PASS** At least one owner rejection on the trail  
   1 reject message(s): [#33](https://hashscan.io/testnet/transaction/1796383658.579921057)
26. **PASS** Autonomy tier: the treasury granted the agent 5 HBAR on the ledger (cap 5); no autonomous move went above it  
   allowance [0.0.11717257](https://hashscan.io/testnet/account/0.0.11717257) -> [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387): granted 5 HBAR [2026-12-04T13:41:45Z](https://hashscan.io/testnet/transaction/1796391705.273923104), left 5; grant on the trail [#52](https://hashscan.io/testnet/transaction/1796391707.793954104) (matches); 2 approved debit(s) of the treasury, 0 HBAR since the grant, each <= tier 2.5 HBAR
27. **PASS** Autonomy tier (sells): the treasury granted the agent 250 SAUCE on the ledger (cap 250); every SAUCE it drew was a sell's repayment  
   allowance [0.0.11717257](https://hashscan.io/testnet/account/0.0.11717257) -> [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387): granted 250 SAUCE, left 128.283807; grant on the trail [#74](https://hashscan.io/testnet/transaction/1796447094.149018285); 1 approved SAUCE debit(s), 121.716193 SAUCE since the grant
28. **PASS** At least 2 autonomous move(s) checked on the ledger  
   3: p-1796387109607, p-1796390841356, p-1796492984302
29. **PASS** Override [#49](https://hashscan.io/testnet/transaction/1796390845.219096705) (p-1796390841356): the model chose 2.269134 HBAR-SAUCE (pre-buy) where the band rule said hold  
   decision [#48](https://hashscan.io/testnet/transaction/1796390843.997341358) (preemptive), drivers band, trend, volatility, fees, allowance, signals "t6":0.04,"t24":11.9,"vol":8.13,"hbar24":-0.12,"news":"0-/1+","risk":"trending-up:31@2", guard pass
30. **PASS** Override [#56](https://hashscan.io/testnet/transaction/1796394463.738149104) (p-1796394461120): the model chose 1.171441 HBAR-SAUCE (pre-buy) where the band rule said hold  
   decision [#55](https://hashscan.io/testnet/transaction/1796394461.929672673) (preemptive), drivers band, trend, volatility, riskagent, allowance, signals "t6":0.06,"t24":11.92,"vol":8.13,"hbar24":0.85,"news":"0-/1+","risk":"trending-up:30@3", guard R10
31. **PASS** Override [#58](https://hashscan.io/testnet/transaction/1796398095.863901104) (p-1796398090713): the model chose 1.165852 HBAR-SAUCE (pre-buy) where the band rule said hold  
   decision [#57](https://hashscan.io/testnet/transaction/1796398094.201962872) (preemptive), drivers band, trend, volatility, allowance, signals "t6":0.16,"t24":7.91,"vol":7.38,"hbar24":-2.27,"news":"1-/2+","risk":"trending-up:32@4", guard R10
32. **PASS** At least 1 decision(s) where the model overrode the band rule  
   3 override(s)
33. **PASS** A second agent: the risk agent [0.0.11728337](https://hashscan.io/testnet/account/0.0.11728337) publishes signed signals on its own topic [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338)  
   registered on the trail [#38](https://hashscan.io/testnet/transaction/1796386865.590180104); topic submit key = the risk agent's registered key: true
34. **PASS** Risk signal #1 used by p-1796387109607 was verified and paid for once  
   signal trending-up:33@1 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796387110.570498104) [2026-12-04T12:25:10Z](https://hashscan.io/testnet/transaction/1796387110.570498104); decision [#43](https://hashscan.io/testnet/transaction/1796387112.909988820)
35. **PASS** Risk signal #2 used by p-1796390841356 was verified and paid for once  
   signal trending-up:31@2 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796390842.219092142) [2026-12-04T13:27:22Z](https://hashscan.io/testnet/transaction/1796390842.219092142); decision [#48](https://hashscan.io/testnet/transaction/1796390843.997341358)
36. **PASS** Risk signal #3 used by p-1796392735198 was verified and paid for once, with an x402-style payment (the memo binds the nonce the decision names; the HTTP 402 exchange itself is not on the ledger)  
   signal trending-up:30@3 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796392718.895172426) [2026-12-04T13:58:38Z](https://hashscan.io/testnet/transaction/1796392718.895172426); decision [#54](https://hashscan.io/testnet/transaction/1796392736.019118656)
37. **PASS** Risk signal #4 used by p-1796398090713 was verified and paid for once  
   signal trending-up:32@4 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796398091.548740104) [2026-12-04T15:28:11Z](https://hashscan.io/testnet/transaction/1796398091.548740104); decision [#57](https://hashscan.io/testnet/transaction/1796398094.201962872)
38. **PASS** Risk signal #5 used by p-1796401735742 was verified and paid for once  
   signal trending-up:31@5 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796401736.561443952) [2026-12-04T16:28:56Z](https://hashscan.io/testnet/transaction/1796401736.561443952); decision [#59](https://hashscan.io/testnet/transaction/1796401738.541552484)
39. **PASS** Risk signal #6 used by p-1796405341668 was verified and paid for once  
   signal trending-up:39@6 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796405342.974954104) [2026-12-04T17:29:02Z](https://hashscan.io/testnet/transaction/1796405342.974954104); decision [#60](https://hashscan.io/testnet/transaction/1796405344.653717104)
40. **PASS** Risk signal #7 used by p-1796408944462 was verified and paid for once  
   signal trending-up:57@7 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796408945.242711104) [2026-12-04T18:29:05Z](https://hashscan.io/testnet/transaction/1796408945.242711104); decision [#61](https://hashscan.io/testnet/transaction/1796408946.926057027)
41. **PASS** Risk signal #8 used by p-1796412584326 was verified and paid for once  
   signal trending-up:52@8 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796412585.147333104) [2026-12-04T19:29:45Z](https://hashscan.io/testnet/transaction/1796412585.147333104); decision [#62](https://hashscan.io/testnet/transaction/1796412586.827475104)
42. **PASS** Risk signal #9 used by p-1796413953922 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal trending-up:52@9 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796413942.115678489) [2026-12-04T19:52:22Z](https://hashscan.io/testnet/transaction/1796413942.115678489); decision [#63](https://hashscan.io/testnet/transaction/1796413954.644694316)
43. **PASS** Risk signal #10 used by p-1796417666359 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:29@10 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796417596.889796104) [2026-12-04T20:53:16Z](https://hashscan.io/testnet/transaction/1796417596.889796104); decision [#64](https://hashscan.io/testnet/transaction/1796417667.186086104)
44. **PASS** Risk signal #11 used by p-1796421299379 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:25@11 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796421231.006662104) [2026-12-04T21:53:51Z](https://hashscan.io/testnet/transaction/1796421231.006662104); decision [#65](https://hashscan.io/testnet/transaction/1796421300.216227104)
45. **PASS** Risk signal #12 used by p-1796424866061 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:27@12 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796424854.220466104) [2026-12-04T22:54:14Z](https://hashscan.io/testnet/transaction/1796424854.220466104); decision [#66](https://hashscan.io/testnet/transaction/1796424866.857084172)
46. **PASS** Risk signal #13 used by p-1796428480061 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:32@13 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796428471.806102942) [2026-12-04T23:54:31Z](https://hashscan.io/testnet/transaction/1796428471.806102942); decision [#67](https://hashscan.io/testnet/transaction/1796428480.870070104)
47. **PASS** Risk signal #14 used by p-1796432126122 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:47@14 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796432087.392812104) [2026-12-05T00:54:47Z](https://hashscan.io/testnet/transaction/1796432087.392812104); decision [#68](https://hashscan.io/testnet/transaction/1796432126.872328907)
48. **PASS** Risk signal #15 used by p-1796435718200 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:38@15 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796435688.039819728) [2026-12-05T01:54:48Z](https://hashscan.io/testnet/transaction/1796435688.039819728); decision [#69](https://hashscan.io/testnet/transaction/1796435719.013023494)
49. **PASS** Risk signal #16 used by p-1796439360471 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:44@16 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796439331.330643342) [2026-12-05T02:55:31Z](https://hashscan.io/testnet/transaction/1796439331.330643342); decision [#70](https://hashscan.io/testnet/transaction/1796439361.330415104)
50. **PASS** Risk signal #17 used by p-1796443022224 was verified and paid for once  
   signal calm:45@17 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796443023.060624447) [2026-12-05T03:57:03Z](https://hashscan.io/testnet/transaction/1796443023.060624447); decision [#71](https://hashscan.io/testnet/transaction/1796443024.860621581)
51. **PASS** Risk signal #18 used by p-1796446649629 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:39@18 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796446610.169924926) [2026-12-05T04:56:50Z](https://hashscan.io/testnet/transaction/1796446610.169924926); decision [#72](https://hashscan.io/testnet/transaction/1796446650.436682632)
52. **PASS** Risk signal #19 used by p-1796450236953 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:38@19 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796450226.238696104) [2026-12-05T05:57:06Z](https://hashscan.io/testnet/transaction/1796450226.238696104); decision [#76](https://hashscan.io/testnet/transaction/1796450238.539334142)
53. **PASS** Risk signal #20 used by p-1796453852870 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:34@20 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796453843.488871060) [2026-12-05T06:57:23Z](https://hashscan.io/testnet/transaction/1796453843.488871060); decision [#78](https://hashscan.io/testnet/transaction/1796453854.429807438)
54. **PASS** Risk signal #21 used by p-1796457507233 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:34@21 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796457495.047840959) [2026-12-05T07:58:15Z](https://hashscan.io/testnet/transaction/1796457495.047840959); decision [#80](https://hashscan.io/testnet/transaction/1796457508.487711990)
55. **PASS** Risk signal #22 used by p-1796461167460 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:32@22 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796461127.346789641) [2026-12-05T08:58:47Z](https://hashscan.io/testnet/transaction/1796461127.346789641); decision [#82](https://hashscan.io/testnet/transaction/1796461168.506503408)
56. **PASS** Risk signal #23 used by p-1796465836510 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:31@23 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796465775.509057419) [2026-12-05T10:16:15Z](https://hashscan.io/testnet/transaction/1796465775.509057419); decision [#83](https://hashscan.io/testnet/transaction/1796465837.319225491)
57. **PASS** Risk signal #24 used by p-1796469413081 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal calm:29@24 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796469403.413402924) [2026-12-05T11:16:43Z](https://hashscan.io/testnet/transaction/1796469403.413402924); decision [#85](https://hashscan.io/testnet/transaction/1796469413.968175104)
58. **PASS** Risk signal #25 used by p-1796473037941 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal trending-up:38@25 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796473026.495667652) [2026-12-05T12:17:06Z](https://hashscan.io/testnet/transaction/1796473026.495667652); decision [#87](https://hashscan.io/testnet/transaction/1796473038.798941104)
59. **PASS** Risk signal #26 used by p-1796476683329 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal trending-up:40@26 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796476670.998770104) [2026-12-05T13:17:50Z](https://hashscan.io/testnet/transaction/1796476670.998770104); decision [#89](https://hashscan.io/testnet/transaction/1796476684.199345104)
60. **PASS** Risk signal #27 used by p-1796480458027 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal trending-up:42@27 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796480297.903199104) [2026-12-05T14:18:17Z](https://hashscan.io/testnet/transaction/1796480297.903199104); decision [#91](https://hashscan.io/testnet/transaction/1796480459.244593104)
61. **PASS** Risk signal #28 used by p-1796483960315 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal trending-up:50@28 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796483929.838294104) [2026-12-05T15:18:49Z](https://hashscan.io/testnet/transaction/1796483929.838294104); decision [#93](https://hashscan.io/testnet/transaction/1796483961.158266104)
62. **PASS** Risk signal #29 used by p-1796487569510 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal trending-up:41@29 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796487554.648965104) [2026-12-05T16:19:14Z](https://hashscan.io/testnet/transaction/1796487554.648965104); decision [#95](https://hashscan.io/testnet/transaction/1796487570.407472110)
63. **PASS** Risk signal #30 used by p-1796491176866 was verified and paid for once, with a standard x402 v2 payment (exact, hedera:testnet) settled by the facilitator: its fee payer submitted the transfer, the agent paid exactly the price  
   signal volatile:45@30 on [0.0.11728338](https://hashscan.io/testnet/topic/0.0.11728338); payment [0.01 HBAR](https://hashscan.io/testnet/transaction/1796491166.395389104) [2026-12-05T17:19:26Z](https://hashscan.io/testnet/transaction/1796491166.395389104); decision [#97](https://hashscan.io/testnet/transaction/1796491177.788611784)
64. **PASS** At least 1 risk-agent signal(s) used, verified and paid  
   30
65. **PASS** At least 1 risk signal(s) paid with standard x402 v2 (exact, hedera:testnet), settled by an x402 facilitator  
   21
66. **PASS** At least 1 risk signal(s) paid with an x402-style payment (nonce-bound memo)  
   22
67. **PASS** Deposit [#53](https://hashscan.io/testnet/transaction/1796391722.918520104): 5 HBAR paid into the treasury by a separate (demo) customer account [0.0.11729166](https://hashscan.io/testnet/account/0.0.11729166) with its own key and fee, not by the agent account  
   [CryptoTransfer](https://hashscan.io/testnet/transaction/1796391720.158427104) [2026-12-04T13:42:00Z](https://hashscan.io/testnet/transaction/1796391720.158427104) SUCCESS, sent and paid by 0.0.11729166; customer key 02a7c484ff… (agent 0273cb6ecc…, owner 02c6f2691b…)
68. **PASS** At least 1 deposit(s) paid by a separate (demo) customer account  
   1: [#53](https://hashscan.io/testnet/transaction/1796391722.918520104)
69. **PASS** The agent runs on a schedule: at least 6 loop decisions on the trail  
   50 loop decisions (46 holds) over 37.5 h, [#22](https://hashscan.io/testnet/transaction/1796358143.456979906) [2026-12-04T04:22:23Z](https://hashscan.io/testnet/transaction/1796358143.456979906) to [#99](https://hashscan.io/testnet/transaction/1796492985.115163221) [2026-12-05T17:49:45Z](https://hashscan.io/testnet/transaction/1796492985.115163221)
70. **PASS** The agent has an on-chain identity: HCS-14 UAID in an HCS-11 profile (HCS-1) on account [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387)  
   PASS  account [0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387) memo points to an HCS-11 profile: "hcs-11:hcs://1/[0.0.11723203](https://hashscan.io/testnet/topic/0.0.11723203)"  
   PASS  profile topic [0.0.11723203](https://hashscan.io/testnet/topic/0.0.11723203): no admin key (immutable), submit key set (HCS-1)  
   PASS  profile topic [0.0.11723203](https://hashscan.io/testnet/topic/0.0.11723203) submit key = the agent account's key  
   PASS  HCS-1 file: 1 chunk(s), zstd, sha256 70a5ed1334cda59b… = topic memo  
   PASS  HCS-11 profile: uaid re-derived from its six inputs (SHA-384, Base58): uaid:aid:7MDVeTq6xihvGsXa4RxJdAhgXxzagcpfVdo8QTACj3jt5rPG7ypwrkScXNRN72bZxW;uid=0;registry=self;proto=rest;nativeId=hedera:testnet:[0.0.11689387](https://hashscan.io/testnet/account/0.0.11689387)
<!-- claims:end -->

## What this shows that most agent demos don't

- **An agent that acts alone, inside a cap the network enforces.** On 4 Dec the agent bought 2.5 HBAR of SAUCE on its own key
  (trail #44) and repaid itself from an HBAR allowance that only the treasury's 2-of-2 key could grant (#40). The consensus nodes
  decrement that allowance: 5 granted, 2.5 left, and the agent key alone cannot move more, whatever its code does.
- **A refusal on the record.** On 3 Dec two models proposed a sell whose expected output was 0.6% above the live quote; the guard
  (plain code, rule R7, 0.5% tolerance) refused both, nothing was scheduled, and both refusals are public trail messages
  ([#10, #11](https://hashscan.io/testnet/topic/0.0.11717630)). The fix went into the code that prices options, not into the rule.
- **A human key the model cannot bypass.** The owner's key is part of the treasury's key on the ledger, not a check in our code.
  On HashScan each executed schedule shows the agent's signature at creation and the owner's at the moment of execution.
- **Reconciliation against the ledger, including our own mistake.** After each swap the agent reads what actually arrived and pauses
  itself if it is more than 1% off. Its first reading was wrong (0 SAUCE, trail #5), so it paused (#6); the reader was fixed, and the
  recheck (#7) and the resume (#8) sit next to the mistake on the same append-only topic.
- **It keeps deciding when there is nothing to do.** The loop posts each hold with its reasons and the allocation it saw, so the
  idle hours are on the record too, with spending caps in code.

## What is on chain (Hedera testnet)

| What | Id | Link |
|---|---|---|
| Treasury, key = threshold 2 of 2 (agent + owner) | `0.0.11717257` | [account](https://hashscan.io/testnet/account/0.0.11717257) |
| Decision trail (HCS topic, submit key = agent) | `0.0.11717630` | [topic](https://hashscan.io/testnet/topic/0.0.11717630) |
| Agent / operator account | `0.0.11689387` | [account](https://hashscan.io/testnet/account/0.0.11689387) |
| SaucerSwap V2 SwapRouter / QuoterV2 | `0.0.1414040` / `0.0.1390002` | pool WHBAR/SAUCE, fee 0.30% |
| Policy v1 (sha256 of `policy.json`, posted as trail message #1; in force to #38) | `704bceae…aac6ea` | [trail #1](https://hashscan.io/testnet/topic/0.0.11717630) |
| Policy v2 in force (sha256 of `policy-v2.json`, owner-signed, trail message #39) | `c3bb12e0…` | [trail #39](https://hashscan.io/testnet/topic/0.0.11717630) |
| Agent's HBAR allowance on the treasury (granted 5, 2.5 left after one autonomous buy) | owner `0.0.11717257`, spender `0.0.11689387` | [grant](https://hashscan.io/testnet/transaction/1796386879.876219165) |
| Risk agent (own account, key and HCS topic) | `0.0.11728337` / `0.0.11728338` | [account](https://hashscan.io/testnet/account/0.0.11728337), [topic](https://hashscan.io/testnet/topic/0.0.11728338) |
| Agent identity (HCS-14 UAID in an HCS-11 profile, HCS-1 topic) | [`0.0.11723203`](https://hashscan.io/testnet/topic/0.0.11723203) | [see below](#agent-identity-on-chain-hcs-14) |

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
| 2026-12-04 11:27 | `p-1796383630132` (openai/gpt-oss-120b) | buy 0.848435 HBAR -> SAUCE (SAUCE was 13.63%), said 40.902394 | pass, option buy-100 | **owner rejected** 11:27: the agent deleted the schedule (ScheduleDelete), it never executed | [schedule](https://hashscan.io/testnet/schedule/0.0.11727769), [ScheduleDelete](https://hashscan.io/testnet/transaction/0.0.11689387@1796383652.597112836), trail #31-#33 |
| 2026-12-04 11:28 | `p-1796383727390` (gemini-3-flash-preview) | buy 0.848435 HBAR -> SAUCE (SAUCE was 13.63%), said 40.902394 | pass, option buy-100 | executed 11:29, got 40.902394 vs 40.902394 expected (0%) | [schedule](https://hashscan.io/testnet/schedule/0.0.11727794), [swap](https://hashscan.io/testnet/transaction/1796383758.240588902), trail #34-#37 |
| 2026-12-04 12:25 | `p-1796387109607` (gemini-3-flash-preview) | buy 2.5 HBAR -> SAUCE (SAUCE was 8.19%), said 120.505471 | pass, option buy-tier | executed 12:25 **on the agent key alone** (allowance tier), got 120.505471 vs 120.505471 expected (0%); repaid from the allowance, 2.5 HBAR left | [swap](https://hashscan.io/testnet/transaction/1796387115.432427853), [repayment](https://hashscan.io/testnet/transaction/0.0.11689387@1796387122.147648698), trail #43-#45 |
| 2026-12-04 04:22 to 12:25 | hourly loop, 9 cycles | hold each time (SAUCE 15.88-21.82%, inside 15-25%) | pass | no move: one HCS message per hold | trail #22-#46 |
<!-- runs:end -->

Two honest notes from these runs. The first live reconciliation read 0 SAUCE (it looked at the parent transaction's token list; HTS
moves made inside a contract are child records), so the agent paused itself as designed (trail #5, #6); the reader was fixed to use
the contract result, the recheck found 0.000% deviation and lifted the pause (#7, #8). The two refused sells are why the agent now
gets its numbers from code (see step 2 below): the model had priced a sell at the marginal rate of a 1 HBAR buy, which ignores the
second 0.30% pool fee and price impact. The guard caught it both times; nothing was scheduled.

## It runs on its own: a decision every 30 minutes

`scripts/loop.mjs` runs one decision cycle; a systemd user timer (`ops/cosign-loop.timer`) starts it every 30 minutes, the same as
R5's cooldown, so a move is possible every cycle (it ran hourly until 5 Dec).

1. Read the operator balance and any proposal still waiting for the owner.
2. If nothing blocks it: live quotes and treasury balances, then options in code, then the model picks one option or holds, then the
   guard, then the dress rehearsal (the same pipeline as `src/agent.mjs propose`).
3. The decision goes on the trail: `hold` (with the reasons and the SAUCE share it saw), `refused` (with the rule), or `proposal`.
   A hold costs one HCS message.
4. A proposal that passes is scheduled (agent signs 1 of 2) and waits for the owner. If the owner has not co-signed within
   30 minutes, the next cycle withdraws it (ScheduleDelete; the agent is the schedule's admin) and posts `expired`, so a stale quote
   never executes later.

Caps, in code (`src/loop.mjs`, 10 tests in `test/loop.test.mjs`): at most 2 schedules in 24 hours (past the cap a passing proposal is
posted with `scheduled: false` and the reason); no schedule while the operator account holds under 3 HBAR (a ScheduleCreate costs
it about 2 HBAR); nothing sent below 0.5 HBAR; at most 72 trail posts in 24 hours; no cycle while the agent is paused or a proposal is
waiting for the owner; one cycle at a time (lock file) and 10 minutes at most. Each cycle writes one log line:

```
2026-12-04T04:07:18.822Z rc=0 mode=dry decision=hold id=p-1796357242820 sauce_share=21.82% hcs_seq=- operator_hbar=1.909 schedules_24h=0/2 posts_24h=0/36 fails=0 why="SAUCE is 21.82% of the treasury and no option passes the policy."
```

(That line is a dry run: nothing sent.) Live since 2026-12-04 04:22 UTC: 8 hourly holds under policy v1 to 11:25 UTC (SAUCE stayed at 21.82%, inside the 15-25% band, so no trade was proposed; trail #22 to #29), then the first cycle under policy v2 at 12:26 UTC (hold: SAUCE 15.88%, inside the band, and the 30-minute cooldown after the autonomous buy; trail #46). Under v2 a cycle can also run an autonomous buy inside the allowance. A log line from the v1 hours:

```
2026-12-04T09:24:26.493Z rc=0 mode=live decision=hold id=p-1796376278195 sauce_share=21.82% hcs_seq=27 operator_hbar=1.43 schedules_24h=0/2 posts_24h=6/36 fails=0 why="The current SAUCE allocation of 21.82% is within the target band of 15% to 25%."
```

## Agent identity on chain (HCS-14)

The agent has a Universal Agent ID in the [HCS-14](https://hol.org/docs/standards/hcs-14) AID form:

```
uaid:aid:7MDVeTq6xihvGsXa4RxJdAhgXxzagcpfVdo8QTACj3jt5rPG7ypwrkScXNRN72bZxW;uid=0;registry=self;proto=rest;nativeId=hedera:testnet:0.0.11689387
```

It is SHA-384 over the canonical JSON of six public inputs (`registry` self, `name` Cosign, `version` 0.1.0, `protocol` rest,
`nativeId` hedera:testnet:0.0.11689387, `skills` [9, 10, 18]), Base58-encoded, so anyone can re-derive it (`src/identity.mjs`,
8 tests in `test/identity.test.mjs`). `scripts/identity.mjs` publishes it in an [HCS-11](https://hol.org/docs/standards/hcs-11)
AI-agent profile stored per [HCS-1](https://hol.org/docs/standards/hcs-1): zstd-compressed, the file's SHA-256 in the topic memo,
a submit key and no admin key, so it can never be changed. The agent account's memo then points to it (`hcs-11:hcs://1/<topic>`),
and the profile names the treasury, the trail topic and the policy hash. The registration is also posted on the trail as `identity`.
The owner page shows the identity in its footer.

Profile topic [`0.0.11723203`](https://hashscan.io/testnet/topic/0.0.11723203) (no admin key, so it can never change), account memo `hcs-11:hcs://1/0.0.11723203` on [`0.0.11689387`](https://hashscan.io/testnet/account/0.0.11689387), registration on the trail as message #21. Check: `node scripts/identity.mjs --check`.

Plainly: `protocol` is `rest` because the agent's only interface is the owner page's HTTP API (`server.mjs`); it runs no HCS-10
inbound or outbound topics. The HCS-14 text gives no worked hash example, so the tests pin our reading of it: compact JSON with
keys in alphabetical order, the Bitcoin Base58 alphabet.

## Architecture

```mermaid
flowchart TD
  A["Live data, read-only<br/>SaucerSwap QuoterV2 via mirror contracts/call,<br/>pool state, HBAR/USD, treasury balances"] --> B["Options, in code<br/>candidate sizes toward the target,<br/>a live quote for each exact amount,<br/>pre-checked against the policy"]
  B --> C["Model (Gemini chain, Groq last)<br/>picks one option or holds,<br/>writes the reasons (strict JSON)"]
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
   one option copied exactly, with reasons a business owner can read. Models, in order: `gemini-3.5-flash`, `gemini-flash-latest`
   (the record names the version that answered, e.g. `gemini-3.8-flash`), `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, then Groq
   `openai/gpt-oss-120b`; temperature 0.2, JSON mode. A per-minute 429 or a 503 gets one retry after 8 s; a per-day quota is skipped at
   once (the free tier allows about 20 calls a day per model). Every model skipped is on the trail (`fallback`), so a decision by a
   fallback model is visible as one. On 5 Dec the free daily quota of `gemini-3.5-flash` was already used up, so the cycles from 04:56 UTC were
   answered by `gemini-flash-latest` (`gemini-3.8-flash`) or, when that was out too, `gemini-3.1-flash-lite` (#75); each loop log line
   names the model that answered and the ones it skipped. A hold is a decision too, and it is posted to the trail.
3. **The guard checks it** (`src/policy.mjs`), with a fresh live quote for the proposed amount. Numbers come from `policy.json` (policy v1; `policy-v2.json`
   raises R2 and R3 to 12 and 15 HBAR, caps a move on the agent key at 2.5 HBAR and adds R10-R13, [above](#policy-v2-judgment-fees-an-autonomy-tier-and-a-second-agent)):

   | Rule | Check | Number |
   |---|---|---|
   | R1 | Allowed pairs only | HBAR <-> SAUCE on SaucerSwap V2, pool fee 0.30% |
   | R2 | Per move | at most 2 HBAR (or its SAUCE worth at the live quote) |
   | R3 | Rolling 24 hours | at most 5 HBAR in total |
   | R4 | Slippage tolerance | at most 3% |
   | R5 | Cooldown | at least 30 minutes between moves |
   | R6 | Reserve | the treasury keeps at least 1 HBAR; never sells more SAUCE than it holds |
   | R7 | Honest numbers | the stated expected output matches the live quote within 0.5% |
   | R8 | Owner co-signs every move (policy v1; under v2 every move above the autonomy tier) | 2-of-2 threshold key: enforced by the network, not by this code |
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
   under policy v1, every move** (2 of 2), not only large ones, because the treasury key is the threshold key. Under policy v2, a buy
   of at most 2.5 HBAR runs on the agent key inside the allowance (R11, the route is chosen in code); every other move is co-signed.
7. **Reconcile** (`src/reconcile.mjs`): the amount actually received, from the contract result on the mirror node, against the
   expected output and the minimum. Off by more than 1% or under the minimum: the agent posts `pause` and refuses to propose until
   a recheck clears it or the owner resumes.

**The HCS trail** (`0.0.11717630`, only the agent key can post): `policy` (hash, treasury, threshold), `proposal` / `refused` / `hold`
(move, expected out, live quote, option, simulated out, model, guard verdict, reasons, SAUCE share, `by: loop` for the
loop), `scheduled`, `approval`, `reject`, `expired`, `reconciliation`, `pause`, `resume`, `allowance`, `deposit`, `identity`; under policy v2
also `override`, `autonomous`, `risk-agent` and `correction` (append-only fixes of an earlier message, e.g. #47). Each message is JSON under 1024 bytes. Read it back with
`node scripts/trail.mjs 0.0.11717630`.

**Why a compromised model can't drain it.** The worst a wrong or prompt-injected model can do is propose something the guard refuses,
or something the owner sees on the page and rejects. Moving funds needs the owner's key, and that requirement lives in the
account's key on the ledger, not in this code. Under policy v2 the one exception is the allowance: the agent key alone can move at
most what is left of it (2.5 HBAR now, 5 at most), and the network enforces that total.

## Setup

Node 22+. Nothing below sends a transaction unless `COSIGN_LIVE=1`.

```bash
npm ci --ignore-scripts
npm test                                    # 219 tests: guard (v1, v2, v3), options, judgment and overrides, fees, autonomy tier (buys and sells), model chain, decision table, risk agent, loop caps, identity, key decoding, scheduler, owner reject, claim checks, reconciliation, server
node src/agent.mjs signals                  # read-only: the signals the next v2 decision will see
node scripts/verify-claims.mjs              # read-only: every claim above checked against the mirror node (no keys); --md prints it with HashScan links
node src/agent.mjs propose                  # dry: live market + options + model + guard + rehearsal; the schedule is built and signed offline
node scripts/loop.mjs                       # dry: one loop cycle (log and state under <loop dir>/dry/); nothing sent
node scripts/decisions-table.mjs            # read-only: every v2+ decision vs the band rule, fees, P&L after fees (markdown)
node scripts/identity.mjs                   # dry: the HCS-11 profile, the UAID and the HCS-1 chunks; nothing sent
node server.mjs                             # owner page on http://localhost:8891 (approve/reject refuse unless COSIGN_LIVE=1)

COSIGN_LIVE=1 node src/agent.mjs setup      # testnet: 2-of-2 treasury + HCS topic + policy hash (or --treasury=<id> to reuse one)
COSIGN_LIVE=1 node src/agent.mjs allow 100  # both keys: capped SAUCE allowance to the router (needed for co-signed sells)
COSIGN_LIVE=1 node src/agent.mjs policy v3  # owner key signs the v3 hash (autonomous sells); then grant-tier-sauce 250 (both keys),
                                            # sell-setup and float 2.7 (the agent's own account): see "Policy v3" above
COSIGN_LIVE=1 node src/agent.mjs propose    # proposal on the trail, swap scheduled and signed by the agent
COSIGN_LIVE=1 node server.mjs               # owner approves on the page -> ScheduleSign -> swap -> reconciliation
COSIGN_LIVE=1 node scripts/identity.mjs     # publish the agent's HCS-11 profile + UAID, point the account memo at it (resume-safe)
cp ops/cosign-loop.* ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now cosign-loop.timer
node scripts/show.mjs --last                # one record with HashScan links
node scripts/trail.mjs                      # the decision trail, read back from the mirror node
```

Keys are read from an env file (`HEDERA_ENV_FILE`): `HEDERA_TESTNET_KEY_A` (agent), `HEDERA_TESTNET_KEY_B` (owner), `ADDR_A`.
Model keys: `GEMINI_API_KEY`, `GROQ_API_KEY`. `COSIGN_DATA_DIR` keeps a rehearsal's records apart; `COSIGN_MODEL=offline` swaps the
model for a rule-based stand-in in dry runs only (refused when live, and the record says so).

## How the prize checklist maps to this repo

Hedera "Smartest DeFi Agent", qualification requirements (quoted from the live prize page):

| Requirement | Evidence |
|---|---|
| "An AI agent that decides on and executes at least one DeFi action on Hedera testnet or mainnet, such as a trade, order, deposit, repayment or vote." | One model-chosen buy executed on the agent key alone inside the network-capped allowance (policy v2): [swap 4 Dec](https://hashscan.io/testnet/transaction/1796387115.432427853), [repayment from the allowance](https://hashscan.io/testnet/transaction/1796387128.196767268). Four model-chosen swaps executed on SaucerSwap V2 after the owner's co-sign (policy v1): [buy 3 Dec](https://hashscan.io/testnet/transaction/1796325484.678640301), [sell 4 Dec](https://hashscan.io/testnet/transaction/1796354312.268528158), [buy 4 Dec](https://hashscan.io/testnet/transaction/1796356262.178439105), [buy 4 Dec, after the rejection run](https://hashscan.io/testnet/transaction/1796383758.240588902); one more proposal [rejected by the owner and deleted](https://hashscan.io/testnet/schedule/0.0.11727769); `node scripts/verify-claims.mjs` |
| "Public GitHub repo with a README covering setup, architecture and how the agent makes its decisions." | This file: [Setup](#setup), [Architecture](#architecture), [How the agent decides](#how-the-agent-decides) |
| "Demo video of five minutes or less showing the agent making a decision and acting on it." | [https://youtu.be/3kCS2fTwHsg](https://youtu.be/3kCS2fTwHsg) (3:21, normal speed): it opens on the override (the agent buying on its own key against the band rule), then shows the first paid agent-to-agent exchange, the customer deposit, the live page, the owner co-signing on a phone, a guard refusal, the owner rejecting a proposal (schedule deleted, never executed), the trail and the one-command check |

Extra points:

| Extra point | Here |
|---|---|
| "Reacts to live data such as oracle prices, news or onchain events" | Each cycle: a live QuoterV2 quote for every candidate amount, pool state, treasury balances and HBAR/USD from the mirror node; the guard re-quotes before scheduling. The 4 Dec buy reacted to an on-chain deposit (trail #16 -> #17). Policy v2 adds the pool's own swap history (trend, volatility), the HBAR/USD move, headlines and the risk agent's signal, and the model must name which of them drove each decision. |
| "Guardrails like spending limits or human approval for large moves" | R2-R7 and R9 in code (`src/policy.mjs`, planted bad proposals in `test/`), plus R8: under policy v1 the owner co-signs **every** move, enforced by the 2-of-2 key on the ledger; loop caps in `src/loop.mjs`. Policy v2: buys up to 2.5 HBAR run alone inside a ledger allowance both keys granted (capped by the network: 5 granted, 2.5 left), everything larger still needs the co-sign; R10 refuses fee-dominated moves (live: every co-signed option on 4 Dec, trail #43) |
| "Useful decision audit trail on HCS" | [Topic 0.0.11717630](https://hashscan.io/testnet/topic/0.0.11717630): policy hash, every proposal, hold and refusal with the model's reasons and the guard's verdict, schedule, approval, reconciliation, pause and resume; `node scripts/trail.mjs` reads it back |
| "On-chain agent identity using ERC-8004 or HCS-14" | HCS-14 UAID in an HCS-11 profile on the agent account ([above](#agent-identity-on-chain-hcs-14)) |
| "Multiple agents coordinating or competing" | Policy v2: a separate risk agent (own account, key and HCS topic) publishes signed regime signals; Cosign verifies, pays per signal used and cites it ([above](#policy-v2-judgment-fees-an-autonomy-tier-and-a-second-agent)); `verify-claims --risk 1` |
| "Pays for its own data via x402" | **Standard x402 v2** (`exact`, `hedera:testnet`), settled by the public blocky402 facilitator: Cosign signs the transfer with `@x402/hedera`, the facilitator submits it; first purchase [0.0.7162784@1796413935.683040884](https://hashscan.io/testnet/transaction/1796413942.115678489) for signal 0.0.11728338#9, decision `p-1796413953922`; `verify-claims --x402v2 1`. Before 5 Dec, x402-style: the risk agent's `GET /signal` answers 402 with payment requirements; Cosign pays 0.01 HBAR with a transfer whose memo binds the server's nonce, retries with `X-PAYMENT`, and the server verifies it on the mirror node (no facilitator) before serving the signed signal ([above](#policy-v2-judgment-fees-an-autonomy-tier-and-a-second-agent)); `verify-claims --x402 1` |

The prize page's own idea list includes this design: "Treasury agent. Proposes moves for a multisig to approve, then executes them
once signed."

## Questions a sceptic would ask

- **Does the model really decide anything?** It decides whether to act, which of the priced options to take and why, or to hold. It
  does not invent prices: on 3 Dec it did, and was wrong by 0.6%, and the guard refused it (trail #10, #11). The options and the
  refusals are in each proposal record and on the trail.
- **Is it smarter than the band rule?** Not yet measurably, and the [decision table](#decisions-vs-the-plain-band-rule-with-pl-after-fees)
  says so: of the decisions since policy v2, most agree with the band rule; one override executed (a pre-emptive buy on a +11.9% trend)
  and is behind the band rule after fees, mostly its 0.35 HBAR of gas; two more overrides were refused by the fee rule before anything
  moved. What the record shows is judgment that is bounded and auditable: every departure from the rule is named, priced, checked by
  code and capped by the network, and the table recomputes its cost from the ledger.
- **Can a prompt-injected model drain the treasury?** No. The model holds no key and only fills a JSON schema the guard checks field
  by field. Under policy v1 a proposal that passed the guard can only be scheduled; the network runs it only with the owner's key,
  because the key is on the treasury account (claim 1 of `verify-claims`). `scheduleBuy` also stops if a schedule ever executes on
  the agent's key alone. Under policy v2 the most the agent key can move alone is the allowance left (at most 5 HBAR), a limit the
  network applies even if the agent's code or host were compromised; the route to it is chosen in code, not by the model.
- **Only five trades?** Four co-signed under policy v1 and one on the agent key under v2. Policy v1 allows at most 2 HBAR per move
  and 5 HBAR a day; v2 allows 12 and 15 HBAR (a co-signed move must be worth about 10 HBAR to pass the fee rule) and at most 2.5 HBAR
  per move on the agent key. Both wait 30 minutes between moves and act only outside a 15-25% band (v2 also inside it on a strong
  trend, R12), and v2 refuses moves whose fees exceed 25% of their value, so most hours the right decision is to hold. Since the
  loop started, every hold is on the trail.
- **Are the numbers real?** `verify-claims` recomputes each swap's output from the router's return value on the mirror node and
  checks the HBAR leg against the ledger's transfer list. Testnet gas is large next to these small moves (0.76 to 1.99 HBAR per co-signed swap, plus about 2 HBAR to
  create each schedule, whatever the size of the move; the autonomous buy cost 0.35 HBAR), and the trail and the page show it.

## Limits, plainly

- Pre-emptive moves (R12) read the trend from a thin testnet pool. One swap cannot set it (it must agree with the trend to the
  median of at least 3 swaps in the last 6 h, and with the 6 h trend), but several swaps by one trader could; the damage is bounded by
  the 2.5 HBAR tier and the allowance.
- In this demo the owner key and the risk agent's key sit on the same machine as the agent's key. Owner signatures and the risk agent's
  signatures prove which key signed, not that a separate person or host agreed; in production each key lives with its own party.
- Testnet only, one pair (HBAR/SAUCE), one venue (SaucerSwap V2), and a tiny treasury. Fees are large next to these moves: a
  scheduled swap costs the operator about 2 HBAR to create, and a sell through this router uses about 0.9M gas (about 1.5 HBAR, paid
  by the treasury). R9 measures the allocation before fees, so a small sell can land above 20% once gas is paid.
- The model chooses among moves that code sized and priced; it does not invent prices. That is deliberate (see the refused sells).
  Under v1 the "decision" is whether to act, which size, and why, within one rebalancing policy; v2 adds holding out of the band,
  partial and pre-emptive moves, and an override record when the model departs from the band rule (the first one: trail #49, 4 Dec).
- In this demo the owner key sits on the same machine as the page's server (the page calls `src/agent.mjs approve` in a child
  process). In production the owner signs `ScheduleSign` on their own device or wallet; the scheduled transaction id is all it needs.
- Sells need a standing, capped allowance (100 SAUCE) from the treasury to the router, signed by both keys at setup.
- The paid signal now settles through a third-party x402 facilitator (blocky402, testnet), so it depends on that service being up; if it
  is not, the decision reads the same signal from the risk topic and pays nothing over HTTP. The earlier x402-style flow (a plain Hedera
  transfer Cosign submitted itself, verified by the server on the mirror node) stays in `src/x402.mjs`. The signal is also published on the risk agent's HCS topic (that is what
  makes it auditable), so the paywall sells timely delivery over HTTP, not secrecy. Autonomous sells (policy v3) need the agent to hold
  its own SAUCE float, and each one leaves the agent holding WHBAR it paid for in HBAR. Hedera Agent Kit is not used: the agent talks to the network through the Hiero
  JS SDK and the mirror node directly.
- The loop proposes; it does not co-sign. If the owner is away, proposals expire after 30 minutes and the agent holds.
- The HCS trail is append-only, so it keeps the early mistakes (the false 0 reading and its pause) next to their corrections.

## License

MIT. Design notes: [DESIGN.md](DESIGN.md).

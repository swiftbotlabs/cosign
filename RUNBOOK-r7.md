# RUNBOOK-r7: local-agent steps (timer to 30 min, policy v3 autonomous sells)

Run in `/data/ethglobal-agentic/cosign` on master (r7 head fast-forwarded). Steps marked LIVE send on Hedera testnet (testnet HBAR
only, no mainnet, no real money). Do them between loop cycles: not within 3 minutes of a cycle start
(`systemctl --user list-timers 'cosign-*'`). Never use port 8787.

Money (testnet HBAR from the operator/agent account 0.0.11689387, which held 41.66 HBAR at 04:10Z on 5 Dec; HBAR/USD 0.0437):
step 2 ~0.01 (one HCS message), step 3 ~3.2 (two token associations ~$0.05 each + one allowance approval ~$0.05), step 4 ~3.3
(2.7 HBAR float + gas), step 5 ~1.2 (allowance approval + HCS). Total about 7.7 HBAR. The 30-minute loop then costs about 0.02 HBAR a
cycle (one HCS message, plus 0.01 HBAR per new risk signal), about 1 HBAR a day. No top-up is needed; keep the operator above 10 HBAR.
An autonomous sell, when one happens, needs the agent to hold the proceeds (up to 2.5 HBAR) + gas (~0.5) + 0.5 spare in HBAR.

## 0. Preflight (read-only)

```bash
cd /data/ethglobal-agentic/cosign && git log --oneline -1
export NODE_PATH=/data/motion/node_modules && npm test          # all pass, 0 fail (count in STATUS-round7.md)
node scripts/verify-claims.mjs --loop 6 --identity --reject --autonomy 2 --risk 1 --override 1 --x402 1 --x402v2 1 --customer 1   # all PASS, rc 0
tail -2 /data/ethglobal-agentic/cosign-loop/loop.log           # last cycle rc=0
```

## 1. Loop every 30 minutes (no send)

```bash
cp ops/cosign-loop.timer ~/.config/systemd/user/cosign-loop.timer
systemctl --user daemon-reload && systemctl --user restart cosign-loop.timer
systemctl --user list-timers cosign-loop.timer --no-pager    # NEXT within 30 min of LAST
systemctl --user cat cosign-loop.service | grep -E 'COSIGN_(X402|RISK_URL)'   # the x402v2 drop-in is untouched
```
Check after the next two cycles: two new lines in `/data/ethglobal-agentic/cosign-loop/loop.log`, about 30 min apart, rc=0,
`posts_24h=N/72`. Rollback: `cp` the old timer back (OnUnitActiveSec=60min) and repeat the reload/restart.

## 2. Switch to policy v3 (LIVE, the owner key signs the new hash)

```bash
node src/agent.mjs policy v3                       # dry: "would post policy policy-v3.json 252837ff8b387eee ... bytes"
COSIGN_LIVE=1 node src/agent.mjs policy v3         # "policy in force: policy-v3.json 252837ff8b387eee trail seq N"
python3 -c "import json;print(json.load(open('data/state.json'))['policy_file'])"    # policy-v3.json
node scripts/verify-claims.mjs | grep -i "policy"  # PASS: the switch to v3 is signed by the owner key
```
From the next cycle, every decision cites the v3 hash. Until steps 3-5 are done, a sell still goes to the co-sign route (no SAUCE
allowance on the ledger), so this step alone changes nothing about what the agent can do. Rollback: `COSIGN_LIVE=1 node src/agent.mjs policy v2`.

## 3. Prepare the agent's own account for sells (LIVE, agent key only)

```bash
node src/agent.mjs sell-setup                      # dry: "sell setup built offline: associate ... bytes, router-allowance ... bytes"
COSIGN_LIVE=1 node src/agent.mjs sell-setup        # "sell setup associate 0.0.11689387@..." and "sell setup router-allowance ..."
curl -s "https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11689387/tokens?token.id=0.0.1183558"       # SAUCE associated (balance 0)
curl -s "https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11689387/tokens?token.id=0.0.15058"         # WHBAR associated
curl -s "https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11689387/allowances/tokens?spender.id=0.0.1414040"   # 300 SAUCE (300000000)
```
Rerun-safe: associations already on the ledger are skipped; the router allowance is simply set again.

## 4. Buy the agent's SAUCE float (LIVE, the agent's own HBAR; the treasury is not involved)

```bash
node src/agent.mjs float 2.7                       # dry: "float buy built offline: 2.7 HBAR -> ~132 SAUCE to the agent"
COSIGN_LIVE=1 node src/agent.mjs float 2.7         # "agent float 2.7 HBAR -> ~ 132 SAUCE 0.0.11689387@..."
curl -s "https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11689387/tokens?token.id=0.0.1183558"       # balance ~132000000
```
Run once. The float is paid back in SAUCE after every sell, so it does not need topping up. If the command fails, read the ledger
(`curl .../accounts/0.0.11689387/tokens?token.id=0.0.1183558`) before rerunning: never buy twice blind.

## 5. Grant the SAUCE allowance (LIVE, both keys: the treasury is 2-of-2)

```bash
node src/agent.mjs grant-tier-sauce 250            # dry: "SAUCE allowance grant built and signed by both keys offline"
COSIGN_LIVE=1 node src/agent.mjs grant-tier-sauce 250
curl -s "https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11717257/allowances/tokens?spender.id=0.0.11689387&token.id=0.0.1183558"
# expect amount_granted 250000000, amount 250000000; trail: an `allowance` message (token SAUCE, amount 250, cap 250, agent + owner)
node scripts/verify-claims.mjs | grep -i "sells"   # PASS: "Autonomy tier (sells): the treasury granted the agent 250 SAUCE ..."
```
Rollback (revoke): `COSIGN_LIVE=1 node src/agent.mjs grant-tier-sauce 0`.

## 6. Rehearse a sell, dry (no send), then let the loop decide

```bash
D=$(mktemp -d -p ~/agent/tmp) && cp data/state.json data/risk.json $D/
COSIGN_DATA_DIR=$D COSIGN_MODEL=offline COSIGN_REHEARSE_TREASURY=20,400 node src/agent.mjs propose
# expect: options "sell-tier ... autonomous ... pass" (sell-100 is worth over 2.5 HBAR at mid: co-sign route, refused R10), band rule sell-tier, "simulation autonomous {"ok":true ...}",
# "dry: autonomous sell (agent float -> WHBAR) + HBAR proceeds to the treasury + approved SAUCE repayment built offline"
```
Before steps 3-5 the same command shows `simulated swap failed` and `refused_by_guard ... SIM` (the positive control: no float, no sell).
A live autonomous sell happens only when a decision chooses one: SAUCE above 25% (sell back toward 20%) or a pre-emptive sell inside the
band on a 24 h trend of -3% or worse (R12). Nothing here forces one. When one runs, check:
```bash
grep 'decision=autonomous' /data/ethglobal-agentic/cosign-loop/loop.log | tail -1
node scripts/verify-claims.mjs --autonomy 3        # PASS "Autonomous sell for p-...: ... the treasury got the HBAR before it repaid the SAUCE"
```
If a sell is cut off midway the loop stops with `run node src/agent.mjs finish-auto <id>`: run exactly that (it reads the ledger
first and never sends a second proceeds payment or repayment).

## 7. Refresh the README numbers (no send)

```bash
node scripts/decisions-table.mjs --readme          # rewrites the decision table between its markers
node scripts/verify-claims.mjs --loop 6 --identity --reject --autonomy 2 --risk 1 --override 1 --x402 1 --x402v2 1 --customer 1 --md --readme
npm test 2>&1 | grep '^# pass'                     # if the count changed, update it in README "Setup" and STATUS
git add README.md && git commit -m "README: decision table and claims refreshed"   # local only; no push from a builder
```

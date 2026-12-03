# Cosign

A DeFi treasury agent on Hedera that can propose a move but can never make one alone. The treasury account's key is a 2-of-2 threshold key
(agent + owner); the agent wraps each SaucerSwap move in a scheduled transaction, and it runs only when the owner co-signs.

Status: in development (ETHGlobal Agentic Markets, 3-6 Dec 2026). Design: [DESIGN.md](DESIGN.md).

## Spike (testnet)
```
npm ci --ignore-scripts
node spike/spike.mjs --dry-run   # builds and signs everything offline, simulates the quote and swap read-only; sends nothing
node spike/spike.mjs             # live testnet run
```

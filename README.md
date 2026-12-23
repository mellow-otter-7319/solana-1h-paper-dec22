# solana-1h-paper-dec22

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/mellow-otter-7319/solana-1h-paper-dec22/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/mellow-otter-7319/solana-1h-paper-dec22/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`): a **volatility-regime switch**.
Paper money only; no real funds are traded.

## Strategy

Every 12 hourly bars the bot classifies the market from the equal-weight
index of the 7-symbol universe over the trailing 12 bars, then switches
playbook — the same signal means opposite things in different regimes:

- **Falling knife** (index 12h return < −1.5%): hold cash, sell everything.
- **Storm** (index realised vol > 0.80%/bar): defensive trend — up to 2
  symbols with a positive 12h return, best return/vol first, 18% each.
- **Calm** (index realised vol < 0.40%/bar): mean reversion — the 3 weakest
  12h performers (excluding any down >8%, a broken dip), 24% each.
- **Normal** (otherwise): risk-adjusted momentum — top 3 by 12h return/vol,
  24% each.

Between reviews a risk check every 4 bars exits to cash in a storm downtrend.
Turnover is deliberately low (fees, slippage and pool impact are charged per
trade): holdings are only rebalanced when more than 3% of equity from target,
weights stay under the 25% per-symbol cap, and buys deferred by a review's
sells are sent on the next batch. A guardrail rotation keeps the entry above
the 8-trade minimum. Only bars already seen are used — no lookahead, no
clock, no randomness — so repeated runs produce identical orders.

## Run it

```sh
node main.ts
```

Speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout (hello,
then one batch of 1h bars at a time, one reply of orders per batch) via the
vendored `vendor/makefun-bars.ts` shim. Node 22.18+, offline, no dependencies.

---

<sub>Entered on [make.fun](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>

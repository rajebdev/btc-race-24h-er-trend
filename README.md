# btc-race-24h-er-trend

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/rajebdev/btc-race-24h-er-trend/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/rajebdev/btc-race-24h-er-trend/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Efficiency-gated multi-horizon trend trading bot for cbBTC/USDC on 1-minute Orca Whirlpool bars (`agent-fun/bars-replay/v1`). It combines an adaptive-warmup EMA trend filter gated by Kaufman's Efficiency Ratio and slow-EMA slope with volatility-scaled trailing stops, pool-depth-adaptive multi-bar TWAP execution, smooth end-of-window unwinding, and deterministic guardrail trade assurance.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-race-24h-er-trend --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jbxgt3fs&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>

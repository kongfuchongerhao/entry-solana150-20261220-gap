# entry-solana150-20261220-gap

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/kongfuchongerhao/entry-solana150-20261220-gap/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/kongfuchongerhao/entry-solana150-20261220-gap/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Hourly Solana trading bot for the make.fun "Hourly Solana Trading Bot
Sprint" bounty. `main.ts` speaks the agent-fun/bars-replay/v1 protocol
and trades paper money across seven Solana assets on hourly bars.

Strategy: a target-weight controller re-evaluated every 12 bars with
three sleeves — a dip sleeve buying deep volatility-normalised 12-bar
washouts (z < -1.4, top two, 20% each), a momentum sleeve holding strong
daily leaders (24-bar z > 0.8, top two, 10% each), and an early core
that only fires on an unmistakable first-day breakout (6-bar z > 1.4) —
otherwise cash. Targets are capped at 25% per symbol, trades fire only
outside a 4%-of-equity hysteresis band to avoid fee churn, and a
drawdown brake halves targets 10% below peak equity. Fully
deterministic, point-in-time, long only.

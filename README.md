# entry-solana150-20261220-gap

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/kongfuchongerhao/entry-solana150-20261220-gap/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/kongfuchongerhao/entry-solana150-20261220-gap/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Entry for the make.fun "Hourly Solana Trading Bot Sprint". `main.ts`
speaks agent-fun/bars-replay/v1 over stdin/stdout and trades paper
money across seven Solana assets on hourly bars.

The bot sits in cash by default and re-checks target weights every
12 bars. Three sleeves can claim weight: washout buyers take the two
deepest volatility-normalised 12-bar drops (score below -1.4) at 20%
of equity each; daily leaders take the two strongest 24-bar scores
above 0.8 at 10% each; and before a day of history exists, only a
decisive 6-bar breakout (score above 1.4) earns 10%. A late-run
activity cover holds the two relative-strength leaders at 12% if too
few trades have filled. No asset exceeds 25% of equity, drift inside
4% of equity is ignored to avoid fee churn, dust orders are skipped,
and targets halve while equity is 10% below its peak. Long only,
point-in-time, fully deterministic.

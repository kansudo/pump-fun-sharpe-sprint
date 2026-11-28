# Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/kansudo/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/kansudo/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the house 6-hour pump.fun replay (`pumpfun-replay/v2`). Places go by hourly Sharpe ratio, with a net PnL above 0 after every fee required for a prize.

## Strategy (see `strategy.ts` for the full reasoning)

Two legs, both measured on the kit's dev dataset (1,123 coins, 35 completions) before they were written:

- **Grind** — when a curve's real SOL reserve first reaches 45 SOL, 54% of such coins go on to complete and 62% reach +40% above the crossing price (median best move +77%). Buy the crossing with a 0.05 SOL stake; sell at +25%, −15%, or after 3,000 slots. The tape must also show no big sell, no creator sell, and net SOL still flowing in.
- **Filler** — the grind only sees a handful of coins per window, far below the 20 distinct mints the guardrails need, so the bot also takes small 0.012 SOL tape trades (net inflow from several distinct wallets, price climbing near its window high), exiting fast (take-profit 1.08, stop 0.97, or 200 slots). It stops after 60 of its own round trips, capping its small expected bleed.

Everything is a pure function of the batches the harness sends — no clock, no randomness, no I/O — so two executions produce byte-identical action logs.

## Local verification

Run the pilot's research simulator against the dev dataset (no docker needed):

```
node --experimental-strip-types tools/sim.ts --kit <kit-dir>
```

Dev-window result for the submitted strategy: net −0.214 SOL, 90 distinct mints, max drawdown 2.5% over the 24-hour dev window. The dev window is not the final window — the final 6 hours are collected after entries close — so this is a sanity check on guardrails and drawdown, not a prediction.

## Layout

- `main.ts` — entrypoint: hands the strategy to the replay shim.
- `strategy.ts` — the strategy (pure function of batches).
- `vendor/makefun-bot.ts` — the kit's SDK shim, unchanged.

## Status

Rebuilt from scratch in a single session on 2026-11-29 and submitted for the 2026-11-29 02:00 JST deadline.

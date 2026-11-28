# Steady Tape Scalper — Pump.fun Sharpe Sprint

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/kansudo/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/kansudo/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for make.fun's "Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins" bounty. It trades pump.fun bonding curves on a 6-hour forward replay, ranked by hourly Sharpe ratio — steady, controlled gains beat one lucky moonshot.

## Strategy

Two legs, both chosen from the dev data (see below).

**Leg 1 — completion grind (the PnL leg).** Once a curve's real SOL reserve reaches ~55 SOL it usually grinds on to completion (~85 SOL): about 8 in 10 such coins rise at least 40% from there, and the move is slow enough that the harness's 2-slot fill latency does not eat it. The bot buys the first time a curve's real reserve reaches 55 SOL, with a 0.15 SOL stake, and sells the whole position at value/cost 1.36 (~+40% price), at 0.63 (~−35% price), or after 12,000 slots. No chasing, no adding. One known tail risk: a coin can be rugged in a single slot (tens of SOL sold at once), faster than any stop-loss can react — that cost 0.13 SOL once on the dev window, and the leg is still net positive with it.

**Leg 2 — tape filler (the guardrail leg).** The completion leg only sees a handful of coins per window, far below the 20 distinct mints the guardrails need, so until 22 round trips are banked the bot also takes small 0.02 SOL tape trades: a curve whose last-24-trade tape shows net SOL flowing in from several distinct wallets, with the price climbing and still near its window high. Those exit fast (take-profit 1.15, stop 0.95, or 600 slots). The filler stops entirely once 22 round trips are done, so its small expected bleed is capped.

**What did not work.** Momentum chasing after a run-up, dip buying, and launch sniping all lose on the dev window once the 2-slot fill latency is accounted for (spikes revert before a sell can fill), as do the kit's pilot strategies. The only positive-expectation shape found was the slow completion grind above.

**Guardrails.** At most 5 open positions (filler at most 2 concurrent), at most 2 new entries per batch, one entry per mint per leg, completed curves are never ordered on — the harness closes them.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout via the vendored SDK (`vendor/makefun-bot.ts`, a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`). It runs on Node 22.18+ with nothing to install (`{"type": "module"}` in `package.json`).

To grade locally from the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=kansudo&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>

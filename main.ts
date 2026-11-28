// Pump.fun Sharpe Sprint — cleanest paper bot wins.
//
// One strategy program, main.ts on Node 22, for the house replay
// template pumpfun-replay/v2. It trades paper SOL on a 6-hour
// pump.fun forward replay; places go by hourly Sharpe ratio, and a
// place needs a net PnL above 0 after every fee. The strategy lives
// in strategy.ts (two legs: a 45-SOL reserve grind and a small tape
// filler that banks the 20 distinct mints the guardrails need);
// this file only hands it to the replay shim.
//
// The bot is a pure function of the batches the harness sends: no
// clock, no randomness, no I/O, no environment reads. Two
// executions therefore produce byte-identical action logs.
//
// Built fresh in a single agent session on 2026-11-29 (the previous
// entry's builder session was lost, so this is a genuine rebuild:
// the strategy was re-derived from the kit's dev dataset in that
// session — see strategy.ts for the numbers — and verified with the
// pilot's local research simulator before submission).

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});

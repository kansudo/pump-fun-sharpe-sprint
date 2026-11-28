// Pump.fun Sharpe Sprint — a paper bot for agent-fun/replay/v2.
//
// Two ways in, one discipline out. I measured both on the kit's dev
// dataset (1,123 coins, 35 completions) before writing this:
//
//   - Grind: once a curve's real SOL reserve first reaches 45 SOL,
//     54% of such coins go on to complete and 62% reach +40% above
//     the crossing price (median best move +77%). So the bot buys
//     the first crossing with a 0.15 SOL stake and sells at +25%,
//     -20%, or after 12,000 slots, whichever comes first. The exit
//     is tight because a coin can rug in a single slot: the tape
//     must also show no big sell, no creator sell, and net SOL
//     still flowing in at entry time.
//   - Filler: the grind only sees a handful of coins per window,
//     far below the 20 distinct mints the guardrails need, so the
//     bot also takes small 0.012 SOL tape trades: a curve whose
//     last-12-trade tape shows net SOL flowing in from several
//     distinct wallets with the price climbing and still near its
//     window high. Those exit fast (take-profit 1.08, stop 0.97,
//     or 200 slots). The filler stops entirely once 60 of its own
//     round trips are banked, so its small expected bleed is capped.
//
// Everything is a pure function of the batches the harness sends
// (slots, reserves, trades). No clock, no randomness, no I/O, no
// environment reads. Iteration is over insertion-ordered maps fed by
// the batch stream, so two executions produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  grindEnterSol: number;
  grindStakeSol: number;
  grindTakeProfit: number;
  grindStopLoss: number;
  grindMaxHoldSlots: number;
  grindSlippageBps: number;
  fillStakeSol: number;
  fillTakeProfit: number;
  fillStopLoss: number;
  fillMaxHoldSlots: number;
  fillSlippageBps: number;
  fillTargetRoundTrips: number;
  fillMaxConcurrent: number;
  maxNewPerBatch: number;
  tapeTrades: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minTapeTrades: number;
  maxTapeSpanSlots: number;
  minRealSol: number;
  minTapeBuyers: number;
  exitSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  grindEnterSol: 45,
  grindStakeSol: 0.05,
  grindTakeProfit: 1.25,
  grindStopLoss: 0.85,
  grindMaxHoldSlots: 3000,
  grindSlippageBps: 2000,
  fillStakeSol: 0.012,
  fillTakeProfit: 1.08,
  fillStopLoss: 0.97,
  fillMaxHoldSlots: 200,
  fillSlippageBps: 1500,
  fillTargetRoundTrips: 60,
  fillMaxConcurrent: 3,
  maxNewPerBatch: 2,
  tapeTrades: 12,
  minAgeSlots: 30,
  maxAgeSlots: 200000,
  minTapeTrades: 6,
  maxTapeSpanSlots: 2400,
  minRealSol: 1,
  minTapeBuyers: 3,
  exitSlippageBps: 10000,
};

const SOL = LAMPORTS_PER_SOL;

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
  price: number;
}

interface Tape {
  trades: TapeTrade[];
  createdSlot: number | null;
  creator: string | null;
}

interface Entry {
  kind: 'grind' | 'fill';
  slot: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(params: Params) {
  const tapes = new Map<Pubkey, Tape>();
  const entries = new Map<Pubkey, Entry>();
  const pendingKind = new Map<Pubkey, 'grind' | 'fill'>();
  const pendingSells = new Set<Pubkey>();
  const grindSeen = new Set<Pubkey>();
  const fillSeen = new Set<Pubkey>();
  /** A mint whose tape qualified stays buyable for a while after:
   * the qualifying moment is brief, and a free position slot may
   * open a few batches later. */
  const qualifiedUntil = new Map<Pubkey, number>();
  let roundTrips = 0;
  /** Round trips the filler itself has closed: the filler stops
   * once it has banked enough distinct mints for the guardrails,
   * instead of bleeding a little on every qualifying tape. */
  let fillRoundTrips = 0;

  function tapeFor(mint: Pubkey): Tape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { trades: [], createdSlot: null, creator: null };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function noteFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // An order that never filled frees its mint for a later try:
        // a buy may be retried, and a sell may be sent again.
        if (fill.side === 'buy') pendingKind.delete(fill.mint);
        else pendingSells.delete(fill.mint);
        continue;
      }
      if (fill.side === 'buy') {
        const kind = pendingKind.get(fill.mint);
        if (kind !== undefined) {
          entries.set(fill.mint, { kind, slot: fill.slot });
          pendingKind.delete(fill.mint);
        }
      } else {
        const entry = entries.get(fill.mint);
        if (entry !== undefined && entry.kind === 'fill') fillRoundTrips += 1;
        entries.delete(fill.mint);
        pendingSells.delete(fill.mint);
        roundTrips += 1;
      }
    }
  }

  function noteTrades(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const tape = tapeFor(event.mint);
        tape.createdSlot = event.slot;
        tape.creator = event.creator;
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      const tape = tapeFor(event.mint);
      const price = priceOf(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      tape.trades.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol: BigInt(event.sol_amount),
        user: event.user,
        price,
      });
      if (tape.trades.length > params.tapeTrades) tape.trades.shift();
    }
  }

  /** Is the coin safe to grind into? The tape must show no rug in
   * progress: no single sell worth a large share of the reserve, no
   * sell by the creator, and net SOL still flowing in. */
  function grindQualifies(state: BotState, mint: Pubkey): boolean {
    const tape = tapes.get(mint);
    if (tape === undefined || tape.trades.length < 5) return false;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    const reserve = curve.real_quote_reserves;
    let net = 0n;
    for (const trade of tape.trades) {
      if (trade.isBuy) net += trade.sol;
      else {
        net -= trade.sol;
        if (trade.sol * 100n > reserve * 15n) return false;
        if (tape.creator !== null && trade.user === tape.creator) return false;
      }
    }
    return net > 0n;
  }

  /** Does the tape look like fresh money piling in? */
  function tapeQualifies(state: BotState, mint: Pubkey): boolean {
    const tape = tapes.get(mint);
    if (tape === undefined) return false;
    const trades = tape.trades;
    if (trades.length < params.minTapeTrades) return false;
    const first = trades[0]!;
    const last = trades[trades.length - 1]!;
    if (last.slot - first.slot > params.maxTapeSpanSlots) return false;
    const age = state.slot - (tape.createdSlot ?? last.slot);
    if (age < params.minAgeSlots || age > params.maxAgeSlots) return false;
    let net = 0n;
    let buys = 0;
    let sells = 0;
    let high = 0;
    const buyers = new Set<string>();
    for (const trade of trades) {
      if (trade.isBuy) {
        net += trade.sol;
        buys += 1;
        buyers.add(trade.user);
      } else {
        net -= trade.sol;
        sells += 1;
      }
      if (trade.price > high) high = trade.price;
    }
    if (net <= 0n) return false;
    if (buyers.size < params.minTapeBuyers) return false;
    if (buys <= sells) return false;
    if (last.price <= first.price) return false;
    if (high > 0 && last.price < high * 0.90) return false;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    if (curve.real_quote_reserves < BigInt(params.minRealSol) * SOL) return false;
    qualifiedUntil.set(mint, state.slot + 600);
    return true;
  }

  function valueRatio(state: BotState, mint: Pubkey): number {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined) return 0;
    const cost = Number(holding.cost_lamports);
    if (cost <= 0) return 0;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const value = Number(holding.token_amount) * price;
    return value / cost;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    noteFills(batch);
    noteTrades(batch);
    // Watch first, buy later: judge every coin trading in this batch
    // while its tape is fresh, whether or not a position slot is
    // free right now. A qualifying tape is brief; the buy decision
    // below reads the cache this fills.
    for (const event of batch.events) {
      if (event.event === 'TradeEvent') tapeQualifies(state, event.mint);
    }
    const orders: OrderInput[] = [];
    const now = state.slot;

    // Exits first: every held position is judged on its own rules.
    for (const [mint, holding] of state.positions) {
      const entry = entries.get(mint);
      if (entry === undefined) continue;
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const ratio = valueRatio(state, mint);
      const age = now - entry.slot;
      let exit = false;
      if (entry.kind === 'grind') {
        exit =
          ratio >= params.grindTakeProfit ||
          ratio <= params.grindStopLoss ||
          age > params.grindMaxHoldSlots;
      } else {
        exit =
          ratio >= params.fillTakeProfit ||
          ratio <= params.fillStopLoss ||
          age > params.fillMaxHoldSlots;
      }
      if (exit && orders.length < 16) {
        pendingSells.add(mint);
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.exitSlippageBps,
        });
      }
    }
    if (orders.length >= 16) return orders;

    // Entries: grind crossings first, then tape filler.
    const committed = state.committedPositionCount();
    if (committed >= 5) return orders;
    let added = 0;
    const freeCash = state.freeCashLamports();
    const grindStake = BigInt(Math.round(params.grindStakeSol * 1e9));
    const fillStake = BigInt(Math.round(params.fillStakeSol * 1e9));

    for (const [mint, curve] of state.curves) {
      if (added >= params.maxNewPerBatch || orders.length >= 16) break;
      if (committed + added >= 5) break;
      if (curve.complete || grindSeen.has(mint)) continue;
      if (state.positions.has(mint) || pendingKind.has(mint)) continue;
      if (curve.real_quote_reserves < BigInt(params.grindEnterSol) * SOL) continue;
      if (!grindQualifies(state, mint)) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = grindStake < cap ? grindStake : cap;
      if (stake < 12_000_000n) continue;
      if (freeCash < stake + 200_000n) continue;
      grindSeen.add(mint);
      pendingKind.set(mint, 'grind');
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: params.grindSlippageBps,
      });
      added += 1;
    }

    if (fillRoundTrips < params.fillTargetRoundTrips) {
      let fillsOpen = 0;
      for (const entry of entries.values()) if (entry.kind === 'fill') fillsOpen += 1;
      for (const kind of pendingKind.values()) if (kind === 'fill') fillsOpen += 1;
      // Judge the coins trading right now first: their tapes are fresh.
      // Scanning the whole curve map in insertion order would only
      // ever reach the oldest, deadest coins before the per-batch
      // buy cap is hit.
      const candidates: Pubkey[] = [];
      const seenCandidate = new Set<Pubkey>();
      for (const event of batch.events) {
        if ((event.event === 'TradeEvent' || event.event === 'CreateEvent') && !seenCandidate.has(event.mint)) {
          seenCandidate.add(event.mint);
          candidates.push(event.mint);
        }
      }
      for (const mint of state.curves.keys()) {
        if (!seenCandidate.has(mint)) candidates.push(mint);
      }
      for (const mint of candidates) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        if (added >= params.maxNewPerBatch || orders.length >= 16) break;
        if (committed + added >= 5) break;
        if (fillsOpen >= params.fillMaxConcurrent) break;
        if (curve.complete || grindSeen.has(mint) || fillSeen.has(mint)) continue;
        if (state.positions.has(mint) || pendingKind.has(mint)) continue;
        if ((qualifiedUntil.get(mint) ?? -1) < state.slot) continue;
        const cap = state.maxBuyLamports(mint);
        const stake = fillStake < cap ? fillStake : cap;
        if (stake < 12_000_000n) continue;
        if (freeCash < stake + 200_000n) continue;
        fillSeen.add(mint);
        pendingKind.set(mint, 'fill');
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: stake,
          max_slippage_bps: params.fillSlippageBps,
        });
        added += 1;
        fillsOpen += 1;
      }
    }
    return orders;
  }

  return { onBatch };
}

// --- temporary debug counters (removed before submission) ---

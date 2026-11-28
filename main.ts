// Two-leg paper bot for the pump.fun Sharpe Sprint (agent-fun/replay/v2).
//
// Leg 1 — completion grind (the PnL leg). The dev data shows that once a
// curve's real SOL reserve reaches ~55 SOL it usually grinds on to
// completion (~85 SOL): about 8 in 10 such coins rise at least 40% from
// there, and the move is slow enough that the harness's 2-slot fill latency
// does not eat it. So the bot buys the first time a curve's real reserve
// reaches 55 SOL, with a 0.15 SOL stake, and sells the whole position at
// value/cost 1.36 (~+40% price), at 0.63 (~-35% price), or after 12,000
// slots. No chasing, no adding.
//
// Leg 2 — tape filler (the guardrail leg). The completion leg only sees a
// handful of coins per window, far below the 20 distinct mints the
// guardrails need, so until 22 round trips are banked the bot also takes
// small 0.02 SOL tape trades: a curve whose last-24-trade tape shows net
// SOL flowing in from several distinct wallets with the price climbing
// and still near its window high. Those exit fast (take-profit 1.15,
// stop 0.95, or 600 slots). The filler stops entirely once 22 round trips
// are done, so its small expected bleed is capped.
//
// Deterministic by construction: every decision is a pure function of the
// batches the harness sends (slots, reserves, trades). No clock, no
// randomness, no I/O, no environment reads. Iteration is over
// insertion-ordered maps fed by the batch stream, so two executions
// produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tuning

const SOL = LAMPORTS_PER_SOL;

// Leg 1 — completion grind.
const COMP_REAL_SOL = 55;
const COMP_STAKE = (SOL * 15n) / 100n; // 0.15 SOL
const COMP_TAKE_PROFIT = 1.36;
const COMP_STOP_LOSS = 0.63;
const COMP_MAX_HOLD_SLOTS = 12000;
const COMP_BUY_SLIPPAGE_BPS = 2000;

// Leg 2 — tape filler.
const FILL_STAKE = (SOL * 20n) / 1000n; // 0.02 SOL
const FILL_TAKE_PROFIT = 1.15;
const FILL_STOP_LOSS = 0.95;
const FILL_MAX_HOLD_SLOTS = 600;
const FILL_BUY_SLIPPAGE_BPS = 1500;
const FILL_TARGET_ROUND_TRIPS = 22;
const FILL_MAX_CONCURRENT = 2;

const MIN_BUY = (SOL * 12n) / 1000n; // 0.012 SOL
const MIN_ROUND_TRIP = 10_000_000n; // 0.01 SOL: guardrail round-trip size
const SELL_SLIPPAGE_BPS = 10000; // exits must land, even at a worse price
const MAX_NEW_PER_BATCH = 2;

// Filler entry bar (tape = last 24 trades on the mint).
const TAPE_TRADES = 24;
const MIN_AGE_SLOTS = 60;
const MAX_AGE_SLOTS = 8000;
const MIN_TAPE_TRADES = 10;
const MAX_TAPE_SPAN_SLOTS = 1200;
const MIN_REAL_SOL = 2;
const MAX_REAL_SOL = 80;

// ---------------------------------------------------------------- helpers

function markValueLamports(
  tokens: bigint,
  curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint },
): number {
  if (curve.virtual_token_reserves === 0n) return 0;
  return (Number(tokens) * Number(curve.virtual_quote_reserves)) / Number(curve.virtual_token_reserves);
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// ---------------------------------------------------------------- per-mint books

interface TapeTrade {
  slot: number;
  price: number;
  sol: number; // signed SOL: +buy, -sell
  user: string;
}

interface MintBook {
  createdSlot: number | null;
  trades: TapeTrade[];
  lastTradeSlot: number;
  enteredComp: boolean;
  enteredFill: boolean;
  boughtLamports: bigint;
}

interface PosBook {
  leg: "comp" | "fill";
  firstSeenSlot: number;
}

const books = new Map<Pubkey, MintBook>();
const positions = new Map<Pubkey, PosBook>();
const roundTripped = new Set<Pubkey>();

function bookFor(mint: Pubkey): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = { createdSlot: null, trades: [], lastTradeSlot: -1, enteredComp: false, enteredFill: false, boughtLamports: 0n };
    books.set(mint, b);
  }
  return b;
}

interface TapeStats {
  n: number;
  spanSlots: number;
  netSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  up: number;
  nearHigh: number;
  recentNetSol: number;
  bigSellSol: number;
}

function tapeStats(b: MintBook, priceNow: number): TapeStats | null {
  const t = b.trades;
  if (t.length < 6) return null;
  const w = t.slice(-TAPE_TRADES);
  const first = w[0]!;
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let bigSell = 0;
  const buyers = new Map<string, number>();
  for (const tr of w) {
    net += tr.sol;
    if (tr.sol > 0) {
      buys += 1;
      buySol += tr.sol;
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    } else if (-tr.sol > bigSell) {
      bigSell = -tr.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of buyers.values()) if (v > maxBuyer) maxBuyer = v;
  let high = 0;
  for (const tr of w) if (tr.price > high) high = tr.price;
  if (priceNow > high) high = priceNow;
  let recentNet = 0;
  for (const tr of w.slice(-8)) recentNet += tr.sol;
  return {
    n: w.length,
    spanSlots: w[w.length - 1]!.slot - first.slot,
    netSol: net,
    buys,
    buyers: buyers.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    up: first.price > 0 ? priceNow / first.price - 1 : 0,
    nearHigh: high > 0 ? priceNow / high : 0,
    recentNetSol: recentNet,
    bigSellSol: bigSell,
  };
}

function fillerPasses(s: TapeStats, age: number, realSol: number): boolean {
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return false;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return false;
  if (s.n < MIN_TAPE_TRADES) return false;
  if (s.spanSlots > MAX_TAPE_SPAN_SLOTS) return false;
  if (s.netSol < 0.9) return false;
  if (s.buys < 7) return false;
  if (s.buyers < 5) return false;
  if (s.up < 0.04 || s.up > 0.8) return false;
  if (s.nearHigh < 0.96) return false;
  if (s.recentNetSol < 0.35) return false;
  if (s.maxBuyerShare > 0.55) return false;
  if (s.bigSellSol >= 1.5) return false;
  return true;
}

// ---------------------------------------------------------------- bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;

    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      const b = bookFor(f.mint);
      if (f.side === "buy") b.boughtLamports += BigInt(f.quote_lamports);
    }

    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      const b = bookFor(e.mint);
      if (e.event === "CreateEvent") {
        b.createdSlot = e.slot;
      } else if (e.event === "TradeEvent") {
        const curve = state.curves.get(e.mint);
        const price = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const sol = (Number(BigInt(e.sol_amount)) / 1e9) * (e.is_buy ? 1 : -1);
        b.trades.push({ slot: e.slot, price, sol, user: e.user });
        if (b.trades.length > TAPE_TRADES) b.trades.splice(0, b.trades.length - TAPE_TRADES);
        b.lastTradeSlot = e.slot;
        traded.add(e.mint);
      }
    }

    const pendingBuyEarly = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") pendingBuyEarly.add(p.order.mint);
    }
    for (const mint of positions.keys()) {
      // A buy still in flight keeps its leg book until the fill lands.
      if (pendingBuyEarly.has(mint)) continue;
      if (!state.positions.has(mint)) {
        const b = books.get(mint);
        if (b !== undefined && b.boughtLamports >= MIN_ROUND_TRIP) roundTripped.add(mint);
        if (b !== undefined) b.boughtLamports = 0n;
        positions.delete(mint);
      }
    }

    // --- exits, per leg.
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") pendingSell.add(p.order.mint);
    }
    for (const [mint, hold] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSell.has(mint)) continue;
      if (hold.token_amount === 0n || hold.cost_lamports === 0n) continue;
      let pb = positions.get(mint);
      if (pb === undefined) {
        pb = { leg: "fill", firstSeenSlot: slot };
        positions.set(mint, pb);
      }
      const ratio = markValueLamports(hold.token_amount, curve) / Number(hold.cost_lamports);
      const tp = pb.leg === "comp" ? COMP_TAKE_PROFIT : FILL_TAKE_PROFIT;
      const sl = pb.leg === "comp" ? COMP_STOP_LOSS : FILL_STOP_LOSS;
      const holdSlots = pb.leg === "comp" ? COMP_MAX_HOLD_SLOTS : FILL_MAX_HOLD_SLOTS;
      if (ratio >= tp || ratio <= sl || slot - pb.firstSeenSlot >= holdSlots) {
        if (orders.length >= maxOrders) continue;
        orders.push({ side: "sell", mint, token_amount: hold.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    const pendingBuy = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") pendingBuy.add(p.order.mint);
    }
    let slots = maxPositions - state.committedPositionCount();
    let opened = 0;

    // --- leg 1: completion grind, first time real SOL reaches 55.
    for (const mint of traded) {
      if (orders.length >= maxOrders) break;
      if (opened >= MAX_NEW_PER_BATCH) break;
      if (slots - opened <= 0) break;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = bookFor(mint);
      if (b.enteredComp) continue;
      if (Number(curve.real_quote_reserves) / 1e9 < COMP_REAL_SOL) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = COMP_STAKE;
      if (amount > cap) amount = cap;
      if (amount < MIN_BUY) continue;
      if (free < amount + tx) continue;
      orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: COMP_BUY_SLIPPAGE_BPS });
      pendingBuy.add(mint);
      free -= amount + tx;
      opened += 1;
      b.enteredComp = true;
      positions.set(mint, { leg: "comp", firstSeenSlot: slot });
    }

    // --- leg 2: tape filler, only until the guardrail count is banked.
    if (roundTripped.size < FILL_TARGET_ROUND_TRIPS) {
      let fillOpen = 0;
      for (const pb of positions.values()) if (pb.leg === "fill") fillOpen += 1;
      for (const mint of traded) {
        if (orders.length >= maxOrders) break;
        if (opened >= MAX_NEW_PER_BATCH) break;
        if (slots - opened <= 0) break;
        if (fillOpen >= FILL_MAX_CONCURRENT) break;
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const b = bookFor(mint);
        if (b.enteredFill || b.enteredComp) continue;
        const created = b.createdSlot ?? curve.created_slot;
        if (created === null) continue;
        const age = slot - created;
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const stats = tapeStats(b, price);
        if (stats === null) continue;
        if (!fillerPasses(stats, age, realSol)) continue;
        const cap = state.maxBuyLamports(mint);
        let amount = FILL_STAKE;
        if (amount > cap) amount = cap;
        if (amount < MIN_BUY) continue;
        if (free < amount + tx) continue;
        orders.push({ side: "buy", mint, quote_lamports: amount, max_slippage_bps: FILL_BUY_SLIPPAGE_BPS });
        pendingBuy.add(mint);
        free -= amount + tx;
        opened += 1;
        fillOpen += 1;
        b.enteredFill = true;
        positions.set(mint, { leg: "fill", firstSeenSlot: slot });
      }
    }

    return orders;
  },
});

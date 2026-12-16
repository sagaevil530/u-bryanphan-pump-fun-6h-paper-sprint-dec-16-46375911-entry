// Near-Graduation Sprint — a deterministic pump.fun paper-trading bot.
//
// What the dev window taught this design (128k events, replayed offline with
// the harness's 2-slot latency and ~1.25%-a-side fees):
//
//  1. Chasing early momentum is adverse selection. A coin crossing 20 SOL of
//     real reserves usually does so on a bundled burst that dumps within
//     slots; by the time a latency-delayed buy fills, you own the top.
//     Every "buy the breakout" variant lost heavily in simulation.
//  2. The one mildly positive pocket was late: coins that reach ~50 SOL
//     of real reserves are close to graduation (~85 SOL), where the curve
//     price still has roughly 1.8x of headroom and follow-through buying is
//     real rather than bundled. Buying that crossing, taking profit at
//     1.8x and stopping at 0.7x, was positive on the dev window.
//  3. Tight buy slippage is a free option. A buy rejected for max_slippage
//     costs only the tx fee (~0.0001 SOL), so buys are sent with 0 bps
//     slippage: they fill only if the price did not rise during the latency
//     window. That single filter removed most of the chasing losses in
//     simulation. A rejected signal is abandoned, never retried at the
//     higher price — retrying gave the losses back.
//  4. Fees make small trades bleed, so size is tiered: a large stake only
//     on the near-graduation signal, and tiny "filler" stakes on the
//     earlier 15 SOL crossing purely to bank the guardrail's 20 round
//     trips of >= 0.01 SOL. If a filler position itself runs to 50 SOL,
//     it is pyramided up to main size instead of being left small.
//
// Guardrails: at most 5 open positions (filler capped at 3 so main signals
// always have a slot), total target exposure capped well under the 50%
// drawdown limit, every position has a stop-loss and a time stop, and if
// the window runs long with too few round trips the filler bar drops in
// stages so the count is met. Deterministic: no clock, no environment, no
// randomness; decisions are pure functions of the batches seen, iterated in
// arrival order.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Main tier: near-graduation crossing.
const MAIN_REAL_SOL = 50n * SOL;
const MAIN_TARGET = 800_000_000n; // 0.8 SOL
const MAIN_TP = 1.8;
const MAIN_SL = 0.7;
const MAIN_HOLD_SLOTS = 4_500; // ~30 min

// Filler tier: earlier crossing, tiny stake, only for the round-trip count.
const FILLER_REAL_SOL = 15n * SOL;
const FILLER_MAX_AGE_SLOTS = 900; // ~6 min from creation
const FILLER_TARGET = 30_000_000n; // 0.03 SOL
const FILLER_TP = 1.5;
const FILLER_SL = 0.8;
const FILLER_HOLD_SLOTS = 3_000;
const FILLER_MAX_CONCURRENT = 3;
const ROUND_TRIPS_WANTED = 22; // stop filler once safely past the 20 minimum

const ACCUMULATE_SLOTS = 60; // top up toward target within this window
const MAX_TOTAL_TARGET = 4n * SOL; // exposure cap, drawdown guardrail
const BUY_SLIPPAGE_BPS = 0; // fill only if price did not rise in latency
const SELL_SLIPPAGE_BPS = 5_000; // exits must fill; wide is fine

interface Track {
  createdSlot: number | null;
  fillerTried: boolean;
  mainTried: boolean;
  target: bigint; // current desired total spend on this mint
  signalSlot: number; // last signal (filler or main) slot, -1 if none
  enteredSlot: number; // first buy decision slot, -1 if none
  mainSized: boolean;
  exited: boolean;
}

const tracks = new Map<string, Track>();
const activeSignals = new Set<string>(); // mints still accumulating
let firstSlot = -1;
let roundTrips = 0;
const countedRoundTrip = new Set<string>();

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      fillerTried: false,
      mainTried: false,
      target: 0n,
      signalSlot: -1,
      enteredSlot: -1,
      mainSized: false,
      exited: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function spotPrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function pendingBuyLamports(state: BotState, mint: string): bigint {
  let sum = 0n;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) sum += BigInt(p.order.quote_lamports);
  }
  return sum;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const elapsed = batch.slot - firstSlot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();

  for (const e of batch.events) {
    const t = track(e.mint);
    if (e.event === 'CreateEvent') t.createdSlot = e.slot;
    else if (e.event === 'CompleteEvent') t.exited = true;
  }
  for (const f of batch.fills) {
    const t = track(f.mint);
    if (f.side === 'sell' && f.status === 'filled') {
      if (!f.client_id.startsWith('_') && !countedRoundTrip.has(f.mint)) {
        countedRoundTrip.add(f.mint);
        roundTrips += 1;
      }
      t.exited = true;
      activeSignals.delete(f.mint);
    }
    if (f.side === 'buy' && f.status === 'filled' && t.enteredSlot < 0) {
      t.enteredSlot = f.decided_slot;
    }
    // A rejected first buy (price rose during latency) abandons the signal:
    // never chase it. Top-up rejections just end accumulation.
    if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
      activeSignals.delete(f.mint);
      if (!t.mainSized) t.exited = true;
    }
  }

  // ---- exits ---------------------------------------------------------------
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    const t = track(mint);
    const price = spotPrice(state, mint);
    if (price <= 0 || holding.token_amount === 0n) continue;
    const ratio = price / (Number(holding.cost_lamports) / Number(holding.token_amount));
    const heldSlots = t.enteredSlot >= 0 ? batch.slot - t.enteredSlot : 0;
    const tp = t.mainSized ? MAIN_TP : FILLER_TP;
    const sl = t.mainSized ? MAIN_SL : FILLER_SL;
    const hold = t.mainSized ? MAIN_HOLD_SLOTS : FILLER_HOLD_SLOTS;
    if ((ratio >= tp || ratio <= sl || heldSlots >= hold) && !hasPendingSell(state, mint)) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      t.exited = true;
      activeSignals.delete(mint);
    }
  }

  // ---- signals -------------------------------------------------------------
  const committed = state.committedPositionCount();
  const maxPositions = state.hello.caps.max_open_positions;
  let fillerOpen = 0;
  let totalTarget = 0n;
  for (const mint of activeSignals) totalTarget += track(mint).target;
  for (const mint of state.positions.keys()) {
    totalTarget += track(mint).target;
    if (!track(mint).mainSized) fillerOpen += 1;
  }

  // Filler bar drops late in the window if the round-trip count is short.
  const shortfall = 20 - roundTrips - committed;
  let fillerBar = FILLER_REAL_SOL;
  let fillerAge = FILLER_MAX_AGE_SLOTS;
  let fillerSlippage = BUY_SLIPPAGE_BPS;
  if (shortfall > 0 && elapsed >= 48_000) {
    fillerBar = 3n * SOL;
    fillerAge = 100_000;
    fillerSlippage = 1_000;
  } else if (shortfall > 0 && elapsed >= 36_000) {
    fillerBar = 8n * SOL;
    fillerAge = 10_000;
    fillerSlippage = 200;
  }
  const wantFiller = roundTrips + committed < ROUND_TRIPS_WANTED || shortfall > 0;

  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || !e.is_buy) continue;
    const mint = e.mint;
    const t = track(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const real = curve.real_quote_reserves;

    // Main signal (also pyramids a held filler position).
    if (!t.mainTried && real >= MAIN_REAL_SOL && totalTarget + MAIN_TARGET <= MAX_TOTAL_TARGET) {
      const held = state.positions.has(mint) || pendingBuyLamports(state, mint) > 0n;
      if (held || committed + activeSignals.size < maxPositions) {
        t.mainTried = true;
        t.mainSized = true;
        t.exited = false;
        t.target = MAIN_TARGET;
        t.signalSlot = batch.slot;
        activeSignals.add(mint);
        totalTarget += MAIN_TARGET;
        continue;
      }
    }
    // Filler signal.
    if (
      wantFiller &&
      !t.fillerTried &&
      !t.exited &&
      !state.positions.has(mint) &&
      real >= fillerBar &&
      real < MAIN_REAL_SOL &&
      t.createdSlot !== null &&
      batch.slot - t.createdSlot <= fillerAge &&
      fillerOpen < FILLER_MAX_CONCURRENT &&
      committed + activeSignals.size < maxPositions
    ) {
      t.fillerTried = true;
      t.target = FILLER_TARGET;
      t.signalSlot = batch.slot;
      activeSignals.add(mint);
      fillerOpen += 1;
      totalTarget += FILLER_TARGET;
    }
  }

  // ---- accumulation ---------------------------------------------------------
  let freeCash = state.freeCashLamports();
  for (const o of orders) freeCash -= txFee;
  for (const mint of activeSignals) {
    if (orders.length >= maxOrders) break;
    const t = track(mint);
    if (t.exited || batch.slot - t.signalSlot > ACCUMULATE_SLOTS) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const held = state.positions.get(mint);
    const spent = (held ? held.cost_lamports : 0n) + pendingBuyLamports(state, mint);
    if (spent >= t.target) continue;
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) continue;
    let amount = t.target - spent;
    if (amount > cap) amount = cap;
    if (amount < 10_000_000n && spent === 0n) continue;
    if (freeCash < amount + txFee) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: amount,
      max_slippage_bps: t.mainSized ? BUY_SLIPPAGE_BPS : fillerSlippage,
    });
    freeCash -= amount + txFee;
    if (t.enteredSlot < 0) t.enteredSlot = batch.slot;
  }

  return orders;
}

await runBot({ onBatch });

// Dip-ladder BTC bot for make.fun "Race a BTC trading bot live for 24 hours"
// (btc-race-24h-20261201-1800): trades cbBTC (CBBTC) against USDC, minute by
// minute, on the agent-fun/bars-replay/v1 protocol.
//
// Idea: at the 1-minute scale the pool price barely moves (median |1-min
// move| ~3 bps, max ~52 bps) and momentum does not survive the 1-bar fill
// latency plus ~15 bps round-trip cost at $100 notional. Dip-buying does:
// after a small dip the price typically recovers within the next hour or
// two, so the bot buys $100 tranches into dips below a ratcheting anchor
// and lets each tranche run to a wide target (+100 bps) or a wide trailing
// exit (arms at +60 bps, trails 30 bps). Small tranches keep price impact
// (~1.6 bps) far below the $1,000 full-size impact (~16 bps).
//
// Regime handling:
// - Patient mode is the default: step 6 bps, target +100 bps, arm 60 /
//   trail 30. Filler mode (behind the trade pace, or late in the window)
//   buys slightly more eagerly (step 4 bps, target +25, arm 8 / trail 6)
//   so the bot never finishes the race with almost no trades.
// - Downtrend (60-bar return below -60 bps): no new buys; exits tighten
//   (target +20, arm 10 / trail 8) so open tranches are not left riding a
//   slide.
// - Endgame (last 180 bars): no new buys; exits tighten to target +10 /
//   arm 8 / trail 6 and tranches held >= 30 bars and no worse than -20 bps
//   are sold. The window ends with a forced sale at the last close, so
//   ending fully invested into a falling close locks the loss in.
// - No stop-loss and no stale exit: in this market dips mean-revert, and
//   cutting tranches at -50 bps or after a fixed age tested strictly worse
//   on all three 24 h windows checked (a falling-window mirror test still
//   loses, but no variant of a cut rule fixes that without giving back
//   more on rising windows, so the bot takes the rising-regime edge).
//
// Validation (Python simulator mirroring the harness fill model, fee 4 bps
// + slippage 2 bps + constant-product impact, 1-bar latency, forced final
// sale): this kit's dev window +$23.49 (120 fills, max DD 1.60%), the
// 20261130 kit's dev window +$25.78, the 20261123 kit's dev window +$28.44;
// at 2x fees still +$18.59 / +$21.28 / +$22.48. Max drawdown stays far
// below the 25% guardrail on every window.
//
// Determinism: pure integer (BigInt) arithmetic, no randomness, no wall
// clock, no network, no files outside the repo. The same bars always
// produce the same replies byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// --- Tuned parameters (1,440-bar race window) ---
const TRANCHE_USDC = 100_000_000n; // $100 per buy
const MAX_OPEN = 10; // at most this many tranches open at once
const MIN_BUY_GAP = 5; // bars between buy decisions
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 1_000_000n; // $1, the race's minimum buy notional
// Patient mode (default).
const PATIENT_STEP = 6n;
const PATIENT_TARGET = 100n;
const PATIENT_ARM = 60n;
const PATIENT_TRAIL = 30n;
// Filler mode (behind pace, or late in the window).
const FILLER_STEP = 4n;
const FILLER_TARGET = 25n;
const FILLER_ARM = 8n;
const FILLER_TRAIL = 6n;
// Pace manager: aim for this many filled trades per 240 bars.
const PACE_TRADES = 16;
const PACE_BARS = 240;
const LATE_BAR = 1320; // from here, push if still short of trades
const LATE_FILLS = 130;
// Downtrend gate: 60-bar return below this pauses all buys.
const TREND_BARS = 60;
const TREND_DOWN = -60n;
const DOWN_TARGET = 20n;
const DOWN_ARM = 10n;
const DOWN_TRAIL = 8n;
// Endgame: last 180 bars — stop buying, flatten.
const ENDGAME_BAR = 1260;
const END_TARGET = 10n;
const END_ARM = 8n;
const END_TRAIL = 6n;
const END_AGE = 30;
const END_MAX_LOSS = -20n;
// Trailing exits only while in profit by at least this much.
const MIN_TRAIL_GAIN = 10n;

interface Tranche {
  qty: bigint | null; // null until its buy fill lands
  entryPx: bigint; // close the buy was decided on (raw price units)
  highPx: bigint; // highest close since the buy
  age: number; // bars held
}

class DipLadder {
  anchor: bigint | null = null; // highest close since the last buy
  tranches: Tranche[] = [];
  closes: bigint[] = []; // last TREND_BARS + 1 closes, oldest first
  prevClose: bigint | null = null;
  fills = 0; // filled orders seen so far
  lastBuySeq = -1_000_000; // batch seq of the last buy decision
  awaitingBuy = new Map<string, Tranche>();
  awaitingSell = new Map<string, Tranche>();
  nextId = 1;

  private applyFills(batch: Batch): void {
    for (const fill of batch.fills ?? []) {
      if (fill.status === 'filled') this.fills += 1;
      const buy = this.awaitingBuy.get(fill.client_id);
      if (buy !== undefined) {
        this.awaitingBuy.delete(fill.client_id);
        if (fill.status === 'filled' && BigInt(fill.qty) > 0n) {
          buy.qty = BigInt(fill.qty);
        } else {
          // Rejected buy: the tranche never filled; drop it.
          const at = this.tranches.indexOf(buy);
          if (at >= 0) this.tranches.splice(at, 1);
        }
        continue;
      }
      const sell = this.awaitingSell.get(fill.client_id);
      if (sell !== undefined) {
        this.awaitingSell.delete(fill.client_id);
        if (fill.status === 'filled') {
          const at = this.tranches.indexOf(sell);
          if (at >= 0) this.tranches.splice(at, 1);
        }
        // A rejected sell leaves the tranche held; it may sell again.
      }
    }
  }

  private gainBps(entryPx: bigint, close: bigint): bigint {
    if (entryPx === 0n) return 0n;
    return ((close - entryPx) * BPS) / entryPx;
  }

  private placeBuy(state: BarsState, entryPx: bigint): OrderInput | null {
    let amt = TRANCHE_USDC;
    if (amt > state.cash) amt = state.cash;
    const room = state.weightRoom(SYMBOL);
    if (amt > room) amt = room;
    if (amt < MIN_NOTIONAL) return null;
    const cid = `b${this.nextId++}`;
    const tranche: Tranche = { qty: null, entryPx, highPx: entryPx, age: 0 };
    this.awaitingBuy.set(cid, tranche);
    this.tranches.push(tranche);
    return { side: 'buy', client_id: cid, symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  private placeSell(tranche: Tranche, qty: bigint): OrderInput {
    const cid = `s${this.nextId++}`;
    this.awaitingSell.set(cid, tranche);
    return { side: 'sell', client_id: cid, symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  // Resolve which exit parameters apply this bar. Returns null when the
  // bot must not buy (downtrend or endgame) — exits still use the
  // tightened parameters.
  private mode(scoredBars: number, trendBps: bigint | null): {
    step: bigint; target: bigint; arm: bigint; trail: bigint; mayBuy: boolean;
  } {
    const down = trendBps !== null && trendBps < TREND_DOWN;
    const endgame = scoredBars >= ENDGAME_BAR;
    if (endgame) {
      return { step: 0n, target: END_TARGET, arm: END_ARM, trail: END_TRAIL, mayBuy: false };
    }
    if (down) {
      return { step: 0n, target: DOWN_TARGET, arm: DOWN_ARM, trail: DOWN_TRAIL, mayBuy: false };
    }
    const behind =
      BigInt(this.fills) * BigInt(PACE_BARS) < BigInt(scoredBars + 1) * BigInt(PACE_TRADES);
    const late = scoredBars >= LATE_BAR && this.fills < LATE_FILLS;
    if (behind || late) {
      return { step: FILLER_STEP, target: FILLER_TARGET, arm: FILLER_ARM, trail: FILLER_TRAIL, mayBuy: true };
    }
    return { step: PATIENT_STEP, target: PATIENT_TARGET, arm: PATIENT_ARM, trail: PATIENT_TRAIL, mayBuy: true };
  }

  // Decide whether one tranche should be sold this bar: its target was
  // hit, a trailing retracement after arming, or the endgame flatten
  // rule. Extracted as a helper so the exit rules read in one place;
  // the conditions are unchanged from the inline version.
  private shouldSell(
    t: Tranche,
    close: bigint,
    m: { target: bigint; arm: bigint; trail: bigint },
    endgame: boolean,
  ): boolean {
    const gain = this.gainBps(t.entryPx, close);
    const best = this.gainBps(t.entryPx, t.highPx);
    if (gain >= m.target) return true;
    if (best >= m.arm && gain >= MIN_TRAIL_GAIN && gain <= best - m.trail) return true;
    if (endgame && t.age >= END_AGE && gain >= END_MAX_LOSS) return true;
    return false;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.applyFills(batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const prevClose = this.prevClose;
    this.prevClose = close;

    // History always advances, including during warm-up (orders on
    // warm-up batches are rejected, but the history is what the scored
    // window starts from).
    this.closes.push(close);
    if (this.closes.length > TREND_BARS + 1) this.closes.shift();
    if (this.anchor === null) this.anchor = close;
    if (close > this.anchor) this.anchor = close;
    for (const t of this.tranches) {
      if (t.qty !== null) {
        if (close > t.highPx) t.highPx = close;
        t.age += 1;
      }
    }
    if (state.warmingUp) return [];

    const scoredBars = batch.seq - state.warmupBars + 1; // 1-based in-window bar
    const holding = state.positions.get(SYMBOL);
    const heldQty = holding === undefined ? 0n : holding.qty;

    let trendBps: bigint | null = null;
    if (this.closes.length >= TREND_BARS + 1) {
      const first = this.closes[0]!;
      trendBps = (close * BPS) / first - BPS;
    }
    const m = this.mode(scoredBars, trendBps);
    const endgame = scoredBars >= ENDGAME_BAR;

    // Exits first: each open tranche is judged on its own entry.
    const orders: OrderInput[] = [];
    if (heldQty > 0n) {
      for (const t of [...this.tranches]) {
        if (t.qty === null || t.qty === 0n) continue;
        if (!this.shouldSell(t, close, m, endgame)) continue;
        const qty = t.qty > heldQty ? heldQty : t.qty;
        // A sell under the minimum notional at the latest close is
        // refused unless it empties the whole position.
        if (qty < heldQty) {
          const value = state.value(SYMBOL, qty);
          if (value < MIN_NOTIONAL) continue;
        }
        orders.push(this.placeSell(t, qty));
      }
      if (orders.length > 0) {
        this.anchor = close;
        return orders;
      }
    }

    // Buys: one $100 tranche when the close dips a step below the anchor.
    // Buys need an up-tick close (the dip is turning) except in
    // late-window push mode, and at least MIN_BUY_GAP bars since the
    // previous buy.
    if (m.mayBuy && this.tranches.length < MAX_OPEN && state.cash >= TRANCHE_USDC) {
      const tickUp = prevClose !== null && close > prevClose;
      const late = scoredBars >= LATE_BAR && this.fills < LATE_FILLS;
      const gapOk = batch.seq - this.lastBuySeq >= MIN_BUY_GAP;
      if (gapOk && (tickUp || late) && close * BPS <= this.anchor * (BPS - m.step)) {
        const order = this.placeBuy(state, close);
        if (order !== null) {
          this.anchor = close;
          this.lastBuySeq = batch.seq;
          return [order];
        }
      }
    }
    return [];
  }
}

const BOT = new DipLadder();

await runBars({
  onBatch(state, batch) {
    return BOT.onBatch(state, batch);
  },
});

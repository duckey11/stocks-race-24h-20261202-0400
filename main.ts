// stocks-race-24h-20261202-0400: a momentum breakout bot for tokenized stocks.
//
// Idea: the four xStocks move in slow multi-hour trends punctuated by flat,
// noisy minutes. A 1-minute trade costs ~36 bps round trip (10 fee + 5
// modelled slippage + CPMM impact each way), so the bot only trades when a
// move is already under way and large enough to pay for itself:
//   * entry: the close prints at/near its 15-bar high AND the 60-minute
//     return clears a per-asset momentum threshold (NVDAX/TSLAX move roughly
//     4x as much per minute as SPYX, so thresholds are set per asset);
//   * scale-in: once per position, when the 60-minute return doubles the
//     entry threshold, add half a position (winners get bigger, losers do not);
//   * exit: the 60-minute return reverses past the mirror threshold, or a
//     1.2% stop-loss from average cost, or a 2% trailing stop from the peak
//     high since entry, or a 480-bar maximum hold;
//   * risk: no new risk once equity is 8% off its peak; flatten everything
//     at 12% off peak. Positions are 25% of equity (cap 50%), at most one
//     per asset, so at most 100% invested and drawdowns stay small.
//
// Everything is deterministic: fixed symbol order, no clock, no randomness,
// decisions only from bar closes/highs and the account the harness sends.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Fixed universe order: every decision loop walks this array, never a Map.
const SYMBOLS: readonly string[] = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

// Per-asset momentum thresholds, as fractions of price (60-minute return).
// Calibrated from the dev window's per-minute volatility: NVDAX ~9.4 bps and
// TSLAX ~5.0 bps per minute, QQQX ~2.1 bps, SPYX ~1.4 bps. The entry bar is
// 1.1x the base grid (40/40/20/15 bps); the exit mirror is the same size.
const MOM: Record<string, number> = { NVDAX: 0.0042, QQQX: 0.0021, SPYX: 0.001575, TSLAX: 0.0042 };
const REV: Record<string, number> = { NVDAX: -0.0042, QQQX: -0.0021, SPYX: -0.001575, TSLAX: -0.0042 };

const DONCHIAN_BARS = 15; // entry needs the close at/near this window's high
const BREAKOUT_TOL = 0.9999; // close within 0.01% of the window high
const WARMUP_BARS = 120; // bars of history before the first entry
const COOLDOWN_BARS = 15; // bars to wait after an exit before re-entering
const ENTRY_WEIGHT = 2500; // 25% of equity per new position (bps)
const ADD_WEIGHT = 1250; // 12.5% of equity for the one scale-in (bps)
const MAX_POS_WEIGHT = 4000; // never let one position exceed 40% of equity (bps)
const ADD_MIN_BARS = 30; // bars into a position before a scale-in is allowed
const STOP_LOSS = -0.012; // -1.2% from average cost
const TRAIL_STOP = -0.02; // -2% from the peak high since entry
const MAX_HOLD_BARS = 480; // 8 hours, then the trade is closed
const MAX_SLIPPAGE_BPS = 200; // fills are ~18 bps off the close; 200 is slack
const ENTRY_TAIL_BARS = 20; // stop opening new trades this close to the end
const DD_HALT_BPS = 800; // 8% off peak equity: no new entries
const DD_FLATTEN_BPS = 1200; // 12% off peak equity: sell everything
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units
const WINDOW_BARS = 1440; // the scored window, per the rules

interface SymState {
  closes: number[]; // close prices as floats (ratios only; exactness unneeded)
  highs: number[]; // bar highs as floats
  barsSeen: number; // bars received for this symbol
  entrySeq: number; // seq of the batch that opened the current position, -1 if flat
  peakHigh: number; // highest high since entry
  added: boolean; // the one scale-in was already used
  lastExitSeq: number; // seq of the batch that closed the last position
}

function newSymState(): SymState {
  return { closes: [], highs: [], barsSeen: 0, entrySeq: -1, peakHigh: 0, added: false, lastExitSeq: -1000000 };
}

const sym: Record<string, SymState> = {};
for (const s of SYMBOLS) sym[s] = newSymState();

let peakEquity = 0n; // highest equity seen so far, in quote units
let lastSeq = -1; // seq of the final scored batch (warmup + 1440 - 1)

function ret60(st: SymState): number | null {
  if (st.closes.length < 61) return null;
  const c = st.closes[st.closes.length - 1];
  const p = st.closes[st.closes.length - 61];
  if (p === 0) return null;
  return c / p - 1;
}

function windowHigh(st: SymState, n: number): number {
  let hi = 0;
  const h = st.highs;
  const from = h.length > n ? h.length - n : 0;
  for (let i = from; i < h.length; i++) if (h[i]! > hi) hi = h[i]!;
  return hi;
}

await runBars({
  onHello(state: BarsState): void {
    peakEquity = BigInt(state.hello.capital.quote_units);
    const warm = state.warmupBars;
    lastSeq = warm + WINDOW_BARS - 1;
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record history first, warm-up batches included: they exist so the bot
    // can build its indicators before the scored window starts.
    for (const b of batch.bars) {
      const st = sym[b.symbol];
      if (st === undefined) continue;
      st.closes.push(Number(b.c));
      st.highs.push(Number(b.h));
      st.barsSeen++;
      if (st.closes.length > 300) {
        st.closes.shift();
        st.highs.shift();
      }
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashAvail = state.cash;

    // Track the equity peak for the drawdown guard (integer math only).
    if (state.equity > peakEquity) peakEquity = state.equity;
    const halted = state.equity * 10000n < peakEquity * BigInt(10000 - DD_HALT_BPS);
    const flattenAll = state.equity * 10000n < peakEquity * BigInt(10000 - DD_FLATTEN_BPS);
    const nearEnd = state.seq > lastSeq - ENTRY_TAIL_BARS;

    for (const symbol of SYMBOLS) {
      const st = sym[symbol]!;
      if (st.barsSeen < 2) continue;

      const pos = state.positions.get(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      const r60 = ret60(st);

      if (pos !== undefined) {
        // We hold this asset: maintain the trailing peak, then check exits.
        if (closeNum > st.peakHigh) st.peakHigh = closeNum;
        const qty = pos.qty;
        const value = state.value(symbol, qty);
        const cost = pos.cost;
        const ret = cost > 0n ? Number((value * 1000000n) / cost) / 1000000 - 1 : 0;
        const trail = st.peakHigh > 0 ? closeNum / st.peakHigh - 1 : 0;
        const held = state.seq - st.entrySeq;
        let exit = false;
        if (flattenAll) exit = true;
        else if (ret <= STOP_LOSS) exit = true;
        else if (trail <= TRAIL_STOP) exit = true;
        else if (r60 !== null && r60 <= REV[symbol]!) exit = true;
        else if (held >= MAX_HOLD_BARS) exit = true;
        if (exit) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.lastExitSeq = state.seq;
          st.entrySeq = -1;
          st.peakHigh = 0;
          st.added = false;
          continue;
        }
        // Scale-in: trend still accelerating, at least 30 bars in, once only.
        if (
          !halted && !nearEnd && !st.added && held >= ADD_MIN_BARS &&
          r60 !== null && r60 >= 2 * MOM[symbol]!
        ) {
          const room40 = (state.equity * BigInt(MAX_POS_WEIGHT)) / 10000n - value;
          let add = (state.equity * BigInt(ADD_WEIGHT)) / 10000n;
          if (add > room40) add = room40;
          if (add > cashAvail) add = cashAvail;
          const weightRoom = state.weightRoom(symbol);
          if (add > weightRoom) add = weightRoom;
          if (add >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol, notional_quote_units: add, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashAvail -= add;
            st.added = true;
          }
        }
        continue;
      }

      // Flat: reset per-position trackers, then consider an entry.
      st.entrySeq = -1;
      st.peakHigh = 0;
      st.added = false;
      if (halted || nearEnd) continue;
      if (st.barsSeen < WARMUP_BARS) continue;
      if (state.seq - st.lastExitSeq < COOLDOWN_BARS) continue;
      if (r60 === null || r60 < MOM[symbol]!) continue;
      if (closeNum < windowHigh(st, DONCHIAN_BARS) * BREAKOUT_TOL) continue;
      let notional = (state.equity * BigInt(ENTRY_WEIGHT)) / 10000n;
      if (notional > cashAvail) notional = cashAvail;
      const weightRoom = state.weightRoom(symbol);
      if (notional > weightRoom) notional = weightRoom;
      if (notional < MIN_NOTIONAL) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashAvail -= notional;
      st.entrySeq = state.seq;
      st.peakHigh = closeNum;
    }
    return orders;
  },
});

// Dual-clock washout seats with a late bull basket (Hourly SOL Dec 27).
//
// Strategy, in one paragraph: cash is the default position. A seat is bought
// only after a washout that has already turned up for one bar: either a deep
// 30h drop of at least 5%, or a fast 12h flush of at least 4% that is at
// least 1.2 volatility units deep, with RSI(14) at most 65 and breadth
// confirming (at least 6 of 7 names down over 30h, or the universe down 3%).
// Seats are 24.5% of equity, at most four, ranked by volatility-normalised
// 30h weakness. Exits are a 3.2% take-profit, a 0.8% trail once a seat has
// been up 2.5%, or a 32-bar time exit. A small pyramid add (10% of equity,
// at most three, at least four bars apart) tops a seat back toward the 25%
// weight cap after a 2.5% fall. The only trend sleeve is late and small: if
// the equal-weight universe is already up 3% since the window opened, up to
// two seats hold the strongest 12h names as a basket, and they are sold if
// the universe falls back below +2%. Everything is causal: decisions use
// only bars already delivered, fills happen at the next open, and there is
// no clock, randomness, or network access.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SEAT_BPS = 2450n; // 24.5% of equity per seat
const MIN_SEAT_BPS = 1200n; // never open a seat smaller than 12% of equity
const MAX_SEATS = 4;
const MAX_TREND_SEATS = 2;
const TAKE_PROFIT = 0.032;
const TRAIL_ARM = 0.025;
const TRAIL = 0.008;
const MAX_HOLD = 32;
const RSI_MAX = 65;
const DEEP_LOOK = 30;
const DEEP_DIP = -0.05;
const FAST_LOOK = 12;
const FAST_DIP = -0.04;
const FAST_Z = -1.2;
const BREADTH_MIN = 6;
const UNIVERSE_DIP = -0.03;
const BULL_INDEX = 0.03;
const BULL_EXIT_INDEX = 0.02;
const PYRAMID_BPS = 1000n; // 10% of equity per add
const PYRAMID_DROP = -0.025;
const PYRAMID_GAP = 4;
const WIDE_SLIPPAGE_BPS = 10000;

type Kind = 'wash' | 'trend';
interface SeatMeta {
  kind: Kind;
  entrySeq: number;
  peakPnl: number;
  adds: number;
  lastAddSeq: number;
}

const closes = new Map<string, number[]>();
const firstOpen = new Map<string, number>();
const seats = new Map<string, SeatMeta>();
const pendingKind = new Map<string, Kind>();

function history(symbol: string): number[] {
  return closes.get(symbol) ?? [];
}

/** Return over `look` bars; before that much history exists, return since the first open. */
function ret(symbol: string, look: number): number {
  const h = history(symbol);
  if (h.length === 0) return 0;
  const last = h[h.length - 1]!;
  if (h.length > look) return last / h[h.length - 1 - look]! - 1;
  const open = firstOpen.get(symbol);
  return open === undefined || h.length < 2 ? 0 : last / open - 1;
}

function rsi14(symbol: string): number {
  const h = history(symbol);
  const diffs: number[] = [];
  for (let j = Math.max(1, h.length - 14); j < h.length; j++) diffs.push(h[j]! - h[j - 1]!);
  if (diffs.length < 3) return 50;
  let gain = 0;
  let loss = 0;
  for (const d of diffs) {
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Population stdev of the last up-to-24 hourly returns. */
function hourlyVol(symbol: string): number {
  const h = history(symbol);
  const rs: number[] = [];
  for (let j = Math.max(1, h.length - 24); j < h.length; j++) rs.push(h[j]! / h[j - 1]! - 1);
  if (rs.length <= 3) return 0.008;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
}

function zScore(symbol: string, look: number): number {
  return ret(symbol, look) / (hourlyVol(symbol) * Math.sqrt(look) + 1e-9);
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      if (!firstOpen.has(bar.symbol)) firstOpen.set(bar.symbol, Number(BigInt(bar.o)));
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, h);
    }
    const seq = state.seq;
    const age = seq - state.warmupBars;
    const equity = state.equity;
    const orders: OrderInput[] = [];

    // Sync seat metadata with the account the harness reports.
    for (const symbol of [...seats.keys()]) {
      if (!state.positions.has(symbol)) seats.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      if (!seats.has(symbol)) {
        seats.set(symbol, {
          kind: pendingKind.get(symbol) ?? 'wash',
          entrySeq: seq,
          peakPnl: -9,
          adds: 0,
          lastAddSeq: seq,
        });
      }
    }

    const universeIndex =
      symbols.reduce((sum, s) => {
        const h = history(s);
        const open = firstOpen.get(s);
        return sum + (h.length && open ? h[h.length - 1]! / open : 1);
      }, 0) /
        symbols.length -
      1;
    const universeRet = (look: number) =>
      symbols.reduce((sum, s) => sum + ret(s, look), 0) / symbols.length;

    // ---- exits -------------------------------------------------------------
    const selling = new Set<string>();
    for (const [symbol, position] of state.positions) {
      const meta = seats.get(symbol)!;
      const value = state.value(symbol, position.qty);
      const pnl = position.cost > 0n ? Number(value) / Number(position.cost) - 1 : 0;
      meta.peakPnl = Math.max(meta.peakPnl, pnl);
      const hold = seq - meta.entrySeq;
      let sell = false;
      if (meta.kind === 'trend') {
        if (universeIndex < BULL_EXIT_INDEX) sell = true;
      } else {
        if (pnl >= TAKE_PROFIT) sell = true;
        else if (meta.peakPnl >= TRAIL_ARM && pnl <= meta.peakPnl - TRAIL) sell = true;
        else if (hold >= MAX_HOLD) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: WIDE_SLIPPAGE_BPS });
        selling.add(symbol);
      }
    }

    // ---- entries -----------------------------------------------------------
    let seatsFree = MAX_SEATS - [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    let cashAvail = state.cash;
    let trendSeats = [...seats.entries()].filter(
      ([s, m]) => m.kind === 'trend' && state.positions.has(s) && !selling.has(s),
    ).length;

    const bullGate =
      age >= 8 &&
      universeIndex >= BULL_INDEX &&
      universeRet(24) >= -0.005 &&
      symbols.filter((s) => ret(s, 12) > 0).length >= 4;

    const buyList: { symbol: string; kind: Kind }[] = [];
    if (bullGate) {
      const ranked = symbols
        .filter((s) => !state.positions.has(s) && ret(s, 12) > -0.01)
        .sort((a, b) => ret(b, 12) - ret(a, 12));
      for (const symbol of ranked) buyList.push({ symbol, kind: 'trend' });
    } else {
      const breadthDown = symbols.filter((s) => ret(s, DEEP_LOOK) < 0).length;
      if (breadthDown >= BREADTH_MIN || universeRet(DEEP_LOOK) <= UNIVERSE_DIP) {
        const candidates = symbols.filter((s) => {
          if (state.positions.has(s)) return false;
          const deep = ret(s, DEEP_LOOK) <= DEEP_DIP;
          const fast = ret(s, FAST_LOOK) <= FAST_DIP && zScore(s, FAST_LOOK) <= FAST_Z;
          if (!deep && !fast) return false;
          if (rsi14(s) > RSI_MAX) return false;
          if (ret(s, 1) < 0) return false; // reactive: the washout must have turned
          return true;
        });
        candidates.sort((a, b) => zScore(a, DEEP_LOOK) - zScore(b, DEEP_LOOK));
        for (const symbol of candidates) buyList.push({ symbol, kind: 'wash' });
      }
    }

    const seen = new Set<string>();
    for (const { symbol, kind } of buyList) {
      if (seatsFree <= 0 || seen.has(symbol)) continue;
      if (kind === 'trend' && trendSeats >= MAX_TREND_SEATS) continue;
      seen.add(symbol);
      const seatAmount = (equity * SEAT_BPS) / 10000n;
      const amount = seatAmount < cashAvail ? seatAmount : cashAvail;
      if (amount < (equity * MIN_SEAT_BPS) / 10000n) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: WIDE_SLIPPAGE_BPS,
      });
      pendingKind.set(symbol, kind);
      cashAvail -= amount;
      seatsFree -= 1;
      if (kind === 'trend') trendSeats += 1;
    }

    // ---- pyramid adds --------------------------------------------------------
    for (const [symbol, position] of state.positions) {
      if (selling.has(symbol)) continue;
      const meta = seats.get(symbol)!;
      if (seq - meta.lastAddSeq < PYRAMID_GAP || meta.adds >= 3) continue;
      const value = state.value(symbol, position.qty);
      const pnl = position.cost > 0n ? Number(value) / Number(position.cost) - 1 : 0;
      const room = (equity * 2450n) / 10000n - value;
      const minAdd = (equity * 400n) / 10000n;
      if (pnl > PYRAMID_DROP || room < minAdd || cashAvail < minAdd) continue;
      const cap = (equity * PYRAMID_BPS) / 10000n;
      let amount = room < cap ? room : cap;
      if (amount > cashAvail) amount = cashAvail;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: WIDE_SLIPPAGE_BPS,
      });
      cashAvail -= amount;
      meta.adds += 1;
      meta.lastAddSeq = seq;
    }

    return orders;
  },
});

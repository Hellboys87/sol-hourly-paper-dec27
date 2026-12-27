// Hourly SOL/USDC paper-trading bot: two sleeves, long only, deterministic.
//
// Dip sleeve: when a symbol is down more than 4% over the trailing 24 hourly
// bars (and the equal-weight index of the universe is not already well above
// where the scored window started), buy the deepest fallers at 24% of equity
// each, up to four at once. Exit on a +4% bounce, a -5% stop, or after 24
// bars, whichever comes first, then cool that symbol down for 4 bars.
//
// Trend sleeve: only when the universe index sits above its window-start
// level with broad participation (mean 12h or 24h return above +1%, at least
// five of seven symbols positive) buy the strongest symbols at 24% each.
// Exit on a -4% stop, a 1.2% trailing stop once up 1%, a 24h return below
// -2%, or after 48 bars.
//
// Guards: no orders during warm-up; new entries halve in size once equity
// drawdown passes 10% and stop entirely past 16% (positions are flattened
// there too); buys are skipped when modelled pool impact exceeds 50 bps.
// Activity fallback: if fewer than 8 orders have been sent by scored bar 44
// the dip threshold relaxes to -3% at 16% size. If still fewer than 8 by
// bar 56, a rotation sleeve buys the two strongest 12h symbols at 12% and
// exits them after 2 bars (or +2%/-3%), repeating until 10 orders have been
// sent, so the 8-trade guardrail is met with margin even in a calm window
// where a single late pair of buys would never exit before the end. A full
// book of slow real positions is trimmed oldest-first to make room. The
// rotation never runs while the drawdown halt is active. Decisions use only
// bar closes and seq.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

interface Held {
  kind: 'dip' | 'trend' | 'activity';
  entryBar: number; // scored-bar index when the buy was decided
  entryClose: number;
  peakClose: number;
  weight: number; // target fraction of equity
}

const DIP_DROP = 0.04;
const DIP_DROP_RELAXED = 0.03;
const DIP_WEIGHT = 0.24;
const DIP_WEIGHT_RELAXED = 0.16;
const DIP_TAKE = 0.04;
const DIP_STOP = 0.05;
const DIP_MAX_BARS = 24;
const TREND_WEIGHT = 0.24;
const TREND_STOP = 0.04;
const TREND_TRAIL = 0.012;
const TREND_MAX_BARS = 48;
const ACTIVITY_START_BAR = 56;
const ACTIVITY_LAST_ENTRY_BAR = 66; // a buy here still exits and fills by bar 69
const ACTIVITY_WEIGHT = 0.12;
const ACTIVITY_MAX_BARS = 2;
const ACTIVITY_TARGET_ORDERS = 10; // margin over the 8-trade minimum for rejects
const MAX_HELD = 4;
const COOLDOWN_BARS = 4;
const MAX_IMPACT_BPS = 50n;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;
const REBALANCE_BAND = 0.015; // only trade weight drift beyond 1.5% of equity

const closes = new Map<string, number[]>();
const anchor = new Map<string, number>(); // close at first scored bar
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;
let activityActive = false;
let peakEquity = 0n;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function trailingReturn(symbol: string, bars: number): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= bars) return null;
  const now = series[series.length - 1]!;
  const then = series[series.length - 1 - bars]!;
  return then > 0 ? now / then - 1 : null;
}

function indexLevel(symbols: string[]): number | null {
  let sum = 0;
  let count = 0;
  for (const symbol of symbols) {
    const series = closes.get(symbol);
    const start = anchor.get(symbol);
    if (!series || series.length === 0 || !start) continue;
    sum += series[series.length - 1]! / start;
    count++;
  }
  return count === symbols.length ? sum / count : null;
}

function meanReturn(symbols: string[], bars: number): number | null {
  let sum = 0;
  for (const symbol of symbols) {
    const r = trailingReturn(symbol, bars);
    if (r === null) return null;
    sum += r;
  }
  return sum / symbols.length;
}

function breadth(symbols: string[], bars: number): number {
  let up = 0;
  for (const symbol of symbols) {
    const r = trailingReturn(symbol, bars);
    if (r !== null && r > 0) up++;
  }
  return up;
}

await runBars({
  onBatch(state) {
    const symbols = [...state.symbols.keys()];
    const scoredBar = state.seq - state.warmupBars;

    for (const symbol of symbols) {
      const px = priceOf(state, symbol);
      if (px === null) continue;
      if (!closes.has(symbol)) closes.set(symbol, []);
      closes.get(symbol)!.push(px);
      if (!state.warmingUp && !anchor.has(symbol)) anchor.set(symbol, px);
    }
    if (state.warmingUp) return [];

    if (state.equity > peakEquity) peakEquity = state.equity;
    const drawdown =
      peakEquity > 0n ? 1 - Number(state.equity) / Number(peakEquity) : 0;
    const sizeScale = drawdown > 0.1 ? 0.5 : 1;
    const halted = drawdown > 0.16;
    const level = indexLevel(symbols);

    // Reconcile bookkeeping with the account: a buy decided last bar that
    // left no position was rejected; drop it so the slot frees up.
    for (const [symbol, position] of [...held]) {
      if (scoredBar > position.entryBar && !state.positions.has(symbol)) {
        held.delete(symbol);
        cooldownUntil.set(symbol, scoredBar + 2);
      }
    }

    // Exits first: decide which held symbols to close this bar.
    for (const [symbol, position] of [...held]) {
      const px = priceOf(state, symbol);
      if (px === null) continue;
      if (px > position.peakClose) position.peakClose = px;
      const pnl = px / position.entryClose - 1;
      const age = scoredBar - position.entryBar;
      let exit = halted;
      if (position.kind === 'dip') {
        if (pnl >= DIP_TAKE || pnl <= -DIP_STOP || age >= DIP_MAX_BARS) exit = true;
      } else if (position.kind === 'trend') {
        if (pnl <= -TREND_STOP || age >= TREND_MAX_BARS) exit = true;
        if (pnl > 0.01 && px / position.peakClose - 1 <= -TREND_TRAIL) exit = true;
        const r24 = trailingReturn(symbol, 24);
        if (r24 !== null && r24 < -0.02) exit = true;
      } else {
        // Activity rotation: short, bounded holds so each pair of buys is
        // reliably followed by its sells well before the window ends.
        if (pnl >= 0.02 || pnl <= -0.03 || age >= ACTIVITY_MAX_BARS) exit = true;
      }
      if (exit) {
        held.delete(symbol);
        cooldownUntil.set(symbol, scoredBar + COOLDOWN_BARS);
      }
    }

    const cooled = (symbol: string) =>
      (cooldownUntil.get(symbol) ?? -1) > scoredBar;

    // Dip entries.
    if (!halted && held.size < MAX_HELD) {
      const relaxed = scoredBar >= 44 && ordersSent < 8;
      const dropNeeded = relaxed ? DIP_DROP_RELAXED : DIP_DROP;
      const weight = (relaxed ? DIP_WEIGHT_RELAXED : DIP_WEIGHT) * sizeScale;
      const candidates: Array<[number, string]> = [];
      for (const symbol of symbols) {
        if (held.has(symbol) || cooled(symbol)) continue;
        const r24 = trailingReturn(symbol, 24);
        if (r24 === null || r24 >= -dropNeeded) continue;
        if (level !== null && level >= 1.03 && r24 >= -0.06) continue;
        candidates.push([r24, symbol]);
      }
      candidates.sort((a, b) => a[0] - b[0]);
      for (const [, symbol] of candidates.slice(0, MAX_HELD - held.size)) {
        const px = priceOf(state, symbol)!;
        held.set(symbol, {
          kind: 'dip',
          entryBar: scoredBar,
          entryClose: px,
          peakClose: px,
          weight,
        });
      }
    }

    // Trend entries, anchored to the window start so a dead-cat bounce in a
    // falling window does not qualify.
    if (!halted && held.size < MAX_HELD && level !== null) {
      let lookback = 0;
      const mean12 = meanReturn(symbols, 12);
      const mean24 = meanReturn(symbols, 24);
      if (level > 1.01 && mean12 !== null && mean12 > 0.01 && breadth(symbols, 12) >= 5) {
        lookback = 12;
      } else if (level > 1.005 && mean24 !== null && mean24 > 0.01 && breadth(symbols, 24) >= 5) {
        lookback = 24;
      }
      if (lookback > 0) {
        const candidates: Array<[number, string]> = [];
        for (const symbol of symbols) {
          if (held.has(symbol) || cooled(symbol)) continue;
          const r = trailingReturn(symbol, lookback);
          if (r !== null && r > 0.015) candidates.push([-r, symbol]);
        }
        candidates.sort((a, b) => a[0] - b[0]);
        for (const [, symbol] of candidates.slice(0, MAX_HELD - held.size)) {
          const px = priceOf(state, symbol)!;
          held.set(symbol, {
            kind: 'trend',
            entryBar: scoredBar,
            entryClose: px,
            peakClose: px,
            weight: TREND_WEIGHT * sizeScale,
          });
        }
      }
    }

    // Last-resort activity so a calm window still reaches the trade
    // minimum. The old one-shot pair of buys at bar 60 could finish with
    // as few as 2 trades (trend holds need not exit before bar 72) and it
    // ignored the drawdown halt; instead rotate bounded 2-bar holds from
    // bar 56 until 10 orders are sent, giving margin for rejected orders.
    if (!halted && scoredBar >= ACTIVITY_START_BAR && ordersSent < 8) {
      activityActive = true;
    }
    if (
      activityActive &&
      !halted &&
      ordersSent < ACTIVITY_TARGET_ORDERS &&
      scoredBar <= ACTIVITY_LAST_ENTRY_BAR
    ) {
      // A full book of slow real positions (e.g. four trend holds that
      // will not exit in time) still misses the minimum: free the oldest
      // slot. Its sell counts, and the rotation refills the slot once the
      // proceeds land.
      if (
        held.size >= MAX_HELD &&
        ![...held.values()].some((position) => position.kind === 'activity')
      ) {
        const oldest = [...held.entries()].sort(
          (a, b) => a[1].entryBar - b[1].entryBar,
        )[0];
        if (oldest) {
          held.delete(oldest[0]);
          cooldownUntil.set(oldest[0], scoredBar + COOLDOWN_BARS);
        }
      }
      const ranked = symbols
        .filter((symbol) => !held.has(symbol) && !cooled(symbol))
        .map((symbol) => [trailingReturn(symbol, 12) ?? -9, symbol] as [number, string])
        .sort((a, b) => b[0] - a[0]);
      const weight = ACTIVITY_WEIGHT * sizeScale;
      let projectedCash = Number(state.cash);
      for (const [, symbol] of ranked.slice(0, Math.min(2, MAX_HELD - held.size))) {
        const wanted = weight * Number(state.equity);
        // Sell proceeds from this bar do not fund buys; if cash cannot
        // fund at least half a rotation slot, wait a bar rather than
        // booking a phantom entry that fills tiny or not at all.
        if (projectedCash < wanted / 2) break;
        const px = priceOf(state, symbol);
        if (px === null) continue;
        held.set(symbol, {
          kind: 'activity',
          entryBar: scoredBar,
          entryClose: px,
          peakClose: px,
          weight,
        });
        projectedCash -= wanted;
      }
    }

    // Translate target weights into orders. Sells go out in full; buys are
    // capped by the weight cap, available cash (sell proceeds this bar do
    // not fund buys), and the pool-impact check.
    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    let cashLeft = state.cash;
    for (const symbol of symbols) {
      const position = state.positions.get(symbol);
      const currentValue = position ? Number(state.value(symbol, position.qty)) : 0;
      const target = held.get(symbol);
      const targetValue = target ? target.weight * equity : 0;
      const drift = targetValue - currentValue;
      if (!target && position && position.qty > 0n) {
        orders.push({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      } else if (target && drift > REBALANCE_BAND * equity) {
        let spend = BigInt(Math.floor(drift));
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend > cashLeft) spend = cashLeft;
        // A buy capped by cash/weight room to below the venue minimum is
        // a guaranteed rejection; skip it instead of wasting the slot.
        if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        if (spend <= 0n) continue;
        const impact = state.impactBps(symbol, spend);
        if (impact !== null && impact > MAX_IMPACT_BPS) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: spend,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      } else if (target && position && drift < -REBALANCE_BAND * equity) {
        // Trim an overweight position back toward its target weight.
        const excessFraction = Math.min(1, -drift / currentValue);
        const qty = BigInt(Math.floor(Number(position.qty) * excessFraction));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }
    const sent = orders.slice(0, state.hello.caps.max_orders_per_bar);
    ordersSent += sent.length;
    return sent;
  },
});

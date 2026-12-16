// Washout Rotation with a Cash Brake — a deterministic paper-trading bot for
// make.fun's hourly Solana bars replay (agent-fun/bars-replay/v1).
//
// Two sleeves, long only, sized against the harness caps (25% max weight):
//
// 1. Washout sleeve. On the kit's dev window (136 hourly bars, equal-weight
//    index -8.5%), a symbol closing at least 6% below its trailing 24h high
//    bounced on average +1.5% over the next 6 hours (n=94, 81% win rate);
//    at -8% the mean was +1.9%. Shallow dips (-2%) had no such edge, and
//    plain hourly momentum was weak except after +2% hours. So the bot buys
//    only deep washouts: drawdown from the trailing high <= -6%, with the
//    last hour no longer in free fall (return > -0.5%), sized at the 25%
//    weight cap. Exits: +4% take-profit, a 2% trailing stop once the bounce
//    has gained at least 2%, -6% stop, or 18 hours held, whichever first,
//    then a 6-hour cooldown before the symbol can re-enter.
//
// 2. Momentum base with a cash brake. The top 3 symbols by trailing-24h
//    return share a 60% gross allocation, rebalanced every 12 hours — but
//    only while the equal-weight universe index trades above its 24h EMA.
//    In a downtrend the base holds cash instead of catching the knife; the
//    washout sleeve is the only thing that buys weakness, and only deep
//    weakness. An activity floor (from bar 36, if the account is nearly
//    flat) deploys a 30% base regardless of the gate so the >=8-trades
//    guardrail cannot be missed in a slow, shallow bleed.
//
// Orders are target-weight adjustments with a 3.5%-of-equity no-trade band,
// so hourly signal noise does not churn fees (10 bps fee + 5 bps slippage
// per side in this harness). Trading starts after 12 bars of history
// (warm-up bars count). Deterministic: no clock, no randomness, no I/O
// beyond the harness lines, so both graded executions match byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_DRAWDOWN = -0.06; // close vs trailing-24h high
const DIP_WEIGHT = 0.25; // the harness max weight
const TAKE_PROFIT = 0.04;
const TRAIL_ARM = 0.02; // trailing stop arms after a +2% bounce
const TRAIL_GIVEBACK = 0.02; // ...and exits on a 2% retrace from the peak
const STOP_LOSS = -0.06;
const MAX_HOLD_BARS = 18;
const COOLDOWN_BARS = 6;
const BASE_GROSS_UP = 0.6;
const BASE_GROSS_FLOOR = 0.3;
const BASE_TOP_N = 3;
const REBALANCE_BARS = 12;
const MIN_HISTORY_BARS = 12;
const ACTIVITY_FLOOR_BAR = 36;
const BAND = 0.035; // no-trade band, fraction of equity
const MAX_SLIPPAGE_BPS = 300;
const MIN_TRADE_USD = 20;

interface DipState {
  state: 'in' | 'cool';
  entryPx: number;
  entryBar: number;
  coolUntil: number;
  peakGain: number;
}

const closes = new Map<string, number[]>();
const dips = new Map<string, DipState>();
let baseWeights = new Map<string, number>();
let nextRebalance = 0;
let ordersSent = 0;

function ema(xs: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e += k * (xs[i]! - e);
  return e;
}

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const px = priceOf(state, symbol);
      const hist = closes.get(symbol) ?? [];
      hist.push(px ?? hist[hist.length - 1] ?? 0);
      closes.set(symbol, hist);
    }
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars;
    const histLen = closes.get(symbols[0]!)!.length;
    if (histLen <= MIN_HISTORY_BARS) return [];

    const lookback = Math.min(24, histLen - 1);
    // Equal-weight universe index and its trend gate.
    const index: number[] = [];
    for (let j = 0; j < histLen; j++) {
      let sum = 0;
      let n = 0;
      for (const symbol of symbols) {
        const hist = closes.get(symbol)!;
        if (hist[0]! > 0 && hist[j]! > 0) {
          sum += hist[j]! / hist[0]!;
          n++;
        }
      }
      index.push(n > 0 ? sum / n : 1);
    }
    const trendUp = index[index.length - 1]! > ema(index, Math.min(24, index.length));

    // Washout sleeve state machine.
    const target = new Map<string, number>();
    for (const symbol of symbols) {
      const hist = closes.get(symbol)!;
      const px = hist[hist.length - 1]!;
      if (px <= 0) continue;
      const window = hist.slice(-lookback - 1);
      const drawdown = px / Math.max(...window) - 1;
      const lastRet = px / hist[hist.length - 2]! - 1;
      const dip = dips.get(symbol);
      if (dip?.state === 'in') {
        const gain = px / dip.entryPx - 1;
        dip.peakGain = Math.max(dip.peakGain, gain);
        const trailed = dip.peakGain >= TRAIL_ARM && gain <= dip.peakGain - TRAIL_GIVEBACK;
        if (gain >= TAKE_PROFIT || trailed || gain <= STOP_LOSS || bar - dip.entryBar >= MAX_HOLD_BARS) {
          dips.set(symbol, { state: 'cool', entryPx: px, entryBar: bar, coolUntil: bar + COOLDOWN_BARS, peakGain: 0 });
        } else {
          target.set(symbol, DIP_WEIGHT);
        }
      } else if ((!dip || bar >= dip.coolUntil) && drawdown <= DIP_DRAWDOWN && lastRet > -0.005) {
        dips.set(symbol, { state: 'in', entryPx: px, entryBar: bar, coolUntil: 0, peakGain: 0 });
        target.set(symbol, DIP_WEIGHT);
      }
    }

    // Momentum base, refreshed on the rebalance clock.
    if (bar >= nextRebalance) {
      nextRebalance = bar + REBALANCE_BARS;
      const equity = Number(state.equity) / 1e6;
      const invested = equity > 0 ? 1 - Number(state.cash) / 1e6 / equity : 0;
      let gross = trendUp ? BASE_GROSS_UP : 0;
      if (gross === 0 && bar >= ACTIVITY_FLOOR_BAR && invested < 0.1 && ordersSent < 8) {
        gross = BASE_GROSS_FLOOR;
      }
      baseWeights = new Map();
      if (gross > 0) {
        const ranked = [...symbols]
          .filter((s) => closes.get(s)![histLen - 1 - lookback]! > 0)
          .sort((a, b) => {
            const ra = closes.get(a)![histLen - 1]! / closes.get(a)![histLen - 1 - lookback]!;
            const rb = closes.get(b)![histLen - 1]! / closes.get(b)![histLen - 1 - lookback]!;
            return rb - ra;
          });
        for (const symbol of ranked.slice(0, BASE_TOP_N)) {
          baseWeights.set(symbol, gross / BASE_TOP_N);
        }
      }
    }
    let room = 1 - [...target.values()].reduce((a, b) => a + b, 0);
    for (const [symbol, weight] of baseWeights) {
      const add = Math.min(weight, Math.max(0, room));
      room -= add;
      if (add > 0) target.set(symbol, Math.min(DIP_WEIGHT, (target.get(symbol) ?? 0) + add));
    }

    // Translate targets into orders outside the no-trade band.
    const equityUsd = Number(state.equity) / 1e6;
    if (equityUsd <= 0) return [];
    const orders: OrderInput[] = [];
    let cashUsd = Number(state.cash) / 1e6;
    // Sells first; their proceeds never fund this reply's buys.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty === 0n) continue;
      const valueUsd = Number(state.value(symbol, pos.qty)) / 1e6;
      const current = valueUsd / equityUsd;
      const want = target.get(symbol) ?? 0;
      if (current - want > BAND) {
        const fraction = Math.min(1, (current - want) / current);
        const qty = (pos.qty * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;
        if (qty > 0n && valueUsd * fraction >= MIN_TRADE_USD) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      const valueUsd = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      const current = valueUsd / equityUsd;
      const want = target.get(symbol) ?? 0;
      if (want - current > BAND) {
        const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min((want - current) * equityUsd, cashUsd, roomUsd);
        if (spend >= MIN_TRADE_USD) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashUsd -= spend;
        }
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

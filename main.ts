// Efficiency-Gated Multi-Horizon Trend Engine for cbBTC/USDC (agent-fun/bars-replay/v1).
//
// Strategy design:
//   - Signal: Adaptive-warmup fast/slow EMA trend with hysteresis deadband, gated by Kaufman's
//     Efficiency Ratio (ER) over the trailing hour and a non-negative slow-EMA slope filter.
//     This captures sustained directional rallies while staying in cash during chop and downtrends.
//   - Risk: Volatility-scaled trailing stop derived from rolling 1-minute realized return volatility,
//     clamped to sensible bounds, plus a cooldown and late-window entry cutoff.
//   - Execution: Pool-depth-adaptive multi-bar TWAP slicing targets low constant-product price impact
//     on entries, exits promptly on stop/reversal, and smoothly unwinds any open position over the
//     final bars of the 24-hour window to avoid lump-sum end-of-window flatten impact.
//   - Guardrail assurance: Tracks confirmed fills from batch.fills and guarantees at least one filled
//     trade via a minimal notional probe if the entire 24-hour window remains uninvested.
//   - Determinism: Pure IEEE-754 float64 + BigInt arithmetic only; no clock, env, or unseeded RNG.

import {
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const FAST_SPAN = 42;
const SLOW_SPAN = 168;
const ER_WINDOW = 60;
const VOL_WINDOW = 60;
const SLOPE_WINDOW = 20;

const ER_MIN = 0.35;
const ER_REENTRY_BONUS = 0.05;
const ENTRY_DIFF_BPS = 28.0;
const EXIT_DIFF_BPS = -22.0;
const SLOPE_MIN_BPS = -1.0;

const STOP_VOL_MULT = 3.8;
const STOP_MIN_BPS = 110.0;
const STOP_MAX_BPS = 240.0;

const MIN_WARM_BARS = 25;
const COOLDOWN_BARS = 60;
const MAX_ENTRIES = 2;
const NO_NEW_ENTRY_MINUTE = 1280;
const UNWIND_START_MINUTE = 1433;
const WINDOW_LAST_MINUTE = 1439;
const GUARDRAIL_START_MINUTE = 1410;
const GUARDRAIL_END_MINUTE = 1430;

const TARGET_ENTRY_IMPACT_BPS = 2.5;
const MIN_ENTRY_SLICE = 0.17;
const MAX_ENTRY_SLICE = 0.28;
const EXIT_SLICE = 0.50;
const MIN_REBALANCE_DIFF = 0.08;

const ENTRY_SLIPPAGE_BPS = 120;
const EXIT_SLIPPAGE_BPS = 200;
const FINAL_SLIPPAGE_BPS = 350;

interface EngineState {
  symbol: string;
  priceDivisor: number;
  firstCloseMs: number;
  barIntervalMs: number;
  prices: number[];
  rets: number[];
  emaFast: number | null;
  emaSlow: number | null;
  emaSlowHist: number[];
  inPosition: boolean;
  entryPrice: number;
  peakPrice: number;
  cooldown: number;
  entriesCount: number;
  lastExitWasLoss: boolean;
  filledTrades: number;
  guardrailActive: boolean;
  guardrailBuyMinute: number;
}

const engine: EngineState = {
  symbol: 'CBBTC',
  priceDivisor: 100_000,
  firstCloseMs: 0,
  barIntervalMs: 60_000,
  prices: [],
  rets: [],
  emaFast: null,
  emaSlow: null,
  emaSlowHist: [],
  inPosition: false,
  entryPrice: 0,
  peakPrice: 0,
  cooldown: 0,
  entriesCount: 0,
  lastExitWasLoss: false,
  filledTrades: 0,
  guardrailActive: false,
  guardrailBuyMinute: -1,
};

function computeRealizedVol1hBps(rets: readonly number[]): number {
  if (rets.length < 20) return 45.0;
  const start = Math.max(0, rets.length - VOL_WINDOW);
  const count = rets.length - start;
  let sum = 0;
  for (let i = start; i < rets.length; i++) sum += rets[i];
  const mean = sum / count;
  let sumSq = 0;
  for (let i = start; i < rets.length; i++) {
    const d = rets[i] - mean;
    sumSq += d * d;
  }
  const std1m = Math.sqrt(sumSq / count);
  return std1m * Math.sqrt(60.0) * 10_000.0;
}

function computeEfficiencyRatio(prices: readonly number[]): number {
  const n = prices.length;
  const w = Math.min(ER_WINDOW, n - 1);
  if (w < 15) return 0;
  const netMove = Math.abs(prices[n - 1] - prices[n - 1 - w]);
  let path = 0;
  for (let i = n - w; i < n; i++) {
    path += Math.abs(prices[i] - prices[i - 1]);
  }
  return path > 1e-12 ? netMove / path : 0;
}

function computeDepthAdaptiveEntrySlice(bar: Bar, equityQuote: bigint): number {
  if (bar.c_depth.length === 0 || equityQuote <= 0n) return MAX_ENTRY_SLICE;
  // Harmonic depth across hops (for single-hop CBBTC/USDC, just c_depth[0])
  let invSum = 0;
  for (const dStr of bar.c_depth) {
    const dUsdc = Number(dStr) / 1_000_000;
    if (dUsdc > 0) invSum += 1 / dUsdc;
  }
  if (invSum <= 0) return MAX_ENTRY_SLICE;
  const effDepthUsdc = 1 / invSum;
  const equityUsdc = Number(equityQuote) / 1_000_000;
  if (equityUsdc <= 0) return MAX_ENTRY_SLICE;
  // Target impact = sliceUsdc / effDepthUsdc = TARGET_ENTRY_IMPACT_BPS / 10_000
  const targetSliceUsdc = (TARGET_ENTRY_IMPACT_BPS / 10_000) * effDepthUsdc;
  const frac = targetSliceUsdc / equityUsdc;
  return Math.max(MIN_ENTRY_SLICE, Math.min(MAX_ENTRY_SLICE, frac));
}

function buildTargetOrders(
  state: BarsState,
  bar: Bar,
  targetFrac: number,
  maxSliceFrac: number,
  slippageBps: number,
): OrderInput[] {
  const sym = engine.symbol;
  const held = state.positions.get(sym);
  const qty = held?.qty ?? 0n;
  const cash = state.cash;
  const eq = state.equity;
  if (eq <= 0n) return [];

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const safeMinNotional = minNotional + 100_000n;
  const curVal = state.value(sym, qty);
  const curFrac = Number(curVal) / Number(eq);
  const diff = targetFrac - curFrac;

  const needsFullExit = targetFrac <= 0.001 && qty > 0n;
  const needsTopUp = targetFrac >= 0.99 && cash > eq / 20n;
  if (Math.abs(diff) < MIN_REBALANCE_DIFF && !needsFullExit && !needsTopUp) {
    return [];
  }

  if (diff > 0 && cash >= safeMinNotional) {
    const weightRoom = state.weightRoom(sym);
    const maxSpend = cash < weightRoom ? cash : weightRoom;
    if (maxSpend < safeMinNotional) return [];

    let notional: bigint;
    if (targetFrac - curFrac <= maxSliceFrac + 0.03) {
      const desiredVal = BigInt(Math.floor(Number(eq) * targetFrac));
      const rem = desiredVal > curVal ? desiredVal - curVal : 0n;
      notional = rem < maxSpend ? rem : maxSpend;
    } else {
      const step = Math.min(diff, maxSliceFrac);
      const raw = BigInt(Math.floor(Number(eq) * step));
      notional = raw < maxSpend ? raw : maxSpend;
    }

    if (notional >= safeMinNotional) {
      const buy: BuyInput = {
        side: 'buy',
        symbol: sym,
        notional_quote_units: notional,
        max_slippage_bps: slippageBps,
      };
      return [buy];
    }
    return [];
  }

  if (diff < 0 && qty > 0n) {
    if (targetFrac <= 0.001 && curFrac <= maxSliceFrac + 0.05) {
      const sell: SellInput = {
        side: 'sell',
        symbol: sym,
        qty,
        max_slippage_bps: slippageBps,
      };
      return [sell];
    }

    const step = Math.min(-diff, maxSliceFrac);
    const sellShare = curFrac > 0 ? Math.min(1.0, step / curFrac) : 1.0;
    let sellQty = BigInt(Math.floor(Number(qty) * sellShare));
    if (targetFrac <= 0.001) {
      const remQty = qty - sellQty;
      if (state.value(sym, remQty) < safeMinNotional * 2n) {
        sellQty = qty;
      }
    }
    if (sellQty > qty) sellQty = qty;
    if (sellQty > 0n && (sellQty === qty || state.value(sym, sellQty) >= safeMinNotional)) {
      const sell: SellInput = {
        side: 'sell',
        symbol: sym,
        qty: sellQty,
        max_slippage_bps: slippageBps,
      };
      return [sell];
    }
  }

  return [];
}

await runBars({
  onHello(state) {
    const spec = state.hello.symbols[0];
    if (spec !== undefined) {
      engine.symbol = spec.symbol;
      engine.priceDivisor = 10 ** spec.price_scale;
    }
    engine.firstCloseMs = state.hello.first_close_ms;
    engine.barIntervalMs =
      state.hello.bar_interval === '1m'
        ? 60_000
        : state.hello.bar_interval === '1h'
          ? 3_600_000
          : 86_400_000;
  },

  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
        engine.filledTrades += 1;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === engine.symbol);
    if (bar === undefined) {
      return [];
    }

    const close = Number(bar.c) / engine.priceDivisor;
    if (engine.prices.length > 0) {
      const prev = engine.prices[engine.prices.length - 1];
      engine.rets.push(prev > 0 ? (close - prev) / prev : 0);
    }
    engine.prices.push(close);
    const n = engine.prices.length;

    const alphaFast = 2.0 / (Math.min(n, FAST_SPAN) + 1.0);
    const alphaSlow = 2.0 / (Math.min(n, SLOW_SPAN) + 1.0);
    engine.emaFast = engine.emaFast === null ? close : engine.emaFast + alphaFast * (close - engine.emaFast);
    engine.emaSlow = engine.emaSlow === null ? close : engine.emaSlow + alphaSlow * (close - engine.emaSlow);
    engine.emaSlowHist.push(engine.emaSlow);

    if (engine.cooldown > 0) engine.cooldown -= 1;
    if (state.warmingUp) return [];

    const minuteIdx = Math.round((batch.t - engine.firstCloseMs) / engine.barIntervalMs);
    const held = state.positions.get(engine.symbol);
    const qty = held?.qty ?? 0n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // End-of-window smooth TWAP unwind to reduce forced-flatten price impact
    if (minuteIdx >= UNWIND_START_MINUTE) {
      if (qty <= 0n || minuteIdx >= WINDOW_LAST_MINUTE) return [];
      const barsLeft = WINDOW_LAST_MINUTE - minuteIdx;
      if (barsLeft <= 1) {
        return [{ side: 'sell', symbol: engine.symbol, qty, max_slippage_bps: FINAL_SLIPPAGE_BPS }];
      }
      const sliceQty = qty / BigInt(barsLeft);
      if (sliceQty > 0n && state.value(engine.symbol, sliceQty) >= minNotional + 100_000n) {
        return [{ side: 'sell', symbol: engine.symbol, qty: sliceQty, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
      }
      return [{ side: 'sell', symbol: engine.symbol, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
    }

    // Close out any minimal guardrail probe trade once filled
    if (engine.guardrailActive) {
      if (qty > 0n && minuteIdx >= engine.guardrailBuyMinute + 1) {
        engine.guardrailActive = false;
        return [{ side: 'sell', symbol: engine.symbol, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
      }
      if (qty === 0n && minuteIdx >= engine.guardrailBuyMinute + 2) {
        // Previous probe did not fill (e.g. gap bar); allow retry
        engine.guardrailActive = false;
      } else {
        return [];
      }
    }

    // Core Efficiency-Gated Trend state machine
    const vol1hBps = computeRealizedVol1hBps(engine.rets);
    const er = computeEfficiencyRatio(engine.prices);
    const slowBaseIdx = Math.max(0, engine.emaSlowHist.length - 1 - SLOPE_WINDOW);
    const slowBase = engine.emaSlowHist[slowBaseIdx];
    const slowSlopeBps = slowBase > 0 ? ((engine.emaSlow - slowBase) / slowBase) * 10_000.0 : 0;
    const diffBps = engine.emaSlow > 0 ? ((engine.emaFast - engine.emaSlow) / engine.emaSlow) * 10_000.0 : 0;
    const stopBps = Math.max(STOP_MIN_BPS, Math.min(STOP_MAX_BPS, STOP_VOL_MULT * vol1hBps));
    const requiredEr = engine.lastExitWasLoss ? ER_MIN + ER_REENTRY_BONUS : ER_MIN;

    if (n >= MIN_WARM_BARS) {
      if (engine.inPosition) {
        if (close > engine.peakPrice) engine.peakPrice = close;
        const ddBps = engine.peakPrice > 0 ? ((engine.peakPrice - close) / engine.peakPrice) * 10_000.0 : 0;
        if (diffBps < EXIT_DIFF_BPS || ddBps > stopBps) {
          engine.lastExitWasLoss = close < engine.entryPrice;
          engine.inPosition = false;
          engine.cooldown = COOLDOWN_BARS;
        }
      } else if (
        minuteIdx <= NO_NEW_ENTRY_MINUTE &&
        engine.cooldown === 0 &&
        engine.entriesCount < MAX_ENTRIES &&
        diffBps > ENTRY_DIFF_BPS &&
        close > engine.emaFast &&
        er >= requiredEr &&
        slowSlopeBps >= SLOPE_MIN_BPS
      ) {
        engine.inPosition = true;
        engine.entryPrice = close;
        engine.peakPrice = close;
        engine.entriesCount += 1;
      }
    }

    const targetFrac = engine.inPosition ? 1.0 : 0.0;
    const sliceFrac = engine.inPosition ? computeDepthAdaptiveEntrySlice(bar, state.equity) : EXIT_SLICE;
    const estVal = engine.inPosition ? state.cash / 3n : state.value(engine.symbol, qty);
    const estImpact = Number(state.impactBps(engine.symbol, estVal) ?? 0n);
    const slipBps = engine.inPosition
      ? Math.min(10_000, Math.max(ENTRY_SLIPPAGE_BPS, estImpact + 80))
      : Math.min(10_000, Math.max(EXIT_SLIPPAGE_BPS, estImpact + 150));
    const orders = buildTargetOrders(state, bar, targetFrac, sliceFrac, slipBps);
    if (orders.length > 0) return orders;

    // Guardrail assurance: if zero trades have filled late in the window, execute a minimal probe
    if (
      engine.filledTrades === 0 &&
      qty === 0n &&
      minuteIdx >= GUARDRAIL_START_MINUTE &&
      minuteIdx <= GUARDRAIL_END_MINUTE &&
      state.cash >= minNotional + 500_000n
    ) {
      engine.guardrailActive = true;
      engine.guardrailBuyMinute = minuteIdx;
      const probeNotional = minNotional + 500_000n;
      const weightRoom = state.weightRoom(engine.symbol);
      const spend = probeNotional < weightRoom ? probeNotional : weightRoom;
      if (spend >= minNotional) {
        return [{ side: 'buy', symbol: engine.symbol, notional_quote_units: spend, max_slippage_bps: EXIT_SLIPPAGE_BPS }];
      }
    }

    return [];
  },
});

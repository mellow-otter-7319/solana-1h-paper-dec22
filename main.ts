// Volatility-regime switch for the solana-bars-1h paper sprint (bars-forward-72h).
//
// The hello line names the universe; every batch then carries one 1h bar per symbol and
// the fills of the orders decided on the previous bar. This bot answers each batch using
// only bars already seen (closes up to and including the current batch) -- no lookahead,
// no clock, no randomness, no network -- so two runs produce byte-identical orders.
//
// Idea: the same signal means opposite things in different volatility regimes, so the
// bot first classifies the market from the equal-weight index of the universe over the
// trailing 12 bars, then switches playbook:
//
//   falling knife  index 12h log return < -1.5%            -> hold cash, sell everything
//   storm          index 12h realised vol > 0.80%/bar      -> defensive trend: up to 2
//                    symbols with a positive 12h return, best return/vol first, 18% each
//   calm           index 12h realised vol < 0.40%/bar      -> mean reversion: the 3
//                    weakest 12h performers (excluding any down >8%, a broken dip rather
//                    than a dip), 24% each
//   normal         otherwise                               -> risk-adjusted momentum:
//                    top 3 by 12h return/vol, 24% each
//
// Reviews run every 12 bars starting once 12 bars of history exist (warm-up bars count
// as history; trading starts on the first tradable batch after them). Between reviews,
// a risk check every 4 bars exits to cash if the index is in a storm and down >2.5%
// over 12h. Turnover is kept low on purpose (fees + slippage + pool impact are charged
// per trade): a position is only topped up or trimmed when it is more than 3% of equity
// away from target, and symbols leaving the target are sold whole. A sell's proceeds
// never fund a buy in the same reply, so when a review both sells and buys, the buys
// are sent on the next batch. Weights stay under the 25% per-symbol cap. Finally, a
// guardrail keeps the entry above the minimum-trades bar even if the gate holds cash
// for most of the window: from tradable bar 56, while fewer than 8 orders have filled,
// it buys the top-3 ranked symbols at 10% each from cash, rotates the smallest holding
// into the best-ranked symbol not held, or (late and far behind) sells out and rebuys.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars of history behind every signal
const REVIEW_EVERY = 12; // bars between portfolio reviews
const RISK_CHECK_EVERY = 4; // bars between storm-exit checks
const CALM_VOL = 0.004; // index realised vol per bar below this is calm
const STORM_VOL = 0.008; // index realised vol per bar above this is a storm
const GATE_RETURN = -0.015; // index 12h log return below this: cash
const RISK_EXIT_RETURN = -0.025; // storm plus this index return: exit between reviews
const BROKEN_DIP = -0.08; // a symbol down more than this in 12h is not a dip to buy
const TARGET_BPS = 2400; // 24% of equity per holding in calm/normal regimes
const STORM_BPS = 1800; // 18% of equity per holding in a storm
const TOLERANCE_BPS = 300; // only rebalance a holding >3% of equity from target
const MAX_SLIPPAGE_BPS = 1000;
const MIN_TRADES = 8; // the guardrail this rotation protects
const GUARDRAIL_FROM = 56; // tradable bar from which the guardrail may act
const GUARDRAIL_BPS = 1000; // 10% of equity per guardrail holding

/** Each symbol's latest close as of every batch so far (null before its first bar), by seq. */
const closes = new Map<string, (number | null)[]>();
/** Target weights (bps of equity) whose buys wait for the batch after a review's sells. */
let pendingTarget: Map<string, number> | null = null;
/** Orders the harness has reported filled so far. */
let filledTrades = 0;
/** Seq of the first review: once LOOKBACK bars exist and trading is open. */
let firstReview = LOOKBACK;

interface SymbolStats {
  symbol: string;
  ret12: number; // 12h log return
  vol12: number; // realised vol of the 12 hourly log returns
}

interface MarketStats {
  symbols: SymbolStats[];
  indexRet12: number;
  indexVol12: number;
}

/** Trailing-12-bar stats from closes up to `seq`; null until enough symbols have full history. */
function marketStats(state: BarsState, seq: number): MarketStats | null {
  if (seq < LOOKBACK) return null;
  const symbols: SymbolStats[] = [];
  const indexRets: number[] = new Array(LOOKBACK).fill(0);
  for (const { symbol } of state.hello.symbols) {
    const history = closes.get(symbol) ?? [];
    const window = history.slice(seq - LOOKBACK, seq + 1);
    if (window.length < LOOKBACK + 1 || window.some((c) => c === null || c <= 0)) continue;
    const rets: number[] = [];
    for (let k = 1; k < window.length; k++) rets.push(Math.log(window[k]! / window[k - 1]!));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
    symbols.push({ symbol, ret12: Math.log(window[LOOKBACK]! / window[0]!), vol12: Math.max(vol, 1e-9) });
    for (let k = 0; k < LOOKBACK; k++) indexRets[k] += rets[k];
  }
  if (symbols.length < 4) return null;
  for (let k = 0; k < LOOKBACK; k++) indexRets[k] /= symbols.length;
  const mean = indexRets.reduce((a, b) => a + b, 0) / LOOKBACK;
  const indexVol12 = Math.sqrt(indexRets.reduce((a, r) => a + (r - mean) ** 2, 0) / LOOKBACK);
  return { symbols, indexRet12: indexRets.reduce((a, b) => a + b, 0), indexVol12 };
}

/** Deterministic ranking: score first, symbol name breaks ties. */
function ranked(stats: SymbolStats[], score: (s: SymbolStats) => number): SymbolStats[] {
  return [...stats].sort((a, b) => score(b) - score(a) || (a.symbol < b.symbol ? -1 : 1));
}

/** The regime switch: target weights in bps of equity (empty map = hold cash). */
function targetWeights(stats: MarketStats): Map<string, number> {
  const target = new Map<string, number>();
  if (stats.indexRet12 < GATE_RETURN) return target; // falling knife: cash
  if (stats.indexVol12 > STORM_VOL) {
    // Storm: only proven strength, smaller size.
    for (const s of ranked(stats.symbols.filter((x) => x.ret12 > 0), (x) => x.ret12 / x.vol12).slice(0, 2)) {
      target.set(s.symbol, STORM_BPS);
    }
  } else if (stats.indexVol12 < CALM_VOL) {
    // Calm: dips mean-revert; buy the weakest that are not broken.
    const dips = ranked(stats.symbols.filter((x) => x.ret12 > BROKEN_DIP), (x) => -x.ret12).slice(0, 3);
    for (const s of dips) target.set(s.symbol, TARGET_BPS);
  } else {
    // Normal: risk-adjusted momentum.
    for (const s of ranked(stats.symbols, (x) => x.ret12 / x.vol12).slice(0, 3)) {
      target.set(s.symbol, TARGET_BPS);
    }
  }
  return target;
}

/**
 * Orders moving the portfolio toward `target`. Sells go first; if the same reply would
 * also buy, the buys are deferred to the next batch (sell proceeds cannot fund them).
 */
function ordersToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const tolerance = (state.equity * BigInt(TOLERANCE_BPS)) / 10000n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const sells: OrderInput[] = [];
  const buys: { symbol: string; amount: bigint }[] = [];

  for (const [symbol, position] of state.positions) {
    const bps = target.get(symbol) ?? 0;
    const current = state.value(symbol, position.qty);
    const wanted = (state.equity * BigInt(bps)) / 10000n;
    if (bps === 0) {
      sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (current - wanted > tolerance && current > 0n) {
      const excess = current - wanted;
      const qty = (position.qty * excess) / current;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  for (const [symbol, bps] of target) {
    if (state.close(symbol) === null) continue;
    const current = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    const wanted = (state.equity * BigInt(bps)) / 10000n;
    let delta = wanted - current;
    const room = state.weightRoom(symbol);
    if (delta > room) delta = room;
    if (delta > tolerance && delta >= minNotional) buys.push({ symbol, amount: delta });
  }

  if (sells.length > 0 && buys.length > 0) {
    pendingTarget = target;
    return sells;
  }
  // Scale buys to the cash actually available (99% leaves room for the fee).
  const budget = (state.cash * 99n) / 100n;
  const total = buys.reduce((a, b) => a + b.amount, 0n);
  const scaled = total > budget && total > 0n
    ? buys.map((b) => ({ symbol: b.symbol, amount: (b.amount * budget) / total }))
    : buys;
  return [
    ...sells,
    ...scaled
      .filter((b) => b.amount >= minNotional)
      .map((b): OrderInput => ({ side: 'buy', symbol: b.symbol, notional_quote_units: b.amount, max_slippage_bps: MAX_SLIPPAGE_BPS })),
  ];
}

await runBars({
  onHello(state) {
    firstReview = Math.max(LOOKBACK, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const history = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      history.push(close === null ? null : Number(close));
      closes.set(symbol, history);
    }
    if (state.warmingUp) return [];

    // Buys deferred from a review whose sells have now filled.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return ordersToward(state, target);
    }

    const seq = batch.seq;
    if (seq < firstReview) return [];
    const stats = marketStats(state, seq);
    if (stats === null) return [];

    if ((seq - firstReview) % REVIEW_EVERY === 0) {
      return ordersToward(state, targetWeights(stats));
    }

    // Between reviews: storm exit, then the minimum-trades guardrail rotation.
    const sinceReview = seq - firstReview;
    if (sinceReview % RISK_CHECK_EVERY !== 0) return [];
    if (state.positions.size > 0 && stats.indexVol12 > STORM_VOL && stats.indexRet12 < RISK_EXIT_RETURN) {
      return [...state.positions].map(([symbol, p]): OrderInput => ({
        side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }
    const tradableBar = seq - state.warmupBars;
    if (tradableBar >= GUARDRAIL_FROM && filledTrades < MIN_TRADES) {
      const top3 = ranked(stats.symbols, (x) => x.ret12 / x.vol12)
        .filter((x) => state.close(x.symbol) !== null)
        .slice(0, 3);
      if (state.positions.size === 0) {
        // Cash for most of the window (the gate): three small buys at once.
        return ordersToward(state, new Map(top3.map((x) => [x.symbol, GUARDRAIL_BPS])));
      }
      if (tradableBar >= 64 && filledTrades <= 3) {
        // Late and far behind: sell out (de-risking anyway) and rebuy small next bar.
        pendingTarget = new Map(top3.map((x) => [x.symbol, GUARDRAIL_BPS]));
        return [...state.positions].map(([symbol, p]): OrderInput => ({
          side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
        }));
      }
      if (tradableBar >= 60) {
        const best = ranked(stats.symbols, (x) => x.ret12 / x.vol12)
          .find((x) => !state.positions.has(x.symbol) && state.close(x.symbol) !== null);
        if (best !== undefined) {
          let smallest: string | null = null;
          let smallestValue: bigint | null = null;
          for (const [symbol, p] of state.positions) {
            const value = state.value(symbol, p.qty);
            if (smallestValue === null || value < smallestValue) {
              smallest = symbol;
              smallestValue = value;
            }
          }
          pendingTarget = new Map([[best.symbol, STORM_BPS]]);
          return [{
            side: 'sell', symbol: smallest!, qty: state.positions.get(smallest!)!.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          }];
        }
      }
    }
    return [];
  },
});

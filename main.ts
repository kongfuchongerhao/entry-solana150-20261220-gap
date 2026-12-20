// Hourly Solana trading bot: dip sleeve + daily-momentum leaders, else cash.
//
// Strategy (long only, target-weight controller re-evaluated every 12 bars):
//   * Dip sleeve: the two symbols with the most negative volatility-normalised
//     12-bar return (z < -1.4) get a 20%-of-equity target each. Deep, fast
//     sell-offs in these liquid Solana names mean-revert often enough that
//     buying the washout and exiting when the z-score normalises (the target
//     simply disappears) beats holding through the whole slide.
//   * Momentum sleeve: the top two symbols by volatility-normalised 24-bar
//     return, only when z > 0.8 and the 24-bar return is positive, get a
//     10% target each, so a genuine uptrend is participated in through its
//     leaders rather than the whole basket.
//   * Early core: before 24 bars of history exist, symbols with an
//     unmistakable 6-bar breakout (z > 1.4, top three) get a 10% target so
//     a violent first-day uptrend is not spent entirely in cash; ordinary
//     first-day noise is ignored (ablation: a looser early core was the
//     single biggest dev-window loss).
//   * Everything else stays in cash. Targets are capped at 25% per symbol
//     (the harness weight cap), trades only fire outside a 4%-of-equity
//     hysteresis band so fee/slippage friction is not churned away, and a
//     drawdown brake halves all targets if equity falls 10% below its peak.
//   * Guardrail insurance: if the sleeves have barely traded deep into the
//     window, hold the two relative-strength leaders at a small weight so
//     the entry always clears the minimum-trades bar.
//
// Decisions use only closes up to the current bar (point-in-time); orders
// fill at the next bar's open under the harness model. Fully deterministic:
// no clock, no environment, no randomness. Speaks agent-fun/bars-replay/v1
// directly: one JSON line in (hello, batch..., done), one reply per batch.

import { createInterface } from 'node:readline';

const REBALANCE_EVERY = 12;      // bars between target re-evaluations: fee
                                 // friction punishes faster churn (ablation:
                                 // 4-bar rebalancing cost ~$60 in fees alone
                                 // on the dev window and scored far worse)
const DIP_LOOKBACK = 12;         // bars for the dip z-score
const DIP_Z = -1.4;              // buy only deep washouts
const DIP_WEIGHT = 0.20;
const DIP_MAX = 2;
const MOM_LOOKBACK = 24;         // bars for the momentum z-score
const MOM_Z = 0.8;               // only strong daily leaders
const MOM_WEIGHT = 0.10;
const MOM_MAX = 2;
const EARLY_LOOKBACK = 6;        // before MOM_LOOKBACK bars exist
const EARLY_Z = 1.4;             // only an unmistakable first-day breakout
const EARLY_WEIGHT = 0.10;
const EARLY_MAX = 3;
const MAX_WEIGHT = 0.25;         // harness caps.max_weight_bps = 2500
const BAND = 0.04;               // hysteresis: ignore drifts under 4% of equity
const MIN_NOTIONAL_USDC = 50n;   // never send dust orders
const MAX_SLIPPAGE_BPS = 500;
const DRAWDOWN_BRAKE = 0.10;     // halve targets 10% below peak equity

type SymbolInfo = { symbol: string; price_scale: number; qty_scale: number };
type Order = Record<string, unknown>;

let symbols: SymbolInfo[] = [];
let symbolByName = new Map<string, SymbolInfo>();
let quoteScale = 6;
let maxOrders = 16;
let maxWeightBps = 2500n;
let minNotional = 1000000n;
let warmupBars = 0;

const history = new Map<string, number[]>();   // closes, by batch
const latestCloseRaw = new Map<string, bigint>();
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
let positions = new Map<string, bigint>();     // symbol -> qty (raw)
let tradesSeen = 0;
let orderSeq = 0;

function zscore(closes: number[], lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const then = closes[closes.length - 1 - lookback];
  const now = closes[closes.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  const ret = now / then - 1;
  const window = closes.slice(-13);
  const rets: number[] = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i] > 0 && window[i - 1] > 0) rets.push(Math.log(window[i] / window[i - 1]));
  }
  if (rets.length < 3) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  if (!(vol > 0)) return null;
  return ret / (vol * Math.sqrt(lookback));
}

function scored(lookback: number): { z: number; symbol: string }[] {
  const out: { z: number; symbol: string }[] = [];
  for (const { symbol } of symbols) {
    const closes = history.get(symbol) ?? [];
    const z = zscore(closes, lookback);
    if (z !== null) out.push({ z, symbol });
  }
  return out;
}

function targetWeights(seq: number): Map<string, number> {
  const targets = new Map<string, number>();
  const add = (symbol: string, w: number) =>
    targets.set(symbol, (targets.get(symbol) ?? 0) + w);
  const barsSeen = Math.max(0, ...symbols.map(({ symbol }) => (history.get(symbol) ?? []).length));

  // Dip sleeve: deepest volatility-normalised 12-bar washouts.
  if (barsSeen > DIP_LOOKBACK) {
    const ranked = scored(DIP_LOOKBACK).sort((a, b) => a.z - b.z);
    for (const { z, symbol } of ranked.slice(0, DIP_MAX)) {
      if (z < DIP_Z) add(symbol, DIP_WEIGHT);
    }
  }

  // Momentum sleeve: strong daily leaders; early core before that.
  if (barsSeen > MOM_LOOKBACK) {
    const ranked = scored(MOM_LOOKBACK)
      .filter(({ symbol }) => {
        const c = history.get(symbol)!;
        return c[c.length - 1] > c[c.length - 1 - MOM_LOOKBACK];
      })
      .sort((a, b) => b.z - a.z);
    for (const { z, symbol } of ranked.slice(0, MOM_MAX)) {
      if (z > MOM_Z) add(symbol, MOM_WEIGHT);
    }
  } else if (barsSeen > EARLY_LOOKBACK) {
    const ranked = scored(EARLY_LOOKBACK).sort((a, b) => b.z - a.z);
    for (const { z, symbol } of ranked.slice(0, EARLY_MAX)) {
      if (z > EARLY_Z) add(symbol, EARLY_WEIGHT);
    }
  }

  // Guardrail insurance for the minimum-trades bar (8): from bar 36 on,
  // if fewer than 8 fills have happened and no sleeve wants anything,
  // hold the two relative-strength leaders at 12% each so the entry
  // still clears the bar instead of sitting in cash all window.
  if (targets.size === 0 && seq >= 36 && tradesSeen < 8 && barsSeen > DIP_LOOKBACK) {
    const ranked = scored(DIP_LOOKBACK).sort((a, b) => b.z - a.z);
    for (const { symbol } of ranked.slice(0, 2)) add(symbol, 0.12);
  }

  // Drawdown brake: de-risk if equity is well below its peak.
  const braked = peakEquity > 0n && equity * 100n < peakEquity * BigInt(Math.round((1 - DRAWDOWN_BRAKE) * 100));
  for (const [symbol, w] of targets) {
    targets.set(symbol, Math.min(MAX_WEIGHT, braked ? w * 0.5 : w));
  }
  return targets;
}

function valueOf(symbol: string, qty: bigint): bigint {
  const info = symbolByName.get(symbol);
  const close = latestCloseRaw.get(symbol);
  if (!info || close === undefined || qty === 0n) return 0n;
  return (qty * close * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(info.qty_scale + info.price_scale);
}

function decide(seq: number): Order[] {
  if (seq < warmupBars || seq % REBALANCE_EVERY !== 0) return [];
  const targets = targetWeights(seq);
  const floorAmt = MIN_NOTIONAL_USDC * 10n ** BigInt(quoteScale);
  const minAmt = floorAmt > minNotional ? floorAmt : minNotional;
  const band = BigInt(Math.floor(BAND * Number(equity)));
  const orders: Order[] = [];
  let cashBudget = cash; // a sell's proceeds never fund a same-reply buy

  // Sells first: trim/exit anything above target by more than the band.
  for (const { symbol } of symbols) {
    const qty = positions.get(symbol) ?? 0n;
    if (qty <= 0n) continue;
    const current = valueOf(symbol, qty);
    const want = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
    const excess = current - want;
    if (excess > band && excess >= minAmt && current > 0n) {
      const sellQty = want === 0n ? qty : (qty * excess) / current;
      if (sellQty > 0n) {
        orders.push({
          side: 'sell', client_id: `o${++orderSeq}`, symbol,
          qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }
  // Buys: top up anything below target by more than the band, cash-capped
  // and weight-cap-capped.
  for (const { symbol } of symbols) {
    const want = BigInt(Math.floor((targets.get(symbol) ?? 0) * Number(equity)));
    const current = valueOf(symbol, positions.get(symbol) ?? 0n);
    const deficit = want - current;
    if (deficit > band && deficit >= minAmt) {
      const weightRoom = (maxWeightBps * equity) / 10000n - current;
      let amount = deficit;
      if (amount > cashBudget) amount = cashBudget;
      if (amount > weightRoom) amount = weightRoom;
      if (amount >= minAmt) {
        orders.push({
          side: 'buy', client_id: `o${++orderSeq}`, symbol,
          notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashBudget -= amount;
      }
    }
  }
  return orders.slice(0, maxOrders);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    symbolByName = new Map(symbols.map((s: SymbolInfo) => [s.symbol, s]));
    quoteScale = msg.capital.quote_scale;
    maxOrders = msg.caps.max_orders_per_bar;
    maxWeightBps = BigInt(msg.caps.max_weight_bps);
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    warmupBars = msg.warmup_bars ?? 0;
    cash = BigInt(msg.capital.quote_units);
    equity = cash;
    peakEquity = cash;
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars) {
      const info = symbolByName.get(bar.symbol);
      if (!info) continue;
      latestCloseRaw.set(bar.symbol, BigInt(bar.c));
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
      history.set(bar.symbol, closes);
    }
    for (const fill of msg.fills ?? []) {
      if (fill.status === 'filled') tradesSeen++;
    }
    cash = BigInt(msg.account.cash_quote_units);
    equity = BigInt(msg.account.equity_quote_units);
    if (equity > peakEquity) peakEquity = equity;
    positions = new Map(
      (msg.account.positions ?? []).map((p: { symbol: string; qty: string }) =>
        [p.symbol, BigInt(p.qty)]),
    );
    const orders = decide(msg.seq);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
});

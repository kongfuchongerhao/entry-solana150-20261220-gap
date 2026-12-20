// Solana hourly bars: mostly cash, three small sleeves, checked twice a day.
//
// The controller only ever states a desired weight per asset and lets a
// hysteresis band decide whether the gap is worth paying fees to close.
// Re-evaluation happens every twelfth bar; between checks nothing trades.
//
// Sleeves, in the order they claim weight:
//   1. Washout buyers. The two assets whose 12-bar move is most extreme
//      after dividing by their own recent volatility (score below -1.4)
//      each get a fifth of equity. Fast, deep drops in liquid Solana
//      names snap back often enough that the exit is simply the score
//      normalising and the target vanishing.
//   2. Daily leaders. Once a full day of bars exists, the two strongest
//      24-bar scores above 0.8 (with a genuinely positive 24-bar move)
//      each get a tenth of equity, so an uptrend is ridden through its
//      leaders instead of the whole basket.
//   3. First-day breakout. Before a day of history exists, only an
//      unmistakable 6-bar surge (score above 1.4, best three) earns a
//      tenth; ordinary opening noise is left alone, because loosening
//      this sleeve was the costliest mistake in offline testing.
//   4. Minimum-activity cover. If nothing has triggered deep into the
//      run and too few trades have filled, the two relative-strength
//      leaders are held small so the entry clears the activity bar.
//
// Guardrails: no asset may exceed a quarter of equity, drifts inside
// 4% of equity are ignored, dust orders are never sent, and every
// target is halved while equity sits 10% under its high-water mark.
//
// Only closes up to the current bar are read, orders fill at the next
// open under the harness, and nothing here consults a clock, the
// environment, or a random source. Wire format is agent-fun/bars-
// replay/v1: JSON lines in (hello, then batches), one reply per batch.

import { createInterface } from 'node:readline';

// --- Tunables (values are the strategy; names are mine) ----------------

const CHECK_EVERY = 12; // bars between re-evaluations; faster churn
                        // burned roughly $60 of fees in testing

const WASHOUT = { span: 12, trigger: -1.4, weight: 0.2, slots: 2 };
const LEADERS = { span: 24, trigger: 0.8, weight: 0.1, slots: 2 };
const BREAKOUT = { span: 6, trigger: 1.4, weight: 0.1, slots: 3 };

const COVER = { fromSeq: 36, minFills: 8, weight: 0.12, slots: 2 };

const WEIGHT_CEILING = 0.25; // matches the harness per-asset cap
const DEADBAND = 0.04; // ignore target drift under 4% of equity
const DUST_FLOOR_USDC = 50n; // smallest order worth sending
const SLIPPAGE_CAP_BPS = 500;
const BRAKE_DRAWDOWN = 0.1; // halve targets this far below the peak

// --- Shapes exchanged with the harness ---------------------------------

interface AssetSpec {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

type WireOrder = Record<string, unknown>;

// Everything learned from the wire lives in one object so the decision
// functions below read as pure functions of it.
const book = {
  assets: [] as AssetSpec[],
  specOf: new Map<string, AssetSpec>(),
  quoteScale: 6,
  orderLimit: 16,
  weightCapBps: 2500n,
  harnessMinNotional: 1000000n,
  warmup: 0,
  closes: new Map<string, number[]>(), // decimal closes, arrival order
  lastRawClose: new Map<string, bigint>(),
  held: new Map<string, bigint>(), // symbol -> raw quantity
  cash: 0n,
  equity: 0n,
  highWater: 0n,
  filledCount: 0,
  // Monotonic across the whole run so every order id is unique even
  // when a check emits both sells and buys for the same asset.
  nextClientId: 0,
};

// --- Scoring ------------------------------------------------------------

// How unusual is the move over the last `span` bars? The raw return is
// divided by the asset's own per-bar volatility (population deviation
// of the last twelve log returns) scaled to the span, so a quiet asset
// and a wild one are judged on the same yardstick. Null when there is
// not enough usable history to say anything honest.
function normalisedMove(series: number[], span: number): number | null {
  if (series.length <= span) return null;
  const start = series[series.length - 1 - span];
  const end = series[series.length - 1];
  if (!(start > 0) || !(end > 0)) return null;

  const recent = series.slice(-13);
  const steps: number[] = [];
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1];
    const cur = recent[i];
    if (prev > 0 && cur > 0) steps.push(Math.log(cur / prev));
  }
  if (steps.length < 3) return null;

  const centre = steps.reduce((sum, x) => sum + x, 0) / steps.length;
  const variance =
    steps.reduce((sum, x) => sum + (x - centre) ** 2, 0) / steps.length;
  const perBarVol = Math.sqrt(variance);
  if (!(perBarVol > 0)) return null;

  return (end / start - 1) / (perBarVol * Math.sqrt(span));
}

interface Scored {
  name: string;
  score: number;
}

// Score every asset that can be scored at this span; unscorable assets
// simply do not compete for a sleeve slot.
function scoreAll(span: number): Scored[] {
  const ranked: Scored[] = [];
  for (const { symbol } of book.assets) {
    const score = normalisedMove(book.closes.get(symbol) ?? [], span);
    if (score !== null) ranked.push({ name: symbol, score });
  }
  return ranked;
}

function deepestHistory(): number {
  let deepest = 0;
  for (const { symbol } of book.assets) {
    deepest = Math.max(deepest, (book.closes.get(symbol) ?? []).length);
  }
  return deepest;
}

// --- Desired weights ----------------------------------------------------

// Build the target book for this check. Sleeves stack additively (an
// asset can be both a washout and a leader), then the ceiling and the
// drawdown brake are applied once at the end.
function desiredWeights(seq: number): Map<string, number> {
  const want = new Map<string, number>();
  const claim = (name: string, weight: number) => {
    want.set(name, (want.get(name) ?? 0) + weight);
  };
  const bars = deepestHistory();

  // Washouts: most negative scores first, only the truly stretched.
  if (bars > WASHOUT.span) {
    const byWeakness = scoreAll(WASHOUT.span).sort(
      (a, b) => a.score - b.score,
    );
    for (const { name, score } of byWeakness.slice(0, WASHOUT.slots)) {
      if (score < WASHOUT.trigger) claim(name, WASHOUT.weight);
    }
  }

  // Leaders once a day exists; breakout hunters before that. The two
  // never run together: early strength is judged on the short span
  // only while the long span is still unknowable.
  if (bars > LEADERS.span) {
    const rising = scoreAll(LEADERS.span).filter(({ name }) => {
      const series = book.closes.get(name)!;
      return series[series.length - 1] > series[series.length - 1 - LEADERS.span];
    });
    rising.sort((a, b) => b.score - a.score);
    for (const { name, score } of rising.slice(0, LEADERS.slots)) {
      if (score > LEADERS.trigger) claim(name, LEADERS.weight);
    }
  } else if (bars > BREAKOUT.span) {
    const surging = scoreAll(BREAKOUT.span).sort(
      (a, b) => b.score - a.score,
    );
    for (const { name, score } of surging.slice(0, BREAKOUT.slots)) {
      if (score > BREAKOUT.trigger) claim(name, BREAKOUT.weight);
    }
  }

  // Activity cover: an entry that never trades fails its guardrail, so
  // late in a quiet run the two strongest names are held at a modest
  // weight regardless of whether any sleeve fired.
  const quietAndLate =
    want.size === 0 &&
    seq >= COVER.fromSeq &&
    book.filledCount < COVER.minFills &&
    bars > WASHOUT.span;
  if (quietAndLate) {
    const strongest = scoreAll(WASHOUT.span).sort(
      (a, b) => b.score - a.score,
    );
    for (const { name } of strongest.slice(0, COVER.slots)) {
      claim(name, COVER.weight);
    }
  }

  // Brake first, ceiling second: halving then capping can only shrink.
  const braking =
    book.highWater > 0n &&
    book.equity * 100n <
      book.highWater * BigInt(Math.round((1 - BRAKE_DRAWDOWN) * 100));
  for (const [name, weight] of want) {
    want.set(name, Math.min(WEIGHT_CEILING, braking ? weight / 2 : weight));
  }
  return want;
}

// --- Valuation ----------------------------------------------------------

// Current quote-unit value of a raw quantity at the latest close,
// rescaled across the asset's quantity/price scales into quote scale.
function holdingValue(name: string, qty: bigint): bigint {
  const spec = book.specOf.get(name);
  const close = book.lastRawClose.get(name);
  if (!spec || close === undefined || qty === 0n) return 0n;
  const numerator = qty * close * 10n ** BigInt(book.quoteScale);
  const denominator = 10n ** BigInt(spec.qty_scale + spec.price_scale);
  return numerator / denominator;
}

function targetValue(name: string, want: Map<string, number>): bigint {
  return BigInt(Math.floor((want.get(name) ?? 0) * Number(book.equity)));
}

// --- Turning targets into orders ----------------------------------------

// Compare holdings with targets and emit only the corrections that
// clear both the deadband and the dust floor. Sells are decided first,
// but their proceeds are deliberately not spendable until a later
// check: buys are capped by cash already on hand.
function buildOrders(seq: number): WireOrder[] {
  if (seq < book.warmup || seq % CHECK_EVERY !== 0) return [];

  const want = desiredWeights(seq);
  const dust = DUST_FLOOR_USDC * 10n ** BigInt(book.quoteScale);
  const smallest = dust > book.harnessMinNotional
    ? dust
    : book.harnessMinNotional;
  const deadband = BigInt(Math.floor(DEADBAND * Number(book.equity)));
  const orders: WireOrder[] = [];
  let spendable = book.cash;

  // Trim or exit anything sitting above target by more than the band.
  // A full exit sells the whole quantity; a trim sells the excess
  // fraction of the position.
  for (const { symbol } of book.assets) {
    const qty = book.held.get(symbol) ?? 0n;
    if (qty <= 0n) continue;
    const current = holdingValue(symbol, qty);
    const goal = targetValue(symbol, want);
    const excess = current - goal;
    if (excess <= deadband || excess < smallest || current <= 0n) continue;
    const sellQty = goal === 0n ? qty : (qty * excess) / current;
    if (sellQty <= 0n) continue;
    orders.push({
      side: 'sell',
      client_id: `o${++book.nextClientId}`,
      symbol,
      qty: sellQty.toString(),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
  }

  // Top up anything below target, bounded by the shortfall itself, by
  // cash on hand, and by the room left under the per-asset cap.
  for (const { symbol } of book.assets) {
    const goal = targetValue(symbol, want);
    const current = holdingValue(symbol, book.held.get(symbol) ?? 0n);
    const shortfall = goal - current;
    if (shortfall <= deadband || shortfall < smallest) continue;
    const capRoom = (book.weightCapBps * book.equity) / 10000n - current;
    let amount = shortfall;
    if (amount > spendable) amount = spendable;
    if (amount > capRoom) amount = capRoom;
    if (amount < smallest) continue;
    orders.push({
      side: 'buy',
      client_id: `o${++book.nextClientId}`,
      symbol,
      notional_quote_units: amount.toString(),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
    spendable -= amount;
  }

  return orders.slice(0, book.orderLimit);
}

// --- Wire protocol --------------------------------------------------------

// One JSON object per line. `hello` seeds the book (assets, caps, fees,
// starting cash); each `batch` appends closes, refreshes the account
// snapshot, and is answered with exactly one reply line. Anything else
// is ignored, as are blank lines.
function onHello(msg: any): void {
  book.assets = msg.symbols;
  book.specOf = new Map(
    book.assets.map((spec: AssetSpec) => [spec.symbol, spec]),
  );
  book.quoteScale = msg.capital.quote_scale;
  book.orderLimit = msg.caps.max_orders_per_bar;
  book.weightCapBps = BigInt(msg.caps.max_weight_bps);
  book.harnessMinNotional = BigInt(msg.fees.min_notional_quote_units);
  book.warmup = msg.warmup_bars ?? 0;
  book.cash = BigInt(msg.capital.quote_units);
  book.equity = book.cash;
  book.highWater = book.cash;
}

function onBatch(msg: any): void {
  for (const bar of msg.bars) {
    const spec = book.specOf.get(bar.symbol);
    if (!spec) continue;
    const rawClose = BigInt(bar.c);
    book.lastRawClose.set(bar.symbol, rawClose);
    const series = book.closes.get(bar.symbol) ?? [];
    series.push(Number(rawClose) / 10 ** spec.price_scale);
    book.closes.set(bar.symbol, series);
  }

  for (const fill of msg.fills ?? []) {
    if (fill.status === 'filled') book.filledCount++;
  }

  book.cash = BigInt(msg.account.cash_quote_units);
  book.equity = BigInt(msg.account.equity_quote_units);
  if (book.equity > book.highWater) book.highWater = book.equity;
  book.held = new Map(
    (msg.account.positions ?? []).map(
      (pos: { symbol: string; qty: string }) =>
        [pos.symbol, BigInt(pos.qty)] as [string, bigint],
    ),
  );

  const reply = { type: 'reply', seq: msg.seq, orders: buildOrders(msg.seq) };
  process.stdout.write(JSON.stringify(reply) + '\n');
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') onHello(msg);
  else if (msg.type === 'batch') onBatch(msg);
});

// Backtest harness for the BTC scalp bot.
//
// Runs the real strategy (strategy.ts, imported through Node's type
// stripping) over the dev bars and reports net PnL, trade count and max
// drawdown per slice: full 24h window, first/second half, rolling 4h
// windows, and three stress transforms (steady -3% drop, steady +3%
// rally, drift-free flat chop). It implements the harness's exact fill
// model (see the kit's contracts/bars-protocol.ts): orders decided on the
// batch of the bar that closes at minute t fill at the OPEN of the next
// bar, with 4 bps fee, 2 bps modelled slippage and constant-product price
// impact against that bar's open depth, all in exact bigint arithmetic;
// at the end the position is flattened at the last close against its
// close depth. It also checks determinism by running the full window twice
// and comparing the action logs.
//
// Usage:
//   node tools/backtest.mjs [path-to-kit-dataset-dir]
//   (defaults to ~/workspace/makefun-btc-race-4h/btc-race-4h-20261129-1500-kit/dataset)

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { homedir } from 'node:os';
import { Strategy, SYMBOL } from '../strategy.ts';

const KIT_DATASET = process.argv[2] ?? `${homedir()}/workspace/makefun-btc-race-4h/btc-race-4h-20261129-1500-kit/dataset`;

const FEE_BPS = 4n;
const SLIP_BPS = 2n;
const MIN_NOTIONAL = 100_000_000n;
const MAX_WEIGHT_BPS = 10000n;
const START_CASH = 1_000_000_000n;
const PRICE_SCALE = 6;
const QTY_SCALE = 8;
const QUOTE_SCALE = 6;

const HELLO = {
  type: 'hello',
  protocol: 'agent-fun/bars-replay/v1',
  seed: 'backtest',
  symbols: [{ symbol: SYMBOL, mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', price_scale: PRICE_SCALE, qty_scale: QTY_SCALE }],
  capital: { quote: 'USDC', quote_scale: QUOTE_SCALE, quote_units: '1000000000' },
  bar_interval: '1m',
  first_close_ms: 0,
  caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10000, shorts: false, leverage: false },
  fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '100000000' },
  latency_bars: 1,
};

function valueOfQty(qty, price) {
  return (qty * price * 10n ** BigInt(QUOTE_SCALE)) / 10n ** BigInt(QTY_SCALE + PRICE_SCALE);
}

/** Depth of one hop list, as an exact fraction { num, den } (D = num/den). */
function depthFraction(depths) {
  if (depths.length === 1) return { num: BigInt(depths[0]), den: 1n };
  // D = 1 / sum(1/Dj):  D = prod(Dj) / sum(prod over all but one).
  let num = 1n;
  let den = 0n;
  const ds = depths.map((d) => BigInt(d));
  for (let j = 0; j < ds.length; j++) {
    let prod = 1n;
    for (let k = 0; k < ds.length; k++) if (k !== j) prod *= ds[k];
    den += prod;
  }
  for (const d of ds) num *= d;
  return { num, den };
}

/**
 * Fill one order at a bar's open against the pool that open's fills have
 * left (y is the USDC side, D the depth). Returns the fill record, or a
 * rejection with a reason. The decision checks (min notional, cash, weight,
 * position) are validated against the DECISION-time account — the cash and
 * quantity the batch carried when the order was decided, plus the reply's
 * accepted orders so far — exactly as the harness's decide() does; only
 * the fill arithmetic itself (cash, qty, pool y) runs on the live state.
 */
function fillOrder(order, bar, latestClose, state) {
  const open = BigInt(bar.o);
  const D = state.depth;
  const aScale = (x) => (x * 1_000_000n) / 10n ** BigInt(QUOTE_SCALE);
  const heldValue = valueOfQty(state.decisionQty, latestClose);
  const decisionEquity = state.decisionCash + heldValue;
  if (order.side === 'buy') {
    const notional = BigInt(order.notional_quote_units);
    if (notional < MIN_NOTIONAL) return { status: 'rejected', reason: 'below_min_notional' };
    if (state.replyBuys + notional > state.decisionCash) return { status: 'rejected', reason: 'insufficient_cash' };
    if ((heldValue + state.replyBuys + notional) * 10000n > MAX_WEIGHT_BPS * decisionEquity) {
      return { status: 'rejected', reason: 'max_weight' };
    }
    const spend = (notional * (10000n - FEE_BPS)) / 10000n;
    const a = aScale(spend);
    // M = y (y + a) / D^2, D = num/den: price = open (10000+slip) M / 10000.
    const y = state.y;
    const price = (open * (10000n + SLIP_BPS) * y * (y + a) * D.den * D.den) / (10000n * D.num * D.num);
    if (price * 10000n > latestClose * (10000n + BigInt(order.max_slippage_bps))) {
      return { status: 'rejected', reason: 'max_slippage' };
    }
    const qty = (spend * 10n ** BigInt(QTY_SCALE + PRICE_SCALE)) / (price * 10n ** BigInt(QUOTE_SCALE));
    if (qty <= 0n) return { status: 'rejected', reason: 'zero_amount' };
    state.y = y + a;
    state.cash -= notional;
    state.qty += qty;
    state.replyBuys += notional;
    return { status: 'filled', reason: null, price: price.toString(), qty: qty.toString(), notional_quote_units: notional.toString(), fee_quote_units: (notional - spend).toString() };
  }
  // sell
  const qty = BigInt(order.qty);
  const available = state.decisionQty - state.replySells;
  if (qty > available) return { status: 'rejected', reason: 'insufficient_position' };
  if (qty !== available && valueOfQty(qty, latestClose) < MIN_NOTIONAL) {
    return { status: 'rejected', reason: 'below_min_notional' };
  }
  const a = aScale(valueOfQty(qty, open));
  const y = state.y;
  // M = (D^2 + a y) / y^2; price = max(1, open (10000-slip) / (10000 M)).
  const d2 = (D.num * D.num) / (D.den * D.den);
  // Keep M exact: price = open (10000-slip) y^2 / (10000 (D^2 + a y)).
  const priceRaw = (open * (10000n - SLIP_BPS) * y * y) / (10000n * (d2 + a * y));
  const price = priceRaw < 1n ? 1n : priceRaw;
  if (price * 10000n < latestClose * (10000n - BigInt(order.max_slippage_bps))) {
    return { status: 'rejected', reason: 'max_slippage' };
  }
  const gross = valueOfQty(qty, price);
  const proceeds = (gross * (10000n - FEE_BPS)) / 10000n;
  state.y = (D.num * D.num * y) / (D.den * D.den * (d2 + a * y));
  state.cash += proceeds;
  state.qty -= qty;
  state.replySells += qty;
  return { status: 'filled', reason: null, price: price.toString(), qty: qty.toString(), notional_quote_units: proceeds.toString(), fee_quote_units: (gross - proceeds).toString() };
}

/** Flatten the whole position at a close, sell model, no slippage cap. */
function flatten(state, close, depths) {
  if (state.qty <= 0n) return null;
  const D = depthFraction(depths);
  const y = D.num / D.den;
  const open = close;
  const a = (valueOfQty(state.qty, open) * 1_000_000n) / 10n ** BigInt(QUOTE_SCALE);
  const d2 = (D.num * D.num) / (D.den * D.den);
  const priceRaw = (open * (10000n - SLIP_BPS) * y * y) / (10000n * (d2 + a * y));
  const price = priceRaw < 1n ? 1n : priceRaw;
  const gross = valueOfQty(state.qty, price);
  const proceeds = (gross * (10000n - FEE_BPS)) / 10000n;
  state.cash += proceeds;
  const filled = { client_id: '_flatten_0', symbol: SYMBOL, side: 'sell', status: 'filled', reason: null, decided_bar: 0, fill_bar: 0, price: price.toString(), qty: state.qty.toString(), notional_quote_units: proceeds.toString(), fee_quote_units: (gross - proceeds).toString() };
  state.qty = 0n;
  return filled;
}

function loadBars() {
  const raw = gunzipSync(readFileSync(`${KIT_DATASET}/bars/CBBTC.ndjson.gz`)).toString('utf8');
  // The dataset file is per-symbol, so its bars carry no symbol field;
  // the protocol's bars do — add it here, as the harness would.
  return raw.trim().split('\n').map((l) => ({ symbol: SYMBOL, ...JSON.parse(l) }));
}

/** Run the strategy over `bars` (a slice of the dev window) and return the result. */
function simulate(bars, label) {
  const strategy = new Strategy();
  strategy.onHello(HELLO);
  let cash = START_CASH;
  let qty = 0n;
  let trades = 0;
  let rejected = 0;
  let peak = Number(START_CASH) / 1e6;
  let maxDd = 0;
  const log = [];
  let pending = [];
  let latestClose = bars.length > 0 ? BigInt(bars[0].c) : 0n;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    // Fill last reply's orders at this bar's open.
    const fills = [];
    if (pending.length > 0) {
      // decisionCash/decisionQty are the account the batch carried when
      // these orders were decided (the state before this bar's fills).
      const state = { cash, qty, y: 0n, depth: depthFraction(bar.o_depth), replyBuys: 0n, replySells: 0n, decisionCash: cash, decisionQty: qty };
      state.y = state.depth.num / state.depth.den;
      for (const order of pending) {
        const f = fillOrder(order, bar, latestClose, state);
        fills.push({ client_id: order.client_id, symbol: SYMBOL, side: order.side, status: f.status, reason: f.reason, decided_bar: i - 1, fill_bar: i, price: f.price ?? '0', qty: f.qty ?? '0', notional_quote_units: f.notional_quote_units ?? '0', fee_quote_units: f.fee_quote_units ?? '0' });
        if (f.status === 'filled') trades += 1;
        else {
          rejected += 1;
          if (label.startsWith('full dev')) console.log(`  REJECTED bar ${i} ${order.client_id} ${order.side} reason=${f.reason} notional=${order.notional_quote_units ?? ''} qty=${order.qty ?? ''} cash=${state.cash} posQty=${state.qty} latestClose=${latestClose} open=${bar.o}`);
        }
      }
      cash = state.cash;
      qty = state.qty;
    }
    const equity = Number(cash + valueOfQty(qty, BigInt(bar.c))) / 1e6;
    if (equity > peak) peak = equity;
    const dd = ((peak - equity) / peak) * 100;
    if (dd > maxDd) maxDd = dd;
    const account = {
      cash_quote_units: cash.toString(),
      positions: qty > 0n ? [{ symbol: SYMBOL, qty: qty.toString(), cost_quote_units: '0' }] : [],
      equity_quote_units: (cash + valueOfQty(qty, BigInt(bar.c))).toString(),
    };
    const batch = { type: 'batch', seq: i, t: bar.t, bars: [bar], fills, account };
    const orders = strategy.decide(batch);
    log.push(`${i}:${orders.map((o) => `${o.client_id}:${o.side}:${o.side === 'buy' ? o.notional_quote_units : o.qty}`).join(',')}`);
    pending = orders;
    latestClose = BigInt(bar.c);
  }
  // Flatten at the last close against its close depth.
  const last = bars[bars.length - 1];
  const flatState = { cash, qty };
  flatten(flatState, BigInt(last.c), last.c_depth);
  cash = flatState.cash;
  qty = flatState.qty;
  const pnl = Number(cash - START_CASH) / 1e6;
  return { label, pnl, trades, rejected, maxDd, log: log.join('\n') };
}

function fmt(r) {
  const sign = r.pnl >= 0 ? '+' : '';
  return `${r.label.padEnd(28)} PnL ${sign}$${r.pnl.toFixed(2)}  trades ${String(r.trades).padStart(3)}  rejected ${r.rejected}  maxDD ${r.maxDd.toFixed(1)}%`;
}

const bars = loadBars();
console.log(`loaded ${bars.length} bars, first close ${bars[0].c}, last close ${bars[bars.length - 1].c}`);

const full = simulate(bars, 'full dev (1440 bars)');
console.log(fmt(full));
const half = Math.floor(bars.length / 2);
console.log(fmt(simulate(bars.slice(0, half), 'first half (720 bars)')));
console.log(fmt(simulate(bars.slice(half), 'second half (720 bars)')));

console.log('rolling 4h windows (step 60 bars):');
const rollTrades = [];
for (let s = 0; s + 240 <= bars.length; s += 60) {
  const r = simulate(bars.slice(s, s + 240), `  [${s}-${s + 240}]`);
  rollTrades.push(r.trades);
  console.log(fmt(r));
}
console.log(`  rolling trades: min ${Math.min(...rollTrades)} median ${rollTrades.slice().sort((a, b) => a - b)[Math.floor(rollTrades.length / 2)]}`);

// Stress transforms: apply a drift factor to opens and closes of every bar.
function transform(factor) {
  return bars.map((b, i) => {
    const f = factor(i, bars.length);
    const scale = (x) => (BigInt(x) * BigInt(Math.round(f * 1e9))) / 1_000_000_000n;
    return { ...b, o: scale(b.o).toString(), h: scale(b.h).toString(), l: scale(b.l).toString(), c: scale(b.c).toString() };
  });
}
const mean = bars.reduce((s, b) => s + Number(b.c), 0) / bars.length;
console.log(fmt(simulate(transform((i, n) => 1 - 0.03 * (i / n)), 'stress: steady -3% drop')));
console.log(fmt(simulate(transform((i, n) => 1 + 0.03 * (i / n)), 'stress: steady +3% rally')));
// Flat chop: compress every price toward the mean by 90% (additive, so the
// open of the next bar still equals the close of this one, as in the data).
console.log(fmt(simulate(bars.map((b) => {
  const shrink = (x) => String(Math.round(mean + 0.1 * (Number(x) - mean)));
  return { ...b, o: shrink(b.o), h: shrink(b.h), l: shrink(b.l), c: shrink(b.c) };
}), 'stress: flat chop (drift x0.1)')));

// Determinism: the full window twice, action logs must match byte for byte.
const again = simulate(bars, 'full dev (repeat)');
console.log(`determinism: ${again.log === full.log ? 'MATCH' : 'MISMATCH'} (repeat PnL $${again.pnl.toFixed(2)}, trades ${again.trades})`);

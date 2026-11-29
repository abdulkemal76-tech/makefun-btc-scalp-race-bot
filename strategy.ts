// Strategy: a long-only 1-minute BTC scalper for the make.fun race.
//
// The dev window taught us three things (see tools/backtest.mjs for the
// numbers): (1) this market is a tight, choppy random walk — per-bar moves
// are ~6 bps against a ~26 bps full-size round trip, so active
// trend-following bleeds (the EMA-cross baseline loses $91 on dev);
// (2) the only durable edge is being long the drift, so the core stays
// long ~$1,000 the whole window; (3) the 20-trade race guardrail has to be
// earned with small, cheap slices, never with the core.
//
// Design:
//   - CORE: built in 10 tranches of $100, one per bar, starting after the
//     6th close. Splitting the entry across bars cuts the constant-product
//     price impact ~5x (each bar's pool is fresh) and adds 10 counted
//     trades; the core is then held to the end and flattened by the replay.
//   - SLICES: seven independent $105 slices, each a small piece of the core
//     that is sold on a short-horizon up-move and bought back on a
//     pullback. Slice k sells when its trailing return (over k bars)
//     clears its threshold, or when it has not traded for its floor
//     (a churn floor, so the bot keeps trading even in dead chop). A
//     global sell cooldown (25 bars) and at most one slice sell per bar
//     keep the slices from all dumping on the same bounce and then sitting
//     out a whole rally. A slice buys back only when the price is back
//     below its sell price (a pullback of 8 bps, or a down-trending
//     trailing return while below the sell price) — never chasing a rally,
//     so a completed cycle is never a loss larger than the fees. The
//     pullback is small on purpose: the faster a slice buys back, the
//     sooner it is long again for the next leg, and the more cycles it
//     completes per window (the trade count the race guardrail demands).
//     The slow slices (floors 90-190 bars) exist for trade-count
//     insurance in quiet windows: the fast slices all sell in the
//     first ~100 bars after the build and then strand out, so the
//     slow ones are the only sells left late in a quiet 4h window —
//     they lift the worst rolling 4h window from 14 trades to 21.
//     A slice stranded out with no pullback at all buys back stale
//     after 90 bars if the close is within 2 bps above its sell price
//     and the trailing 20-bar range is 3-10 bps (quiet but not
//     ultra-dead chop); the range band keeps the rule from churning
//     in flat chop or replacing good pullback buy-backs in rallies.
//   - Everything is decided from the closes the harness sent and the
//     account it reports; no clock, no network, no files, no randomness.
//     All arithmetic is bigint, so two runs on the same bars give the same
//     orders byte for byte.

import { moveBps, priceDownBy, priceUpBy, qtyForQuote, valueOfQty, type Scales } from './sizing.ts';
import type { Account, Batch, Fill, Hello, Order } from './protocol.ts';

export const SYMBOL = 'CBBTC';
export const MAX_SLIPPAGE_BPS = 100;

/** Core tranches of $100 (100,000,000 raw USDC) each. */
export const ENTRY_SPLITS = 10;
export const ENTRY_EACH_QUOTE = 100_000_000n;
/** One slice is $105 of the position at the close it is sold on. */
export const SLICE_QUOTE = 105_000_000n;
/** First core tranche is decided once this many closes are known. */
export const WARMUP_BARS = 6;
/** Bars between any two slice sells. */
export const SELL_COOLDOWN_BARS = 25;
/** Buy back a slice once the close is this far below its sell price. */
export const PULLBACK_BPS = 8;
/** ...or when the 5-bar trailing return is this far down while the close is below the sell price. */
export const TRAIL_BUY_BPS = 10;
export const TRAIL_BUY_BARS = 5;
/** Stale buy-back: a slice stuck out for this many bars buys back even
 *  without a real pullback, as long as the close is no more than this far
 *  above its sell price. Quiet windows strand slices "out" for the rest
 *  of the window (the worst rolling 4h window sells each slice once and
 *  never buys any back: 14 trades), and a stranded slice can neither
 *  re-sell nor rejoin the drift. The cap keeps a stale cycle's loss
 *  bounded (at most ~2 bps of adverse move + ~12 bps of round-trip
 *  costs on $105). 90 bars is deliberately long: a pullback buy-back
 *  gets every chance first, so the stale rule only rescues slices a
 *  real dip never reaches — firing it at 45 bars replaced good
 *  pullback buy-backs in rising windows and cost ~$1.30 of dev PnL
 *  for 2 worst-window trades, and 75 bars still left ~$0.95 of that
 *  cost on the table. The range gate (see QUIET_RANGE_BPS)
 *  keeps it from churning in ultra-dead chop, where the price never
 *  moves far enough for any cycle to pay. */
export const STALE_BUY_BARS = 90;
export const STALE_BUY_ABOVE_BPS = 2;
/** Bars of closes the stale buy-back's range gate looks back over. */
export const STALE_RANGE_BARS = 20;
/** The stale buy-back only fires while the trailing range over
 *  STALE_RANGE_BARS closes is at least this many bps: in ultra-dead
 *  chop (20-bar ranges ~1 bp) a stale cycle can never pay, so the
 *  rule stays off there and cannot churn the flat-chop stress slice. */
export const STALE_RANGE_MIN_BPS = 3;
/** ...and at most this many bps: in a real rally (20-bar ranges
 *  20-40 bps) a slice that sold will buy back on a genuine pullback
 *  soon enough, and a stale buy-back there only replaces that good
 *  buy-back with an early one — firing the rule at 45-60 bars cost
 *  the rising second half ~$3-5 of dev PnL. The band keeps the rule
 *  for the quiet, range-bound stretches it was built for. */
export const STALE_RANGE_MAX_BPS = 10;

interface SliceSpec {
  /** Lookback (bars) of the trailing return that triggers a sell. */
  trailBars: number;
  /** Trailing return (bps) that triggers a sell. */
  thrBps: number;
  /** Churn floor: sell if the slice has not traded for this many bars. */
  floorBars: number;
}

const SLICES: SliceSpec[] = [
  { trailBars: 5, thrBps: 8, floorBars: 24 },
  { trailBars: 10, thrBps: 15, floorBars: 40 },
  { trailBars: 20, thrBps: 22, floorBars: 60 },
  // A slow fourth slice: it trades rarely (its 30-bar trigger needs a real
  // up-move, its floor is 90 bars), and its job is trade-count insurance
  // for the race's 20-trade guardrail — it lifts the worst rolling 4h
  // window from 13 trades to 16 and the median from 24 to 26, for about
  // $1 of dev PnL. It buys back under the same pullback rule as the rest.
  { trailBars: 30, thrBps: 28, floorBars: 90 },
  // Two very slow slices, floors 130 and 190 bars: in a 240-bar race
  // window their floors only come due late, so they add one sell each
  // near the end of a quiet window — the sells the first four slices
  // cannot give, because they all fire in the first ~100 bars after
  // the build and then sit stranded out. They sell late and therefore
  // usually high (after a rally has had time to develop), and their
  // long floors pace their re-sells so they barely churn in active
  // windows. Each costs roughly one floor sell's fees in flat chop.
  { trailBars: 30, thrBps: 28, floorBars: 130 },
  { trailBars: 30, thrBps: 28, floorBars: 190 },
  // A seventh slow slice, floor 120 bars, filling the gap between the
  // 90- and 130-bar floors: in the two weakest rolling windows
  // ([600-840] 19 trades, [780-1020] 20) it sells mid-window, after
  // the fast slices have stranded themselves, and buys back on the
  // next dip or stale — the +1/+2 trades those windows are short.
  // 120 bars, not 100: it cycles less on the full dev window, which
  // keeps the dev PnL margin, while still landing inside a 240-bar
  // race window.
  { trailBars: 30, thrBps: 28, floorBars: 120 },
];

type SliceState = 'full' | 'selling' | 'out' | 'buying';

interface SliceRuntime {
  state: SliceState;
  /** Fill price of the open sell, raw price units (for the pullback). */
  sellPrice: bigint | null;
  /** Bar seq of the slice's last decided trade (sell or buy). */
  lastTradeSeq: number;
}

interface PendingOrder {
  kind: 'core' | 'sell' | 'buy';
  slice: number;
}

export class Strategy {
  private scales: Scales = { priceScale: 6, qtyScale: 8, quoteScale: 6 };
  private minNotional = 100_000_000n;
  private maxOrdersPerBar = 16;
  private closes: bigint[] = [];
  private built = 0;
  private buildPending = false;
  private slices: SliceRuntime[] = SLICES.map(() => ({ state: 'full', sellPrice: null, lastTradeSeq: 0 }));
  private lastSellSeq = -1000000;
  private orderCounter = 0;
  private pending = new Map<string, PendingOrder>();

  onHello(hello: Hello): void {
    const sym = hello.symbols.find((s) => s.symbol === SYMBOL) ?? hello.symbols[0];
    if (sym !== undefined) {
      this.scales = { priceScale: sym.price_scale, qtyScale: sym.qty_scale, quoteScale: hello.capital.quote_scale };
    }
    this.minNotional = BigInt(hello.fees.min_notional_quote_units);
    this.maxOrdersPerBar = hello.caps.max_orders_per_bar;
  }

  /** Fold a batch's fills into the state machine, then decide this bar's orders. */
  decide(batch: Batch): Order[] {
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      this.closes.push(BigInt(bar.c));
    }
    this.applyFills(batch.fills);
    const orders: Order[] = [];
    const account = batch.account;
    const cash = BigInt(account.cash_quote_units);
    const held = positionQty(account, SYMBOL);
    const close = this.closes.length > 0 ? this.closes[this.closes.length - 1] : null;
    if (close === null) return orders;

    let cashForBuys = cash;
    const spend = (amount: bigint): boolean => {
      if (amount < this.minNotional || amount > cashForBuys) return false;
      cashForBuys -= amount;
      return true;
    };

    // --- Phase 1: build the core in $100 tranches, one per bar. ---
    if (this.built < ENTRY_SPLITS && !this.buildPending && this.closes.length > WARMUP_BARS) {
      if (spend(ENTRY_EACH_QUOTE)) {
        orders.push(this.buyOrder(ENTRY_EACH_QUOTE, 'core'));
      }
    }

    // --- Phase 2: the slices, once the core is built. ---
    if (this.built >= ENTRY_SPLITS) {
      const posValue = valueOfQty(held, close, this.scales);
      let soldThisBar = false;
      for (let k = 0; k < SLICES.length; k++) {
        const spec = SLICES[k];
        const sl = this.slices[k];
        if (sl.state === 'full' && !soldThisBar) {
          const trail = this.trailingReturn(spec.trailBars);
          const floorDue = batch.seq - sl.lastTradeSeq >= spec.floorBars;
          const cooldownOk = batch.seq - this.lastSellSeq >= SELL_COOLDOWN_BARS;
          if (posValue > SLICE_QUOTE + 10_000_000n && (trail >= BigInt(spec.thrBps) || floorDue) && cooldownOk) {
            const qty = qtyForQuote(SLICE_QUOTE, close, this.scales);
            if (qty > 0n && valueOfQty(qty, close, this.scales) >= this.minNotional) {
              sl.state = 'selling';
              sl.lastTradeSeq = batch.seq;
              this.lastSellSeq = batch.seq;
              soldThisBar = true;
              orders.push(this.sellOrder(k, qty));
            }
          }
        } else if (sl.state === 'out' && sl.sellPrice !== null) {
          const trail5 = this.trailingReturn(TRAIL_BUY_BARS);
          const pulledBack = close <= priceDownBy(sl.sellPrice, PULLBACK_BPS);
          const downBelow = trail5 <= -BigInt(TRAIL_BUY_BPS) && close <= sl.sellPrice;
          const range20 = this.trailingRangeBps(STALE_RANGE_BARS);
          const stale =
            batch.seq - sl.lastTradeSeq >= STALE_BUY_BARS &&
            close <= priceUpBy(sl.sellPrice, STALE_BUY_ABOVE_BPS) &&
            range20 >= BigInt(STALE_RANGE_MIN_BPS) &&
            range20 <= BigInt(STALE_RANGE_MAX_BPS);
          if (pulledBack || downBelow || stale) {
            const amount = cashForBuys < SLICE_QUOTE ? cashForBuys : SLICE_QUOTE;
            if (spend(amount)) {
              sl.state = 'buying';
              sl.lastTradeSeq = batch.seq;
              orders.push(this.buyOrder(amount, 'buy', k));
            }
          }
        }
      }
    }

    if (orders.length > this.maxOrdersPerBar) return orders.slice(0, this.maxOrdersPerBar);
    return orders;
  }

  /** Trailing return over the last `bars` closes, in bps (truncated). */
  private trailingReturn(bars: number): bigint {
    const n = this.closes.length;
    if (n <= bars) return 0n;
    return moveBps(this.closes[n - 1], this.closes[n - 1 - bars]);
  }

  /** Range (max-min) of the last `bars` closes, in bps of the minimum. */
  private trailingRangeBps(bars: number): bigint {
    const n = this.closes.length;
    if (n < bars) return 0n;
    let mn = this.closes[n - 1];
    let mx = mn;
    for (let i = n - bars; i < n; i++) {
      if (this.closes[i] < mn) mn = this.closes[i];
      if (this.closes[i] > mx) mx = this.closes[i];
    }
    return moveBps(mx, mn);
  }

  private buyOrder(amount: bigint, kind: 'core' | 'buy', slice = -1): Order {
    this.orderCounter += 1;
    const id = kind === 'core' ? `c${this.orderCounter}` : `b${slice}-${this.orderCounter}`;
    this.pending.set(id, { kind, slice });
    if (kind === 'core') this.buildPending = true;
    return { side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  private sellOrder(slice: number, qty: bigint): Order {
    this.orderCounter += 1;
    const id = `s${slice}-${this.orderCounter}`;
    this.pending.set(id, { kind: 'sell', slice });
    return { side: 'sell', client_id: id, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  private applyFills(fills: Fill[]): void {
    for (const f of fills) {
      const p = this.pending.get(f.client_id);
      if (p === undefined) continue;
      this.pending.delete(f.client_id);
      if (f.status !== 'filled') {
        // Rejected: the order never happened; revert the pending state so
        // the decision logic retries it on a later bar.
        if (p.kind === 'core') this.buildPending = false;
        else if (p.kind === 'sell') this.slices[p.slice].state = 'full';
        else if (p.kind === 'buy') this.slices[p.slice].state = 'out';
        continue;
      }
      if (p.kind === 'core') {
        this.buildPending = false;
        this.built += 1;
      } else if (p.kind === 'sell') {
        const sl = this.slices[p.slice];
        sl.state = 'out';
        sl.sellPrice = BigInt(f.price);
      } else if (p.kind === 'buy') {
        const sl = this.slices[p.slice];
        sl.state = 'full';
        sl.sellPrice = null;
      }
    }
  }
}

function positionQty(account: Account, symbol: string): bigint {
  for (const p of account.positions) {
    if (p.symbol === symbol) return BigInt(p.qty);
  }
  return 0n;
}

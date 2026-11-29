// Sizing helpers for the BTC scalp bot.
//
// Everything here is exact integer (bigint) math on the protocol's raw
// units, so the bot's orders are deterministic and never drift with floats:
//   - prices are raw units at price_scale (USDC per asset unit),
//   - quantities are raw units at qty_scale (asset units),
//   - quote amounts are raw units at quote_scale (USDC).
// value(qty, price) is the quote value of a quantity at a price, truncated.

export interface Scales {
  priceScale: number;
  qtyScale: number;
  quoteScale: number;
}

/** Quote value (raw quote units) of `qty` asset units at `price`. */
export function valueOfQty(qty: bigint, price: bigint, s: Scales): bigint {
  return (qty * price * 10n ** BigInt(s.quoteScale)) / 10n ** BigInt(s.qtyScale + s.priceScale);
}

/**
 * Asset quantity whose value at `price` is as close as possible to, but not
 * above, `quoteAmount` raw quote units. The caller adds its own safety
 * margin on top of the target when a minimum notional must be cleared.
 */
export function qtyForQuote(quoteAmount: bigint, price: bigint, s: Scales): bigint {
  if (price <= 0n || quoteAmount <= 0n) return 0n;
  return (quoteAmount * 10n ** BigInt(s.qtyScale + s.priceScale)) / (price * 10n ** BigInt(s.quoteScale));
}

/** Basis points of (now - ref) / ref, truncated toward zero, as a bigint. */
export function moveBps(now: bigint, ref: bigint): bigint {
  if (ref <= 0n) return 0n;
  return ((now - ref) * 10000n) / ref;
}

/** True when `now` is at least `bps` basis points above `ref`. */
export function upAtLeast(now: bigint, ref: bigint, bps: number): boolean {
  return moveBps(now, ref) >= BigInt(bps);
}

/** True when `now` is at least `bps` basis points below `ref`. */
export function downAtLeast(now: bigint, ref: bigint, bps: number): boolean {
  return moveBps(now, ref) <= -BigInt(bps);
}

/** `price` moved down by `bps` basis points (truncated), as a price threshold. */
export function priceDownBy(price: bigint, bps: number): bigint {
  return (price * BigInt(10000 - bps)) / 10000n;
}

/** `price` moved up by `bps` basis points (truncated), as a price threshold. */
export function priceUpBy(price: bigint, bps: number): bigint {
  return (price * BigInt(10000 + bps)) / 10000n;
}

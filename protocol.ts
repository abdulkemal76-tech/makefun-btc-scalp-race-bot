// Wire layer for agent-fun/bars-replay/v1, the newline-delimited JSON
// protocol the harness speaks: one `hello`, then one `batch` per bar, then
// `done`. The bot answers EVERY batch with exactly one reply echoing its
// seq, carrying 0-16 orders. Replies go to stdout only; diagnostics go to
// stderr (never stdout, which carries replies alone).
//
// This is my own implementation of the small protocol (the kit's SDK shim
// was read as a reference for the message shapes, not copied): it parses
// the harness lines, validates the orders the strategy returns against the
// protocol's rules, and writes the reply lines.

import { createInterface } from 'node:readline';

export const PROTOCOL = 'agent-fun/bars-replay/v1';
export const MAX_BOT_LINE_BYTES = 65536;

export interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

export interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

export interface Fill {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

export interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

export interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

export interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

export interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

export type HarnessMessage = Hello | Batch | Done;

export interface BuyOrder {
  side: 'buy';
  client_id: string;
  symbol: string;
  notional_quote_units: string;
  max_slippage_bps: number;
}

export interface SellOrder {
  side: 'sell';
  client_id: string;
  symbol: string;
  qty: string;
  max_slippage_bps: number;
}

export type Order = BuyOrder | SellOrder;

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;

/** Validate one order the way the harness would; throws on a violation. */
export function checkOrder(o: Order, maxOrders: number, seen: number): void {
  if (seen >= maxOrders) throw new Error(`too many orders in one reply (cap ${maxOrders})`);
  if (o.side !== 'buy' && o.side !== 'sell') throw new Error(`bad side ${JSON.stringify(o.side)}`);
  if (!CLIENT_ID_RE.test(o.client_id)) throw new Error(`bad client_id ${JSON.stringify(o.client_id)}`);
  if (o.side === 'buy' && !U64_RE.test(o.notional_quote_units)) {
    throw new Error(`bad buy notional ${JSON.stringify(o.notional_quote_units)}`);
  }
  if (o.side === 'sell' && !U64_RE.test(o.qty)) {
    throw new Error(`bad sell qty ${JSON.stringify(o.qty)}`);
  }
  if (!Number.isInteger(o.max_slippage_bps) || o.max_slippage_bps < 0 || o.max_slippage_bps > 10000) {
    throw new Error(`bad max_slippage_bps ${JSON.stringify(o.max_slippage_bps)}`);
  }
}

export interface BotCallbacks {
  onHello(hello: Hello): void;
  /** Return the orders for this batch (may be empty). Runs before the reply is written. */
  onBatch(batch: Batch): Order[];
  onDone(done: Done): void;
}

/**
 * Read harness lines from stdin and drive the callbacks until `done`,
 * writing exactly one reply per batch to stdout. Rejects on a protocol
 * violation (unknown message, a second hello, a batch before hello, input
 * ending before done) or on what a callback throws.
 */
export async function runProtocol(cb: BotCallbacks): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const encoder = new TextEncoder();
  let seenHello = false;
  let lastSeq = -1;
  try {
    for await (const line of lines) {
      if (line.trim() === '') continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error('input line is not JSON');
      }
      const type = msg.type;
      if (type === 'hello') {
        if (seenHello) throw new Error('a second hello');
        if (msg.protocol !== PROTOCOL) throw new Error(`harness speaks ${String(msg.protocol)}`);
        seenHello = true;
        cb.onHello(msg as unknown as Hello);
      } else if (type === 'batch') {
        if (!seenHello) throw new Error('batch before hello');
        const batch = msg as unknown as Batch;
        if (!Number.isSafeInteger(batch.seq) || !Array.isArray(batch.bars) || !Array.isArray(batch.fills)) {
          throw new Error(`malformed batch seq ${String(batch.seq)}`);
        }
        lastSeq = batch.seq;
        const orders = cb.onBatch(batch);
        const text = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
        if (encoder.encode(text).byteLength > MAX_BOT_LINE_BYTES) {
          throw new Error(`reply is over ${MAX_BOT_LINE_BYTES} bytes`);
        }
        process.stdout.write(`${text}\n`);
      } else if (type === 'done') {
        if (!seenHello) throw new Error('done before hello');
        const done = msg as unknown as Done;
        if (done.seq !== lastSeq + 1) throw new Error(`malformed done seq ${String(done.seq)} after batch ${lastSeq}`);
        cb.onDone(done);
        return;
      } else {
        throw new Error(`unknown message type ${JSON.stringify(type)}`);
      }
    }
  } finally {
    lines.close();
    process.stdin.destroy();
  }
  throw new Error(seenHello ? `input ended before done (after batch ${lastSeq})` : 'input ended before hello');
}

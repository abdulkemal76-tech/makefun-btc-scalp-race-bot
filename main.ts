// BTC scalp bot — entrypoint.
//
// Speaks agent-fun/bars-replay/v1 on stdin/stdout: `hello` once, then one
// `batch` per bar (the bar that just closed, the fills of the previous
// orders, the account), then `done`. Every batch gets exactly one reply
// echoing its seq, carrying 0-16 orders. All trading logic lives in
// strategy.ts; the wire lives in protocol.ts; the exact integer math in
// sizing.ts. This file only wires them together.

import { runProtocol, checkOrder, type Batch, type Done, type Hello, type Order } from './protocol.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

function onHello(hello: Hello): void {
  strategy.onHello(hello);
  // Diagnostics only (stderr never reaches the action log): the universe
  // and caps the run was given, so a failed or surprising grade can be
  // traced to the hello it ran under.
  const sym = hello.symbols.map((s) => `${s.symbol}(p${s.price_scale}/q${s.qty_scale})`).join(',');
  process.stderr.write(
    `hello protocol=${hello.protocol} seed=${hello.seed} symbols=${sym} ` +
      `capital=${hello.capital.quote_units} min_notional=${hello.fees.min_notional_quote_units} ` +
      `max_orders=${hello.caps.max_orders_per_bar} max_weight_bps=${hello.caps.max_weight_bps}\n`,
  );
}

function onBatch(batch: Batch): Order[] {
  const orders = strategy.decide(batch);
  const seen = new Set<string>();
  let checked = 0;
  for (const o of orders) {
    if (seen.has(o.client_id)) throw new Error(`duplicate client_id ${o.client_id}`);
    seen.add(o.client_id);
    checkOrder(o, 16, checked);
    checked += 1;
  }
  if (orders.length > 0) {
    process.stderr.write(`seq=${batch.seq} orders=${orders.length} ${orders.map((o) => o.client_id).join(',')}\n`);
  }
  return orders;
}

function onDone(done: Done): void {
  // Nothing to do: the replay flattens any open position itself.
  process.stderr.write(`done seq=${done.seq} reason=${done.reason} equity=${done.account.equity_quote_units}\n`);
}

await runProtocol({ onHello, onBatch, onDone });

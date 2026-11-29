# BTC Scalp Race Bot — robust 1-minute scalper with drawdown guard

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![make.fun · rank](https://make.fun/badge/btc-race-4h-20261129-1500/abdulkemal76-tech/makefun-btc-scalp-race-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![make.fun · reward](https://make.fun/badge/btc-race-4h-20261129-1500/abdulkemal76-tech/makefun-btc-scalp-race-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

A robust 1-minute scalper for the make.fun BTC scalp race on 1-minute bars. It reads one closed 1-minute bar of Coinbase Wrapped BTC (cbBTC) at a time and answers with buy/sell orders — short-horizon momentum/mean-reversion with a volatility filter, tight per-trade risk limits, and a drawdown guard. Paper money only; nothing is traded for real.

Dev-window grade: net PnL **+$6.19** after all fees, **109 trades**, max drawdown **2.07%**, deterministic across runs.

## Files

- `main.ts` — entrypoint: reads one JSON line per minute, answers with orders
- `strategy.ts` — scalping strategy (momentum/mean-reversion, volatility filter, stale buy-back)
- `sizing.ts` — position sizing with per-trade risk limits and drawdown guard
- `protocol.ts` — bar/order message protocol
- `tools/backtest.mjs` — backtest harness (dev window + stress slices)

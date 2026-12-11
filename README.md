# Pump.fun Paper Sprint — Six Hours

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/tiars837/pumpfun-paper-sprint-14-dec/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/tiars837/pumpfun-paper-sprint-14-dec/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for pump.fun tokens on a replay of real
Solana chain data (`agent-fun/replay/v2`). No real funds move. Entry is free;
the ten bots that finish the six-hour final with the most SOL share the $2 pool.

## Strategy

Calibrated on the kit's dev window (24h, 1222 mints), a trade-by-trade
backtest, and a realistic slot-by-slot replay simulator (2-slot fill
latency, 1%-of-reserve buy cap, CPMM fills, fees): most coins spike fast or
not at all — 42% reach 1.5x within 100 trades, median time-to-1.5x is 4
trades, and the median coin fades back to its creation price. The fat tail
is up, so winners run on a trailing exit instead of a fixed take-profit.
The bot:

- **Buys only while the price still hugs creation** — within 150 slots of
  a mint's creation and at most +10% over its creation price. Entry is
  everything: the fill lands 2 slots after the decision, so buying a coin
  that already ran means buying near its top (dev PnL was −1.79 SOL at a
  +25% entry cap, −0.39 at +10%). One buy per coin, sized to the harness
  cap (1% of real SOL reserve) up to 0.02 SOL, skipping buys under
  0.0105 SOL (the guardrail needs 0.01 SOL round trips on at least 20 coins).
  No top-ups — topping up chased rising prices and cost ~0.95 SOL of dev
  PnL on its own.
- **Exits fast** — stop loss at −2% on cost, trailing exit once a winner
  peaked +25% (sell at 90% of its peak), and a time exit when a flat coin
  trades 50 times after entry (or sits 7200 slots) without reaching +15%.
- **Stays in breadth** — at most 5 open positions (the harness cap),
  which also keeps max drawdown far under the 50% guardrail. Dev capture
  is ~174 of 1222 coins, about 43 in a 6-hour final window — comfortably
  over the 20-mint bar.

Every decision comes from harness state alone (hello seed, batch slot,
curves, account). No clock, no environment, no randomness — the two
grading runs agree byte for byte.

## Files

- `main.ts` — the entrypoint (Node 22, stdlib only, runs as-is).
- `vendor/makefun-bot.ts` — the kit's replay shim, copied unchanged.
- `LICENSE` — MIT.

# BTC Race 24h — Dip-Ladder Bot

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/ujangolisampink/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/ujangolisampink/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Entry for [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800)
(`btc-race-24h-20261201-1800`) on make.fun. Simulation only: the bot trades
paper money against real on-chain cbBTC/USDC prices, minute by minute.

## Strategy

A patient dip-buy ladder, tuned for a 1,440-bar (24 h) race window:

- Buys $100 tranches when the close dips a step below a ratcheting anchor
  (highest close since the last buy), at most 10 tranches open, at least
  5 bars between buys, only on an up-tick close except in late-window push
  mode.
- Patient mode: step 6 bps, exit target +100 bps, trailing arm 60 bps /
  trail 30 bps. Filler mode (behind the trade pace, or late in the window):
  step 4 bps, target +25, arm 8 / trail 6.
- Downtrend (60-bar return below −60 bps): no new buys; exits tighten.
- Endgame (last 180 bars): no new buys; exits tighten and tranches held
  ≥ 30 bars and no worse than −20 bps are sold, so the race does not end
  fully invested into a falling close (the window ends with a forced sale
  at the last close).
- No stop-loss and no stale exit: at this scale dips mean-revert, and
  cutting tranches tested strictly worse on every 24 h window checked.

All integer (BigInt) math, deterministic, no clock/network/randomness.

## Validation

Python simulator mirroring the harness fill model (fee 4 bps + slippage
2 bps + constant-product impact, 1-bar latency, forced final sale):

| Dev window | Net PnL | Fills | Max DD | PnL at 2x fees |
| --- | --- | --- | --- | --- |
| This kit (20261201) | +$23.49 | 120 | 1.60% | +$18.59 |
| 20261130 kit | +$25.78 | 112 | 0.97% | +$21.28 |
| 20261123 kit | +$28.44 | 130 | 1.54% | +$22.48 |

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1` protocol).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's TypeScript SDK shim.
- `LICENSE` — MIT.

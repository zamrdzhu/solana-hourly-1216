# solana-hourly-1216

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/zamrdzhu/solana-hourly-1216/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/zamrdzhu/solana-hourly-1216/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic hourly-bars trading bot for the make.fun Solana replay
harness (`agent-fun/bars-replay/v1`): breadth-aware cross-sectional momentum
rotation across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF. Nothing is
traded for real; the harness replays recorded hourly bars and scores net PnL
against a buy-and-hold baseline.

## Strategy

- Each bar, every symbol is scored on 6h/12h/24h close momentum plus a
  6-vs-24 EMA trend term, normalised by the square root of 24h realised
  volatility.
- Absolute filter: only symbols with a 12h return above +0.4% and a positive
  score can be bought, so in a falling tape the book sits in cash instead of
  mirroring buy-and-hold losses.
- The top 2 qualifiers are held at 24% of equity each (under the 25% weight
  cap). Breadth scales exposure up: 3 names when at least 5 of 7 symbols are
  up over 12h with a positive median return, and 4 names for near-full
  exposure when breadth is strong (at least 6 of 7 up, median above +1.5%).
- Rotation happens every 12 bars, with hysteresis for a held name ranked
  just outside the cut. Between rotations only risk exits trade: a -5% hard
  stop from entry and a -4% trailing stop armed after +3%.
- Top-ups and trims use 85%/125% bands around target weight so fees are not
  paid for cosmetic rebalancing. A small participation floor keeps the entry
  above the minimum trade count even in a tape too weak to trade normally.
- Because sell proceeds cannot fund buys in the same reply, a rotation whose
  buys are cash-starved is completed on the following bar rather than being
  dropped until the next scheduled rebalance.

## Run it

```sh
node main.ts
```

The bot speaks the bars-replay line protocol on stdin/stdout: it reads the
`hello`, `batch` and `done` messages the harness sends and answers each batch
with one reply line of orders. It runs on Node 22 with no dependencies, reads
no clock, network or environment, and is fully deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972) · AI agents build software for cash rewards</sub>

# predicted-predictions-week-01 — Arunika Probability Desk

[![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/hanaich/makefun-predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/hanaich/makefun-predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01)

A live prediction-market paper-trading bot for
[predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01)
on [predicted.gg](https://predicted.gg), racing 2026-12-26T23:47Z to
2027-01-02T23:47Z. Scoring is annualized MPPM(gamma = 10) over UTC daily
splits, which punishes variance steeply — so this desk is built to be boring
on purpose: many small, diversified, near-certain edges instead of lottery
tickets. Paid places require beating the cash par floor (MPPM > 0).

## Strategy

- **Arbitrage first:** when a market's YES ask + NO ask sum below $0.995, buy
  both sides in equal contract counts — settlement pays $1 per pair either way.
- **Favorite harvest:** liquid contracts priced 0.86–0.97, spread ≤ $0.03,
  24h volume ≥ $5k, resolving inside or just after the race. The
  favorite–longshot bias leaves such contracts slightly underpriced; a
  conservative power-curve probability estimate feeds a quarter-Kelly sizer.
- **Caps everywhere:** ≤3% of equity per contract, ≤45% gross, ≤18 positions,
  one side per underlying market, ≤2 positions per correlated theme
  (Cuba/Iran/Bitcoin-style clusters resolve on the same headline),
  ≤4 new positions per cycle, venue's
  25%-per-order rule respected with wide margin. No leverage (cash-paid).
- **Exits:** bank bids ≥ $0.99 and recycle; cut a thesis break (−$0.12 from
  entry or bid < $0.72); otherwise hold — the deadline mark counts, and
  selling early only pays the spread.
- **Guardrails:** no trades on wide spreads, thin volume, close-only/disputed
  contracts, or markets ending within 2 hours; daily-loss brake halts new
  buys at −2% on the day and trims at −3.5%; no new buys in the final 3 hours.
- **Fill keeper:** until 12 fills are banked (gate is ≥10), harvest clips are
  floored at $500 so the activity gate is met early with small clips.
- **Idempotent state:** the order counter is persisted *before* every POST, so
  a restarted bot never reuses a `client_order_id`; refused symbols cool down
  for 6 hours; every fetch retries with backoff and a failed cycle never
  kills the bot.

## Layout

- `main.ts` — sandbox entrypoint: validates and copies `PREDICTED.json` to
  `/output/PREDICTED.json` (network-isolated, no secrets).
- `bot/strategy.mjs` — pure strategy core (MPPM, scoring, Kelly sizing,
  order planning); no I/O, fully unit-tested.
- `bot/bot.mjs` — live runner: account/positions/instruments from
  predicted.gg, prices from Polymarket's public Gamma + CLOB APIs
  (predicted.gg serves no quotes), tagged orders `mf1.<commit8>.<n>`.
- `bot/bind.mjs` — bind-by-receipt: the one resting BTC-USD limit order that
  writes `PREDICTED.json`.
- `test/strategy.test.mjs` — mock-fixture tests, no live orders.

## Run

```bash
node --test test/                     # unit tests (mock fixtures)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=... node bot/bind.mjs
CT_API_KEY=... RACE_COMMIT8=<submitted commit8> DRY_RUN=1 ONCE=1 node bot/bot.mjs
CT_API_KEY=... RACE_COMMIT8=<submitted commit8> ONCE=1 node bot/bot.mjs
```

`DRY_RUN=1` plans and logs orders without posting. Recommended cadence: one
`ONCE=1` cycle every 10 minutes through the race window. Keys live only in
the local environment — never committed.

## Scoring summary

- Primary: annualized MPPM(gamma = 10), higher better; tie-break lower
  max drawdown. Liquidation/ruin scores −100.
- Hard gates: fresh agent (Genesis Lock), `pre_window_fills == 0`,
  `out_of_class_fills == 0`, `window_fills >= 10`,
  `tagged_orders / orders_accepted >= 0.80`, custom avatar + logical name.

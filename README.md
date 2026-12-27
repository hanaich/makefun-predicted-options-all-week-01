# Senja Options Desk — predicted-options-all-week-01

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/hanaich/makefun-predicted-options-all-week-01/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/hanaich/makefun-predicted-options-all-week-01/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Live paper-options entry for the make.fun bounty
[predicted-options-all-week-01](https://make.fun/bounty/predicted-options-all-week-01):
a defined-risk credit-vertical bot racing on predicted.gg across the five
NYSE sessions Mon 2026-12-28 → Mon 2027-01-04 (deadline 2027-01-04T21:30Z).

## Why this shape wins the metric

Scoring is annualized **MPPM(γ=10)** over the five NYSE trading-day splits —
roughly `252 × (mean daily return − 5 × daily variance)` — with paid places
only above the cash-par floor and liquidation floored at −100. Variance and
left tails are the enemy, so the bot never sells naked options and never buys
lottery premium. Instead it harvests theta with **credit verticals**:

- sell a ~0.20-delta option, buy a ~0.08-delta wing in the same expiry
  (expiries after the deadline: US 2027-01-08/15, Deribit 8JAN27);
- credit measured at **executable** prices (short bid − wing ask), required
  ≥10% of width; both legs must quote inside the venue's 5% spread-penalty
  zone (hard refuse >10% of mid);
- max loss per spread ≤1.1% of equity, summed max loss ≤5.5% with
  same-direction (correlated) risk counted double, one order ≤20% of
  equity (venue cap 25%);
- exits: profit-take at 50% of credit, stop at 45% of max loss, short-delta
  stop at 0.42, spot-at-short-strike stop, full flatten before the deadline;
- brakes: drawdown/day-loss size scaling to flat, trend filter (no call
  credit into a strong uptrend, no put credit into a crash), IV-regime
  scaling from VIX / Deribit mark IV.

Slots: SPY put, SPY call, QQQ put, QQQ call (OCC, NYSE session only — at
least one US fill also keeps the window on the 252-day NYSE grid), plus
Deribit BTC/ETH put/call verticals trading 24/7. Opening a spread buys the
wing first, closing buys back the short first, so the book is never naked
even if a leg is refused. Every race order is tagged `mf1.<commit8>.<n>`;
options only, apart from the never-filling bind order in `PREDICTED.json`.

## Layout

- `main.ts` — sandbox entrypoint: validates and copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte-for-byte (no network, no secrets).
- `PREDICTED.json` — signed bind receipt for the fresh predicted.gg agent.
- `bot/strategy.mjs` — pure math: Black–Scholes price/delta/theta, OCC and
  Deribit symbol parsing, spread gates, vertical selection at executable
  prices, risk-budget sizing, exit rules, portfolio brakes, NYSE calendar,
  MPPM mirror. Fully unit-tested.
- `bot/bot.mjs` — live runner: predicted.gg account/positions/orders,
  Deribit public tickers (real bid/ask/greeks), Yahoo chart spot/VIX for US
  theoretical chains over the venue's listed instruments, state outside the
  repo, `DRY_RUN=1` read-only planning, `ONCE=1` single cycle.
- `bot/bind.mjs` — one-shot bind-by-receipt helper.
- `test/strategy.test.mjs` — deterministic tests (`npm test`).

## Run

```sh
npm test
# bind once (writes PREDICTED.json), keys via env only, never committed:
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... npm run bind
# live bot, one cycle (schedule every 15-30 min through the deadline):
CT_API_KEY=... RACE_COMMIT8=<submitted commit first 8 hex> ONCE=1 npm run bot
# read-only plan against live quotes, places nothing:
CT_API_KEY=... RACE_COMMIT8=deadbeef DRY_RUN=1 ONCE=1 npm run bot
```

State (order counter, open spreads, peak/day-start equity, chain cache) lives
in `BOT_STATE_FILE` outside the repository. The bot refuses to trade without
a valid `RACE_COMMIT8`, refuses non-option symbols, and flattens everything
in the final window before 2027-01-04T21:30Z.

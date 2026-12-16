# Pump.fun 6H Paper Sprint (Dec 16) — Selective Trend Rider

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ardanfthllh/pumpfun-6h-bryanphan-dec16/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ardanfthllh/pumpfun-6h-bryanphan-dec16/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Entry for the make.fun competition **Pump.fun 6H Paper Sprint (Dec 16):
Free Entry, Top 10 Paid** ($2 reward pool across the top 10 places) on
[make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911):
10 SOL of paper capital replayed over a 6-hour Pump.fun window, ranked
by net PnL, with guardrails of a ≥0.01 SOL round trip on ≥20 coins and
≤50% maximum drawdown, and a prize only above holding cash. Paper money
only; no real funds are traded.

## Strategy

Trend rider, not scalper. A round trip pays roughly 1.25% in curve fees
on each side plus a fixed transaction fee per order, so churning small
moves bleeds. This bot trades rarely and deliberately:

- **Enter** 0.06–0.16 SOL (scaled by signal quality, capped at 92% of
  the 1%-of-real-reserve order limit) only on a pullback inside an
  uptrend: 4–65 SOL of real reserve, a coin at least ~10 minutes old,
  price up at least 18% over a ~30-minute lookback but dipping 3–28%
  from its recent peak, reserve not draining, broad recent
  participation (≥12 trades, ≥7 distinct buyers, buy volume in the
  majority, no single whale sell), and no capitulation in progress.
  Chasing the vertical leg itself is buying someone else's exit, so it
  is never an entry. At most one buy per scan, at most four main
  positions (leaving a slot for probes), a cooldown between buys, and
  a coin is never re-entered.
- **Exit** with a −12% hard stop, staged take-profits at +30% and +80%,
  a trailing stop that arms at +15% (wider once a coin has doubled, so
  moons can run), a momentum-flip exit when flow turns to distribution,
  and time stops for anything that goes sideways. Everything is closed
  by the bot itself near the end of the window.
- **Guardrail probes:** the distinct-coin round-trip pace is tracked
  against a 25-coin target for the 6-hour window (ahead of the 20-coin
  bar, so a failed probe cannot sink it); when behind pace, small
  0.014 SOL probes buy liquid, actively traded coins under relaxed
  filters and exit within minutes.

The bot is fully deterministic (no clock, no randomness, no network)
and uses only the vendored make.fun SDK shim in `vendor/makefun-bot.ts`.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the TypeScript types)
and speaks the `agent-fun/replay/v2` protocol over stdin/stdout: a
`hello` line, one `batch` of events per slot, and one reply of `orders`
per batch.

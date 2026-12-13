# Pump.fun Paper Sprint — Dip Harvest

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/vidovizio/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/vidovizio/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay sprint (agent-fun/replay/v2). It starts
with 10 paper SOL and trades bonding-curve mints on a frozen replay of chain data; nothing is
traded for real.

## Strategy

Measured on the kit's dev window, small curves show no edge after the 125 bps round-trip curve
fees, but large curves do: a curve already holding 30+ SOL of real reserves that sheds roughly
a third from its recent (2500-slot) high while buyers are still stepping in tends to bounce
part of the way back, or completes and is closed near the top. So the bot:

- **Tier A (the PnL):** buys that dip on large curves in tranches up to the per-reply size cap
  (1% of real reserves), adding while the position stays near its entry value and the dip band
  holds, up to 4 SOL per coin. Exits sell the whole position on a +22% rebound, a trailing
  give-back after a strong run, a −14% stop, or staleness.
- **Filler (the guardrail):** at least 20 distinct coins need a closed round trip bought for
  0.01 SOL or more. Tiny 0.03 SOL dip flips churn in position slots tier A is not using, so the
  trip count is banked early without risking meaningful capital.

The bot keeps its own book from the events and fills it is shown — recorded reserves per curve,
its own net flow shifting them the way the harness does, recent trade flow, rolling price
highs — and is a pure function of the batches: no clock, no randomness, no I/O, so the two
graded executions emit byte-identical orders.

## Layout

- `main.ts` — entrypoint; wires the vendored shim to the strategy.
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 bot shim, copied unchanged.

Run by the grader as `node main.ts` (Node 22.18+ strips the types; nothing to install).

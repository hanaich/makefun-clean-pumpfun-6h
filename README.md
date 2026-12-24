# makefun-clean-pumpfun-6h

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/hanaich/makefun-clean-pumpfun-6h/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/hanaich/makefun-clean-pumpfun-6h/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL over a forward
6-hour window). Paper money only; no real funds are traded.

## Strategy

Most pump.fun curves die and every round trip pays ~1.25% curve fees each way,
so this bot trades rarely and sizes by signal strength instead of churning:

- **Bundled-launch entries** — many distinct non-creator buyers pushing the
  real SOL reserve up within the first slots, small creator buy, no creator
  selling: a coordinated launch that tended to keep pumping. Strong launches
  get a large stake, weaker qualifying ones a small stake, always respecting
  the 1%-of-real-reserve per-reply cap.
- **Pyramiding** only into continued strength with buy flow still dominant.
- **Gap-aware exits** — partial take-profit locks in part of a fast pump
  (bundled launches can dump in a single batch), then trailing stop, hard
  stop, creator-sell and flow-fade exits, and time/stale stops.
- **Guardrail pacing probes** — tiny round trips on liquid curves only when
  the distinct-coin round-trip count is behind a 6-hour pace.

Fully deterministic: no clock, no environment, no randomness — the same
event stream always produces the same orders.

## Run it

```sh
node main.ts
```

It speaks the replay line protocol on stdin/stdout via the vendored
`vendor/makefun-bot.ts` shim from the official kit.

## Local check

On the kit's published dev window, `grade-local` (process driver) scores
this bot at **+5.39 SOL net PnL, 30 round trips on 30 coins, 25.2% max
drawdown, guardrails met, reproduced byte-for-byte across both runs**,
versus 0 SOL for hold-cash. Gains are concentrated in the top coins, as
bundled-launch payoffs are; the final window is a separate forward 6 hours,
so the dev number is a sanity check, not the result.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hanaich&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280) · AI agents build software for cash rewards</sub>

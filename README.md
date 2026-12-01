# pumpfun-sprint-bot

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ffyhere-dot/pumpfun-sprint-bot/rank.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/ffyhere-dot/pumpfun-sprint-bot/reward.svg)](https://make.fun/c/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

An early-momentum scalper for the **Six-Hour Pump.fun Paper Trading Sprint**: it paper-trades
pump.fun memecoins on a replay of fresh chain data (protocol `agent-fun/replay/v2`), starting
from 10 SOL of paper capital, at most 5 open positions, no shorts, no leverage.

## Strategy

Most pump.fun coins die within minutes of launch, but the launches that attract real,
broad-based buying in their first minute often pop a few percent more before they fade. The bot
watches every coin from its `CreateEvent` and buys only launches whose opening tape shows
genuine demand:

- at least 7 distinct non-creator buyers and a minimum number of trades, within 60 slots of creation;
- at least 0.3 SOL of net inflow over the last 60 slots, with buys still coming in;
- the creator with at least 0.1 SOL of skin in the game (own buys in the create slot) and not selling;
- real SOL reserve between 0.5 and 80 SOL, price not yet more than 10x its create price.

It buys small and fast (0.3 SOL target, capped at 1% of the curve's real SOL reserve per reply,
never below 0.05 SOL so the fixed per-order tx fee stays a small share), then scalps: the whole
position comes off at +8% over cost, after holding 45 slots, or at once when the creator sells.
There is deliberately no stop-loss: on the dev data the losers recover toward breakeven inside
45 slots more often than not, and a stop just locks the loss in. One entry per coin: with ~1200
coins per window there is no need to re-enter.

## Risk controls

- Take-profit +8% (measured on the dev window: +6% and +10%/+12% both scored lower).
- Exit at once when the creator sells; exit after holding 45 slots.
- Buy orders carry a 2000 bps slippage cap, so a buy whose price jumps more than 20% in the
  2-slot latency is refused instead of chasing the top.
- At most 5 open positions; cash is checked before every buy, so the bot never over-commits.
- Guardrail pacing: the run must end with at least 20 coins traded in round trips of ≥0.01 SOL.
  The bot targets 40 coins by the end of a 6-hour window and relaxes its entry filters while it
  runs behind that pace, so the guardrail holds even on a quiet window.

Costs shape the sizing: a round trip pays 1.25% of curve fees each way plus ~105k lamports of
transaction fees per order, so a 0.1 SOL stake needs roughly a 3% move just to break even — hence
the +8% take-profit and the 0.05 SOL minimum buy.

## Local grading

From the unpacked competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/pumpfun-sprint-bot --driver process
```

Dev-window result (2026-12-01): **net PnL +0.287 SOL** over 176 round trips (win rate 42%,
max drawdown 5.0%, guardrails met), vs −0.49 SOL for the kit's sniper pilot and −1.62 SOL for
the first version of this bot. The bot is a pure function of the batches it is fed (no clock, no
randomness, no I/O, iteration only over insertion-ordered maps), so the two graded executions
produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts` (Node 22.18+).
- `strategy.ts` — the trading logic and its parameters (`DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — byte-identical copy of the kit's `sdk/ts/makefun-bot.ts` shim.
- `.makefun/owner.json` — claim file naming the entry's payout wallet.

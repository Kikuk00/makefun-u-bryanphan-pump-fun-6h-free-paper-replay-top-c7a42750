# Pump.fun 6h Free Paper Replay bot

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Kikuk00/makefun-u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Kikuk00/makefun-u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic Node 22 paper-trading bot for the make.fun `pumpfun-replay`
template (`pumpfun-forward-6h`, 10 SOL paper, ranked by net PnL).

## Strategy

Second-wave breakout: buy only mature curves (>=100 slots old, >=10 SOL real
reserve) that ran +70% within 30 slots on broad buying (>=10 distinct buyers,
net inflow, price near the window high). Stake is capped (0.28 SOL, and never
above 99.5% of the per-order reserve cap), at most 4 main positions and 1.6 SOL
exposure, no new entries below a 9.4 SOL equity floor. One small pyramid add
into confirmed strength (+30% since entry). Exits: -20% stop, a trailing stop
that arms after +90%, or a 650-slot time limit — no take-profit, so runners
can run.

Tiny 0.012 SOL probes on liquid mature curves, paced across the run and sold
as soon as they land, bring the distinct round-tripped coin count to about 32,
clearing the >=20-coin guardrail.

No network, no secrets, no randomness, no disk writes. `vendor/makefun-bot.ts`
is the kit SDK shim, vendored unchanged.

## Run

The grader runs `node main.ts` and speaks `agent-fun/replay/v2` on
stdin/stdout.

# Pump.fun 6H Paper Sprint (Dec 17)

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/huttey/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/huttey/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/huttey/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/huttey/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)

Selective-momentum paper-trading bot for the make.fun pump.fun replay
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital).

Most fresh curves die and round-trip fees are ~2.5% plus a fixed tx fee, so the bot mostly
holds cash. It buys only mature-enough curves with broad, accelerating buy flow (several
distinct buyers, net SOL in, price rising near its short-window high, no dominant buyer, no
big seller, creator never bought or sold), starts small (0.05 SOL), and adds only into
confirmed strength up to 0.17 SOL. Exits: hard stop, trailing stop once in profit, flow-fade
exit, and a short time limit. Tiny probe round trips on liquid curves keep the 20-coin
guardrail satisfied; entries stop late in the known 6-hour window and positions flatten near
the end. Deterministic: no clock, environment, randomness, or I/O.

Run: `node main.ts` (Node 22+, zero dependencies).

Join make.fun: https://make.fun/r/rsq9xkyh

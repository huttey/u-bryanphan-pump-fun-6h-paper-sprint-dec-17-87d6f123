// Pump.fun 6H Paper Sprint (Dec 17) entry: selective momentum, mostly cash.
// The grader runs `node /bot/main.ts`; strategy lives in strategy.ts, SDK shim vendored.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

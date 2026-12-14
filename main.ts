// ProofBeforeSize entrypoint for the pump.fun 6-hour paper sprint.
//
// The strategy itself lives in strategy.ts: scout small on proved broad demand, add only
// into a showing gain, exit mechanically, and pace guardrail probes against block time.
// This file only wires it to the replay protocol (hello, batch, orders, slot) through the
// vendored SDK shim. Paper money only; no network, no clock, no randomness.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());

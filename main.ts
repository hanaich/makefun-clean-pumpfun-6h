// Clean Pump.fun 6H Paper Trading bot: same-slot bundled-launch entries,
// aggressive pyramiding into continued strength (each buy capped under the
// 1%-of-real-reserve rule), patient partial take-profit plus wide trailing /
// stop / fade / time exits, and guardrail pacing probes. Strategy lives in
// strategy.ts; the SDK shim is vendored from the official kit.
// Paper money only; deterministic, no clock, no randomness, no network.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

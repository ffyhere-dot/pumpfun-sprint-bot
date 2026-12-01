// pumpfun-sprint-bot: early-momentum sniper for the Six-Hour Pump.fun Paper Trading Sprint.
// Run by the grader as `node /bot/main.ts`; the strategy lives in strategy.ts, the protocol in
// the vendored SDK shim (vendor/makefun-bot.ts, a byte-identical copy of the kit's sdk/ts file).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
  // Diagnostics only: stdout carries replies, so the summary goes to stderr where the
  // harness ignores it and it can never leak into the action log.
  onDone: (state, done) => {
    console.error(
      `[pumpfun-sprint-bot] done (${done.reason}): batches=${state.seq + 1} ` +
        `cash=${state.cash} lamports open_positions=${state.positions.size}`,
    );
  },
});

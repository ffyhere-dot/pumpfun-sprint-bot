// Early-momentum scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun coins die within minutes of launch, but the launches that attract real,
// broad-based buying in their first minute often pop a few percent more before they fade. This
// bot watches every coin from its CreateEvent and buys only launches whose opening tape shows
// genuine demand: at least 7 distinct non-creator buyers, at least 0.3 SOL of net inflow, the
// creator with at least 0.1 SOL of skin in the game and not selling, and a real SOL reserve of at
// least 0.5 SOL. It buys small and fast (0.3 SOL target, capped at 1% of the curve's real SOL
// reserve per reply, and never below 0.05 SOL, so the fixed per-order tx fee stays a small share),
// then scalps: take the whole position off at +8% over cost, or after holding 45 slots, or at
// once when the creator sells. There is deliberately no stop-loss: on this data the losers
// recover toward breakeven inside 45 slots more often than not, and a stop just locks the loss
// in. One entry per coin: with ~1200 coins per window there is no need to re-enter.
//
// Costs shape everything: a round trip pays 1.25% of curve fees each way plus ~105k lamports of
// tx fees per order, so a 0.1 SOL stake needs roughly a 3% move just to break even — hence the
// +8% take-profit (measured on the dev window: +6% and +10%/+12% both scored lower) and the
// 0.05 SOL minimum buy.
//
// Pure function of the batches the harness sends: no clock, no randomness, no I/O, iteration
// only over insertion-ordered maps fed by the batch stream, so the two graded executions agree.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window: slots since CreateEvent inside which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Distinct non-creator buyers and trades seen before entry. */
  minBuyers: number;
  minTrades: number;
  /** Net SOL inflow (buys minus sells) over the flow window (slots), lamports. */
  flowWindow: number;
  minNetFlow: bigint;
  /** Buys in the flow window. */
  minWindowBuys: number;
  /** Creator's own buys in the create slot: at least this (lamports) — skin in the game. */
  minDevBuy: bigint;
  /** Price now over the create price, as bps: window. */
  minRunupBps: bigint;
  maxRunupBps: bigint;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Lamports to aim for per coin in total. */
  stakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Slippage allowed on buys (bps); sells always go out wide open. */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: bigint;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins traded in round trips of 0.01 SOL.
   * Target 40 coins by the end of a 6h window (paceSecs of block time from the first event); while
   * behind pace, entry filters relax (loose mode) so the guardrail is met even on a quiet window.
   */
  targetCoins: number;
  paceSecs: number;
  /** Loose-mode relaxations, applied while behind pace. */
  looseMinBuyers: number;
  looseMinNetFlow: bigint;
  looseMinRealSol: bigint;
  looseMaxAge: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 60,
  minRealSol: 500_000_000n,
  maxRealSol: 80_000_000_000n,
  minBuyers: 7,
  minTrades: 3,
  flowWindow: 60,
  minNetFlow: 300_000_000n,
  minWindowBuys: 3,
  minRunupBps: 0n,
  maxRunupBps: 100_000n,
  minDevBuy: 100_000_000n,
  skipDevSold: true,
  stakeLamports: 300_000_000n,
  minBuyLamports: 50_000_000n,
  buySlippageBps: 2000,
  tpBps: 800n,
  maxHold: 45,
  exitOnDevSell: true,
  maxEntriesPerBatch: 2,
  targetCoins: 40,
  paceSecs: 21_600,
  looseMinBuyers: 4,
  looseMinNetFlow: 0n,
  looseMinRealSol: 500_000_000n,
  looseMaxAge: 300,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
  price: number;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Create-time price (vq/vt as a pair) for the run-up check. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  recent: Tick[];
  buysSent: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Best liquidation value seen (lamports, tx fee deducted). */
  best: bigint;
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator, 95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Coins whose filled buys reached the 0.01 SOL round-trip bar. */
  const tradedCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          buysSent: 0,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user, price });
        if (c.recent.length > 400) c.recent.splice(0, c.recent.length - 400);
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net flow and buys over the last flowWindow slots. */
  function flow(c: Coin, slot: number): { net: bigint; buys: number } {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    let buys = 0;
    for (const t of c.recent) {
      if (t.isBuy) {
        net += t.sol;
        buys += 1;
      } else {
        net -= t.sol;
      }
    }
    return { net, buys };
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // Fills: track which coins reached the round-trip bar, open held entries, close exited ones.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
          tradedCoins.add(f.mint);
        }
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
          held.set(f.mint, { openedSlot: f.slot, best: 0n });
        }
        if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          selling.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) c.done = true;
        }
      }
      for (const mint of [...selling]) {
        if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
          held.delete(mint);
        }
      }

      // Guardrail pacing: are we behind the coin target for the elapsed window share?
      let loose = false;
      if (firstTime !== null && nowTime > firstTime) {
        const pace = Math.min(1, (nowTime - firstTime) / P.paceSecs);
        if (tradedCoins.size < Math.ceil(P.targetCoins * pace)) loose = true;
      }

      // Exits first, in sorted mint order (deterministic).
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, best: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports;
        if (value > h.best) h.best = value;
        // No stop-loss by design: on this data the losers recover toward breakeven inside
        // maxHold more often than not, and a stop just locks the loss in.
        let exit = false;
        if (basis > 0n && value * BPS >= basis * (BPS + P.tpBps)) exit = true;
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
        continue;
      }

      // Entries, in first-seen coin order (deterministic).
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      let entries = 0;
      for (const c of coins.values()) {
        if (orders.length >= cap || entries >= P.maxEntriesPerBatch) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        const maxAge = loose ? P.looseMaxAge : P.maxAge;
        if (age < P.minAge || age > maxAge) {
          if (age > maxAge) c.done = true;
          continue;
        }
        if (c.buysSent > 0) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && P.skipDevSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        const minRq = loose ? P.looseMinRealSol : P.minRealSol;
        if (rq < minRq || rq > P.maxRealSol) continue;
        if (c.devBuy < P.minDevBuy) continue;
        const minBuyers = loose ? P.looseMinBuyers : P.minBuyers;
        if (c.trades < P.minTrades || c.buyers.size < minBuyers) continue;
        const fl = flow(c, state.slot);
        const minNet = loose ? P.looseMinNetFlow : P.minNetFlow;
        if (fl.net < minNet || fl.buys < P.minWindowBuys) continue;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (c.vt0 === 0n || vt === 0n) continue;
        const runup = (vq * c.vt0 * BPS) / (vt * c.vq0);
        if (runup < P.minRunupBps || runup > P.maxRunupBps) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = P.stakeLamports < maxBuy ? P.stakeLamports : maxBuy;
        if (amount < P.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        entries += 1;
        open += 1;
      }
      return orders;
    },
  };
}

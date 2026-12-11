// Pump.fun Paper Sprint — six-hour paper-trading bot (agent-fun/replay/v2).
//
// Strategy, calibrated on the kit's own dev window (24h, 1222 mints), a
// trade-by-trade backtest, and a realistic slot-by-slot replay simulator
// (2-slot fill latency, 1%-of-reserve buy cap, CPMM fills, fees):
//   - Most coins spike fast or not at all: 42% reach 1.5x within 100 trades,
//     median time-to-1.5x is 4 trades, and the median coin fades back to its
//     creation price. The fat tail is up, so winners run on a trailing exit
//     instead of a fixed take-profit — capping at +50% threw the tail away.
//   - Entry is everything. The fill lands 2 slots after the decision, so a
//     coin bought after it already ran is bought near its top: sweeping the
//     entry cap showed dev PnL of -1.79 SOL at +25% over creation, -0.93 at
//     +15%, -0.39 at +10%. So: buy only while the price still hugs creation
//     (<= +10%), within 150 slots of it. The creation price is taken from
//     the CreateEvent's own reserves — reading it off the curve after the
//     batch is folded gives the post-trade price and makes the run filter
//     vacuous (that bug cost V4: -1.06 SOL on 798 entries instead of the
//     -0.097 on 174 the simulator predicted). Age is counted in slots, not
//     trades: trades arrive in bursts, and a trade-count gate killed nearly
//     every candidate in grade-local (881 of 934).
//   - No top-ups: topping a position up toward a target chased rising prices
//     and cost -0.95 SOL of dev PnL on its own. One buy per coin.
//   - Exit: stop loss at -2% on cost (tight: losers fade slowly, so cut them
//     early), trailing exit once a winner peaked +25% (sell at 90% of peak),
//     and a time exit when a flat coin trades 50 times after entry (or sits
//     7200 slots) without reaching +15%.
//   - Breadth: at most 5 open positions (the harness cap), which also keeps
//     max drawdown far under the 50% guardrail; every coin must clear the
//     0.01 SOL minimum round trip, so buys smaller than that are skipped.
//     Dev capture is ~174 of 1222 coins, about 43 in a 6-hour final window —
//     comfortably over the 20-mint bar.
//   - Determinism: every decision comes from the harness state alone — the
//     hello seed, the batch slot, the curves and the account. No clock, no
//     environment, no randomness, so the two grading runs agree byte for byte.
//
// The hello/batch/orders/slot flow below is the replay protocol: hello once,
// then one batch per slot with the orders decided on that slot, then done.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type BotState,
  type Batch,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---- tunables (swept against grade-local on the dev window) ----
const TARGET_BUY = 20_000_000n; // 0.02 SOL: max SOL spent on one coin (the 1%-of-reserve cap binds first most of the time)
const MIN_BUY = 10_500_000n; // 0.0105 SOL: the guardrail needs 0.01 SOL round trips
const MAX_ENTRY_SLOTS = 150; // only enter a coin this soon after its creation (slots, not trades: trades arrive in bursts and a trade-count gate kills nearly every coin)
const MAX_ENTRY_RUN = 1.1; // only buy while the price still hugs creation (<= +10%): buying a spike is buying its top
const STOP_LOSS = 0.98; // sell all at -2% on cost (losers fade: cut them early)
const TRAIL_ARM = 1.25; // arm the trailing exit once a winner peaks here
const TRAIL_DROP = 0.9; // ... then sell when it falls back to 90% of its peak
const TIMEOUT_TRADES = 50; // give a flat coin this many of its own trades ...
const TIMEOUT_SLOTS = 7200; // ... or this many slots since entry (whichever first) ...
const TIMEOUT_MULT = 1.15; // ... and exit if it never reached +15%
const SLIPPAGE_BPS = 500; // 5%: fills must stay near decision-time reserves

interface Coin {
  mint: string;
  createPrice: number; // virtual price (quote per token) at first sight
  createdSlot: number; // slot of the CreateEvent (first trade's slot when unseen)
  trades: number; // trades seen on this mint
  entered: boolean; // a buy for this mint was sent
  entryCost: bigint; // SOL spent on the tokens still held (fees included)
  entryTokens: bigint; // tokens held at entry
  invested: bigint; // total SOL spent on buys for this coin (fees included)
  tradesAtEntry: number; // mint trades when the buy was sent
  entrySlot: number; // batch slot when the buy was sent
  peakMult: number; // best value/cost multiple seen since entry
  pendingBuy: boolean; // a buy is in flight for this mint
  pendingSell: boolean; // a sell is in flight for this mint
}

const coins = new Map<string, Coin>();

// Diagnostics only (stderr): why candidate entries were skipped, so the
// entry filter can be tuned against grade-local instead of guessed at.
const diag = {
  candidates: 0,
  skipTrades: 0,
  skipRun: 0,
  skipCap: 0,
  skipCash: 0,
  skipPos: 0,
  skipNoPrice: 0,
  buys: 0,
  sells: 0,
};

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  if (c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function valueMult(state: BotState, coin: Coin): number {
  const holding = state.positions.get(coin.mint);
  if (holding === undefined || holding.cost_lamports === 0n) return 0;
  const price = priceOf(state, coin.mint);
  if (price <= 0) return 0;
  const value = Number(holding.token_amount) * price;
  return value / Number(holding.cost_lamports);
}

function refreshCoin(state: BotState, mint: string): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      createPrice: priceOf(state, mint),
      createdSlot: -1,
      trades: 0,
      entered: false,
      entryCost: 0n,
      entryTokens: 0n,
      invested: 0n,
      tradesAtEntry: 0,
      entrySlot: 0,
      peakMult: 0,
      pendingBuy: false,
      pendingSell: false,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];

  // Fold this batch's events into per-coin tracking first: creates set the
  // creation price, trades advance each mint's trade count.
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const coin = refreshCoin(state, e.mint);
      if (coin.createdSlot < 0) {
        coin.createdSlot = e.slot;
        // The creation price comes from the CreateEvent's own reserves, NOT
        // from the curve: by the time onBatch runs, the shim has already
        // folded this whole batch's trades into the curve, so priceOf here
        // would be the post-trade price and the entry run filter would be
        // vacuous. That bug shipped in V1-V4: V4 graded -1.06 SOL with 798
        // entries, while the simulator (true creation price) predicted
        // -0.097 SOL with 174 — pumped coins passed as "still at creation".
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        if (vt > 0) coin.createPrice = vq / vt;
      }
    } else if (e.event === "TradeEvent") {
      const coin = refreshCoin(state, e.mint);
      if (coin.createdSlot < 0) coin.createdSlot = e.slot;
      coin.trades += 1;
    }
  }

  // Clear in-flight flags whose fills arrived in this batch, and learn the
  // entry basis of any position we hold but have not priced yet. A rejected
  // buy frees the coin for another entry attempt while it is still young.
  for (const f of batch.fills) {
    const coin = coins.get(f.mint);
    if (coin === undefined) continue;
    if (f.side === "buy") coin.pendingBuy = false;
    if (f.side === "sell") coin.pendingSell = false;
    if (f.side === "buy" && f.status === "rejected") {
      coin.entered = false;
      coin.invested = 0n;
    }
    if (f.status === "filled" && f.side === "buy") {
      coin.invested += BigInt(f.quote_lamports);
      const holding = state.positions.get(f.mint);
      if (holding !== undefined) {
        coin.entryCost = holding.cost_lamports;
        coin.entryTokens = holding.token_amount;
      }
    }
  }
  for (const [mint, holding] of state.positions) {
    const coin = coins.get(mint);
    if (coin !== undefined && coin.entered && coin.entryCost === 0n) {
      coin.entryCost = holding.cost_lamports;
      coin.entryTokens = holding.token_amount;
    }
  }

  // Exits first: manage every open position before spending on new coins.
  for (const [mint, holding] of state.positions) {
    const coin = coins.get(mint);
    if (coin === undefined || !coin.entered || coin.pendingSell) continue;
    const mult = valueMult(state, coin);
    if (mult <= 0) continue;
    if (mult > coin.peakMult) coin.peakMult = mult;
    const tradesHeld = coin.trades - coin.tradesAtEntry;
    const slotsHeld = state.slot - coin.entrySlot;
    let sell = false;
    if (mult <= STOP_LOSS) sell = true;
    else if (coin.peakMult >= TRAIL_ARM && mult <= coin.peakMult * TRAIL_DROP) sell = true;
    else if ((tradesHeld >= TIMEOUT_TRADES || slotsHeld >= TIMEOUT_SLOTS) && mult < TIMEOUT_MULT) sell = true;
    if (sell) {
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      coin.pendingSell = true;
      diag.sells += 1;
    }
  }

  // Entries: fresh coins only, while a position slot and cash are free.
  // One buy per coin: topping a position up toward a target chased rising
  // prices and cost about -0.95 SOL of dev PnL on its own, so there is no
  // top-up step — a coin is bought once, at the cap, or not at all.
  if (state.committedPositionCount() < state.hello.caps.max_open_positions) {
    for (const e of batch.events) {
      if (e.event !== "CreateEvent" && e.event !== "TradeEvent") continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      const coin = coins.get(e.mint);
      if (coin === undefined || coin.entered || coin.pendingBuy) continue;
      if (state.positions.has(e.mint)) continue;
      diag.candidates += 1;
      if (coin.createdSlot < 0 || state.slot - coin.createdSlot > MAX_ENTRY_SLOTS) { diag.skipTrades += 1; continue; }
      const price = priceOf(state, e.mint);
      if (price <= 0 || coin.createPrice <= 0) { diag.skipNoPrice += 1; continue; }
      if (price > coin.createPrice * MAX_ENTRY_RUN) { diag.skipRun += 1; continue; }
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY) { diag.skipCap += 1; continue; }
      let size = TARGET_BUY < cap ? TARGET_BUY : cap;
      const free = state.freeCashLamports();
      if (size > free) size = free;
      if (size < MIN_BUY) { diag.skipCash += 1; continue; }
      orders.push({
        side: "buy",
        mint: e.mint,
        quote_lamports: size,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      coin.entered = true;
      coin.pendingBuy = true;
      coin.tradesAtEntry = coin.trades;
      coin.entrySlot = state.slot;
      coin.peakMult = 0;
      diag.buys += 1;
    }
  }

  return orders;
}

await runBot({
  onHello(_state: BotState) {
    // Nothing to seed: the strategy is fully determined by the batches.
    console.error("hello: pump sprint bot live, capital 10 SOL, max 5 positions");
  },
  onBatch,
  onDone(state: BotState) {
    const cash = Number(state.cash) / Number(LAMPORTS_PER_SOL);
    console.error(`done: final cash ${cash.toFixed(4)} SOL, coins seen ${coins.size}`);
    console.error(
      `diag: candidates=${diag.candidates} skipTrades=${diag.skipTrades} skipRun=${diag.skipRun} ` +
        `skipCap=${diag.skipCap} skipCash=${diag.skipCash} skipPos=${diag.skipPos} ` +
        `skipNoPrice=${diag.skipNoPrice} buys=${diag.buys} sells=${diag.sells}`,
    );
  },
});

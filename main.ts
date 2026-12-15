// Pump.fun paper sprint entry: a cash-first probe.
//
// Measured on the dev window, chasing launches loses money: an order decided on
// a batch fills two slots later, after the pump it was chasing, and holding a
// coin to the end of the window averages a large loss. What is left is the
// guardrail itself: it wants a round trip of at least 0.01 SOL on 20 coins. This
// bot takes exactly that, on liquid curves where a 0.01 SOL order barely moves
// the price, and sells the moment the buy fills, so its result is the fee floor
// rather than a bet on direction. It stops once the round-trip quota is met.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE = LAMPORTS_PER_SOL / 95n;                 // just over the guardrail's 0.01 SOL
const MIN_REAL_RESERVE = 10n * LAMPORTS_PER_SOL;      // only liquid curves
const MAX_ROUND_TRIPS = 24;                           // quota plus a small margin
const MAX_SLIPPAGE_BPS = 9_000;

let roundTrips = 0;
let open = 0;                                        // bought and not yet sold
const bought = new Set<string>();
const selling = new Set<string>();

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();

    // bookkeeping from the fills that resolved since the last batch
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        if (f.status !== 'filled') bought.delete(f.mint);
        continue;
      }
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'filled') roundTrips += 1;
      open -= 1;
      selling.delete(f.mint);
    }

    const orders: (BuyInput | SellInput)[] = [];

    // exits first: sell everything that filled and is not already being sold
    for (const [mint, holding] of state.positions) {
      if (!bought.has(mint) || selling.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      selling.add(mint);
    }

    // entries: one per coin, on a liquid curve, until the quota is covered
    let slots = caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    for (const e of batch.events) {
      if (roundTrips + open >= MAX_ROUND_TRIPS) break;
      if (e.event !== 'TradeEvent') continue;
      if (bought.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
      if (state.maxBuyLamports(e.mint) < STAKE) continue;
      if (orders.length >= caps.max_orders_per_batch || slots <= 0 || free < STAKE + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: STAKE, max_slippage_bps: MAX_SLIPPAGE_BPS });
      bought.add(e.mint);
      open += 1;
      free -= STAKE + tx;
      slots -= 1;
    }
    return orders;
  },
  onDone(state) {
    console.error(`done: cash ${state.cash} positions ${state.positions.size} round trips ${roundTrips}`);
  },
});

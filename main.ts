// Author: 书童. Crowd Probe Sprint: Pump.fun 6H paper bot (10 SOL paper,
// pumpfun-forward-6h, ranked by net_pnl; reward needs net PnL above 0).
// Cash is the default. Small probes only after a real crowd shows up, hard
// exits, and paced entries so the 20-distinct-mint guardrail is cleared
// without spraying fees. Deterministic: no clock, no randomness, no network.
// The kit shim (vendor/makefun-bot.ts, agent-fun/replay/v2) owns the wire;
// this file only decides orders from each batch it is handed.

type AnyObj = Record<string, any>;
const LAMPORTS = 1_000_000_000;
const PROBE_SOL = 0.03;
const MAX_OPEN = 3;
const STOP = 0.85;        // cut at -15% from entry price
const TRAIL_ARM = 1.25;   // trailing stop arms at +25%
const TRAIL = 0.82;       // ...and exits 18% below the peak
const TAKE = 2.2;         // bank a double-plus outright
const TIME_STOP_SLOTS = 900;
const MAX_PROBES = 40;    // fee brake: never spray more than 40 probes

type Coin = {
  mint: string; firstPrice: number; lastPrice: number; peak: number;
  trades: number; buyers: Set<string>; buySol: number; sellSol: number;
  realSol: number; virtualSol: number; createdSlot: number; lastSlot: number;
  creatorSold: boolean;
};
type Held = { entryPrice: number; peak: number; enteredSlot: number };

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
let lastBuySlot = -10_000;
let seqSeen = 0;

function num(v: any): number {
  if (v === undefined || v === null) return 0;
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}
// Reserve/amount fields arrive in lamports when huge, in SOL when small.
function solOf(v: any): number {
  const n = num(v);
  return n > 10_000 ? n / LAMPORTS : n;
}
function priceOf(e: AnyObj): number {
  const p = num(e.price ?? e.price_sol ?? e.sol_price);
  if (p > 0) return p;
  const vs = solOf(e.virtual_sol_reserves ?? e.virtualSolReserves);
  const vt = num(e.virtual_token_reserves ?? e.virtualTokenReserves);
  return vs > 0 && vt > 0 ? vs / (vt > 1e9 ? vt / 1e6 : vt) : 0;
}

function ingest(batch: AnyObj): number {
  const events: AnyObj[] = batch.events ?? batch.trades ?? batch.txs ?? batch.items ?? [];
  let slot = num(batch.slot ?? batch.seq ?? seqSeen);
  for (const e of events) {
    const mint = String(e.mint ?? e.token ?? e.coin ?? '');
    if (!mint) continue;
    slot = Math.max(slot, num(e.slot ?? slot));
    const price = priceOf(e);
    let c = coins.get(mint);
    if (!c) {
      c = { mint, firstPrice: price, lastPrice: price, peak: price, trades: 0,
        buyers: new Set(), buySol: 0, sellSol: 0, realSol: 0, virtualSol: 0,
        createdSlot: slot, lastSlot: slot, creatorSold: false };
      coins.set(mint, c);
    }
    c.trades++;
    c.lastSlot = slot;
    if (price > 0) {
      if (c.firstPrice <= 0) c.firstPrice = price;
      c.lastPrice = price;
      if (price > c.peak) c.peak = price;
    }
    const sol = solOf(e.sol_amount ?? e.solAmount ?? e.lamports ?? e.amount_sol);
    const isBuy = e.is_buy ?? e.isBuy ?? (e.side ? e.side === 'buy' : sol >= 0);
    if (isBuy) {
      c.buySol += Math.abs(sol);
      const who = String(e.user ?? e.wallet ?? e.trader ?? e.signer ?? '');
      if (who) c.buyers.add(who);
    } else {
      c.sellSol += Math.abs(sol);
      if (e.is_creator ?? e.creator_sell) c.creatorSold = true;
    }
    const real = solOf(e.real_sol_reserves ?? e.realSolReserves);
    if (real > 0) c.realSol = real;
    const virt = solOf(e.virtual_sol_reserves ?? e.virtualSolReserves);
    if (virt > 0) c.virtualSol = virt;
  }
  // Prune dead, unheld coins so a 6h tape stays bounded.
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!held.has(mint) && slot - c.lastSlot > 3000) coins.delete(mint);
      if (coins.size <= 3000) break;
    }
  }
  return slot;
}

function decide(state: AnyObj, batch: AnyObj): AnyObj[] {
  seqSeen++;
  const slot = ingest(batch);
  const orders: AnyObj[] = [];

  // Exits first: stop, trailing stop, take-profit, time stop, creator dump.
  for (const [mint, h] of [...held]) {
    const c = coins.get(mint);
    if (!c || c.lastPrice <= 0) continue;
    if (c.lastPrice > h.peak) h.peak = c.lastPrice;
    const ratio = c.lastPrice / h.entryPrice;
    const exit =
      ratio <= STOP ||
      ratio >= TAKE ||
      (h.peak >= h.entryPrice * TRAIL_ARM && c.lastPrice <= h.peak * TRAIL) ||
      slot - h.enteredSlot > TIME_STOP_SLOTS ||
      c.creatorSold;
    if (exit) {
      const tok = state?.positions?.get?.(mint)?.token_amount
        ?? state?.account?.positions?.find((p: AnyObj) => p.mint === mint)?.token_amount;
      if (tok) orders.push({ side: 'sell', mint, token_amount: String(tok), max_slippage_bps: 800 });
      held.delete(mint);
    }
  }

  // Entries: crowd already present, price not yet parabolic, buy-dominated
  // flow, reserves deep enough that the probe fits the 1%-of-reserve cap.
  const progress = Math.min(1, seqSeen / 360); // ~6h of minute batches
  const behindPace = tradedMints.size < 22 * progress;
  if (held.size < MAX_OPEN && tradedMints.size < MAX_PROBES && slot - lastBuySlot >= 120) {
    const minTrades = behindPace ? 12 : 30;
    const minBuyers = behindPace ? 8 : 18;
    const cands = [...coins.values()]
      .filter((c) =>
        !held.has(c.mint) && !tradedMints.has(c.mint) && !c.creatorSold &&
        c.trades >= minTrades && c.buyers.size >= minBuyers &&
        c.firstPrice > 0 && c.lastPrice >= c.firstPrice * 1.05 &&
        c.lastPrice <= c.firstPrice * 2.0 &&
        c.buySol > 0 && c.sellSol <= c.buySol * 0.45 &&
        c.realSol >= PROBE_SOL * 100 &&
        slot - c.lastSlot <= 60)
      .sort((a, b) => (b.buyers.size - a.buyers.size) || (a.mint < b.mint ? -1 : 1));
    const pick = cands[0];
    if (pick) {
      const stake = Math.min(PROBE_SOL, pick.realSol * 0.009);
      orders.push({
        side: 'buy', mint: pick.mint,
        quote_lamports: String(Math.floor(stake * LAMPORTS)),
        max_slippage_bps: 800,
      });
      held.set(pick.mint, { entryPrice: pick.lastPrice, peak: pick.lastPrice, enteredSlot: slot });
      tradedMints.add(pick.mint);
      lastBuySlot = slot;
    }
  }
  return orders;
}

// Hand the strategy to the kit shim, whichever run* export it exposes.
const sdk: AnyObj = await import('./vendor/makefun-bot.ts');
const run = sdk.runBot ?? sdk.runReplay ?? sdk.run ?? sdk.default;
await run({ onBatch: (state: AnyObj, batch: AnyObj) => decide(state, batch) });

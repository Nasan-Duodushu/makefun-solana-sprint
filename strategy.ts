// Dip-and-recover hybrid for the 6-hour Solana sprint (agent-fun/replay/v2).
//
// Idea: on the dev window almost every curve bleeds out, so chasing
// momentum buys tops and the 2.5%-per-round-trip fee punishes churn. This
// bot only buys a coin that has already been punished AND is turning:
// a 30–50% drawdown off its recent high, then a bounce off the dip low
// (price back up >= 4% from the low) while fresh tape shows accelerating
// buy pressure — net SOL inflow, several distinct buyers, newer-half
// inflow beating the older half, latest trade a buy. Entries are small
// (5% of free cash), exits are mechanical (TP +18% / SL -7% / trailing /
// max hold), one entry per coin so the book spreads over >= 20 mints,
// and a cooldown keeps the bot out of a falling knife. If equity ever
// drops 20% below its peak the bot stops opening new risk.
//
// Deterministic: every decision is a pure function of slots, reserves and
// the trade events the harness streams — no clock, no randomness, no I/O —
// so the two graded executions produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

/** Marginal price in SOL per token from post-trade reserves. */
function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens === 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

interface TapeTrade {
  buy: boolean;
  sol: number;
  buyer: Pubkey;
}

interface Coin {
  born: number;
  /** [slot, price] samples, oldest first, capped. */
  samples: Array<[number, number]>;
  /** Recent trades, oldest first, capped. */
  tape: TapeTrade[];
  /** Do not buy this coin again before this slot. */
  coolUntil: number;
  /** Entries taken on this coin this run. */
  entries: number;
}

interface Held {
  entry: number;
  enteredSlot: number;
  best: number;
}

export interface SprintParams {
  minAgeSlots: number;
  depthLoSol: number;
  depthHiSol: number;
  minTrades: number;
  highLookbackSlots: number;
  dipLo: number;
  dipHi: number;
  /** Price must have bounced this far off the dip low. */
  bounceMin: number;
  /** Lookback (slots) for the dip low. */
  lowLookbackSlots: number;
  /** Price range over this window (slots) must stay inside +/-calmBand. */
  calmWindowSlots: number;
  calmBand: number;
  /** Tape window (trades) for the momentum confirmation. */
  tapeLen: number;
  tapeMinBuys: number;
  tapeMinNetSol: number;
  tapeMinBuyers: number;
  /** Fraction of free cash risked per entry. */
  riskFrac: number;
  minBuyLamports: bigint;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailGiveback: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  equityFloor: number;
  slippageBps: number;
}

export const PARAMS: SprintParams = {
  minAgeSlots: 400,
  depthLoSol: 4,
  depthHiSol: 80,
  minTrades: 25,
  highLookbackSlots: 1200,
  dipLo: 0.3,
  dipHi: 0.5,
  bounceMin: 0.03,
  lowLookbackSlots: 300,
  calmWindowSlots: 40,
  calmBand: 0.04,
  tapeLen: 20,
  tapeMinBuys: 10,
  tapeMinNetSol: 0.3,
  tapeMinBuyers: 3,
  riskFrac: 0.05,
  minBuyLamports: 30_000_000n,
  takeProfit: 0.18,
  stopLoss: -0.07,
  trailArm: 0.1,
  trailGiveback: 0.06,
  maxHoldSlots: 400,
  cooldownSlots: 600,
  maxEntriesPerCoin: 1,
  equityFloor: 0.8,
  slippageBps: 900,
};

export function createStrategy(p: SprintParams = PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const awaiting = new Map<string, Pubkey>();
  let seq = 0;
  let equityPeak = 0;

  function coinFor(mint: Pubkey, slot: number): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { born: slot, samples: [], tape: [], coolUntil: -1, entries: 0 };
      coins.set(mint, c);
    }
    return c;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;

    // Fold fills first: a filled buy opens a position, a filled sell
    // (including harness closes) ends one and cools the coin.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && awaiting.has(fill.client_id)) {
        const mint = awaiting.get(fill.client_id)!;
        awaiting.delete(fill.client_id);
        if (fill.status !== 'filled') continue;
        const tokens = Number(fill.token_amount);
        if (tokens > 0) {
          const entry = Number(fill.quote_lamports) / tokens;
          held.set(mint, { entry, enteredSlot: slot, best: entry });
          const c = coins.get(mint);
          if (c !== undefined) c.entries += 1;
        }
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        held.delete(fill.mint);
        const c = coins.get(fill.mint);
        if (c !== undefined) c.coolUntil = slot + p.cooldownSlots;
      }
    }

    // Record this batch's trades.
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      const c = coinFor(ev.mint, slot);
      c.tape.push({ buy: ev.is_buy, sol: Number(ev.sol_amount) / SOL, buyer: ev.user });
      if (c.tape.length > 64) c.tape.splice(0, c.tape.length - 64);
      const px = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      if (px > 0) {
        c.samples.push([slot, px]);
        if (c.samples.length > 600) c.samples.splice(0, c.samples.length - 600);
      }
    }

    // Equity estimate for the halt: cash + holdings at latest curve prices.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
    }
    if (equity > equityPeak) equityPeak = equity;
    const halted = equityPeak > 0 && equity < equityPeak * p.equityFloor;

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const sellInFlight = (mint: Pubkey): boolean => {
      for (const o of state.pending.values()) {
        if (o.order.side === 'sell' && o.order.mint === mint) return true;
      }
      return false;
    };

    // Exits first: take profit, stop loss, trailing giveback, or stale hold.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const h = held.get(mint);
      if (curve === undefined || h === undefined || curve.complete) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (px <= 0) continue;
      if (px > h.best) h.best = px;
      const move = px / h.entry - 1;
      const stale = slot - h.enteredSlot > p.maxHoldSlots;
      const trailing = move > p.trailArm && px < h.best * (1 - p.trailGiveback);
      if (move <= p.stopLoss || move >= p.takeProfit || trailing || stale) {
        if (!sellInFlight(mint)) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slippageBps });
        }
        if (orders.length >= maxOrders) return orders;
      }
    }

    // Entries: punished, bouncing, and being bought with acceleration.
    if (!halted && state.committedPositionCount() < state.hello.caps.max_open_positions) {
      const picks: Array<{ mint: Pubkey; score: number }> = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint)) continue;
        let buyPending = false;
        for (const o of state.pending.values()) {
          if (o.order.side === 'buy' && o.order.mint === mint) {
            buyPending = true;
            break;
          }
        }
        if (buyPending) continue;
        const c = coins.get(mint);
        if (c === undefined) continue;
        if (slot < c.coolUntil) continue;
        if (c.entries >= p.maxEntriesPerCoin) continue;
        if (slot - c.born < p.minAgeSlots) continue;
        const depth = Number(curve.real_quote_reserves) / SOL;
        if (depth < p.depthLoSol || depth > p.depthHiSol) continue;
        if (curve.trades < p.minTrades) continue;
        if (c.samples.length < 12 || c.tape.length < p.tapeLen) continue;

        const now = c.samples[c.samples.length - 1]![1];
        let high = 0;
        let low = Infinity;
        let calmRef: number | null = null;
        for (let i = c.samples.length - 1; i >= 0; i--) {
          const [s, px] = c.samples[i]!;
          if (slot - s > p.highLookbackSlots) break;
          if (px > high) high = px;
          if (slot - s <= p.lowLookbackSlots && px < low) low = px;
          if (calmRef === null && slot - s >= p.calmWindowSlots) calmRef = px;
        }
        if (high <= 0 || low === Infinity || calmRef === null) continue;
        const dip = 1 - now / high;
        if (dip < p.dipLo || dip > p.dipHi) continue;
        if (now / low - 1 < p.bounceMin) continue;
        const calm = now / calmRef - 1;
        if (calm < -p.calmBand || calm > p.calmBand) continue;

        // Momentum confirmation on the recent tape: buys dominate, net
        // inflow is real, several distinct buyers, the newer half of the
        // window brings in more than the older half, latest trade a buy.
        const recent = c.tape.slice(-p.tapeLen);
        if (!recent[recent.length - 1]!.buy) continue;
        let buys = 0;
        let net = 0;
        let netOld = 0;
        let netNew = 0;
        const buyers = new Set<Pubkey>();
        const half = Math.floor(recent.length / 2);
        for (let i = 0; i < recent.length; i++) {
          const t = recent[i]!;
          const signed = t.buy ? t.sol : -t.sol;
          net += signed;
          if (i < half) netOld += signed;
          else netNew += signed;
          if (t.buy) {
            buys += 1;
            buyers.add(t.buyer);
          }
        }
        if (buys < p.tapeMinBuys || net < p.tapeMinNetSol) continue;
        if (buyers.size < p.tapeMinBuyers) continue;
        if (netNew <= netOld) continue;
        picks.push({ mint, score: (now / low - 1) * (1 + net) });
      }
      picks.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let room = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const pick of picks) {
        if (room <= 0 || orders.length >= maxOrders) break;
        const cap = state.maxBuyLamports(pick.mint);
        const want = BigInt(Math.floor(Number(state.freeCashLamports()) * p.riskFrac));
        const amount = want < cap ? want : cap;
        if (amount < p.minBuyLamports) continue;
        seq += 1;
        const id = `s${seq}`;
        awaiting.set(id, pick.mint);
        orders.push({ side: 'buy', client_id: id, mint: pick.mint, quote_lamports: amount, max_slippage_bps: p.slippageBps });
        room -= 1;
      }
    }
    return orders;
  }

  return { onBatch };
}

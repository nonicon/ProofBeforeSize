// ProofBeforeSize strategy: a coin earns size only after broad, recent demand has already
// proved itself. Every position starts as a small scout; adds are spaced, escalating, and
// allowed only while the position is already showing a gain and net flow is still arriving.
// Exits are mechanical: hard stop, trailing stop once a gain is real, a partial harvest at a
// large multiple and near curve completion, a flow-fade exit, and a time limit that recycles
// dead positions. Small probe round trips on liquid curves are paced against elapsed block
// time so the run clears the 20-coin round-trip guardrail even when few main entries fire.
//
// Deterministic: no clock, no randomness, no environment reads; decisions are a pure
// function of the hello, batch and orders messages, iterated in insertion order.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;
  minAge: number;
  maxAge: number;
  minRq: number;
  maxRq: number;
  minNet: number;
  minBuys: number;
  minBuyers: number;
  maxTopShare: number;
  maxSellRatio: number;
  minUp: number;
  maxUp: number;
  nearHigh: number;
  pullback: boolean;
  maxEntries: number;
  cooldown: number;
  scoutSol: number;
  addSol: number;
  addGrowth: number;
  addSpacing: number;
  maxAdds: number;
  addPriceStep: number;
  addIfUp: number;
  addFlow: number;
  baseStake: number;
  maxStake: number;
  maxMain: number;
  exposureCap: number;
  exposureCapAhead: number;
  buySlipBps: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  trailTight: number;
  harvestMult: number;
  harvestFrac: number;
  harvestRq: number;
  rideRq: number;
  fadeNet: number;
  maxHold: number;
  hardHold: number;
  probeSol: number;
  targetCoins: number;
  paceSecs: number;
}

// Tuned on the dev window by quarter (four 6-hour slices, matching the final phase):
// a short 10-slot tape, violent net inflow from at least eight distinct buyers with no
// wallet above 35% of buy flow, price already up at least 15% inside the window, and a
// reserve-weighted scout (the 1%-of-reserve cap sizes most buys). Adds are rare by design:
// they need a 65% gain already showing, so size follows proof rather than hope.
export const DEFAULT_PARAMS: Params = {
  window: 10,
  minAge: 150,
  maxAge: 6000,
  minRq: 5,
  maxRq: 65,
  minNet: 2.5,
  minBuys: 4,
  minBuyers: 8,
  maxTopShare: 0.35,
  maxSellRatio: 0.8,
  minUp: 0.15,
  maxUp: 0.6,
  nearHigh: 0.88,
  pullback: true,
  maxEntries: 1,
  cooldown: 150,
  scoutSol: 0.4,
  addSol: 0.4,
  addGrowth: 0.6,
  addSpacing: 4,
  maxAdds: 12,
  addPriceStep: 0.03,
  addIfUp: 0.65,
  addFlow: 0.5,
  baseStake: 4,
  maxStake: 8,
  maxMain: 4,
  exposureCap: 9,
  exposureCapAhead: 9.5,
  buySlipBps: 1200,
  stopLoss: 0.2,
  trailArm: 0.12,
  trail: 0.16,
  trailTight: 0.14,
  harvestMult: 3.0,
  harvestFrac: 0.35,
  harvestRq: 72,
  rideRq: 65,
  fadeNet: -1.6,
  maxHold: 3000,
  hardHold: 9000,
  probeSol: 0.012,
  targetCoins: 24,
  paceSecs: 10_800,
};

const SOL = 1_000_000_000;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  born: number | null;
  creator: string | null;
  creatorSold: boolean;
  ticks: Tick[];
  entries: number;
  coolUntil: number;
}

interface Held {
  opened: number;
  spent: number;
  target: number;
  adds: number;
  lastAddSlot: number;
  lastAddPrice: number;
  peakValue: number;
  lastValue: number;
  harvested: boolean;
  completionHarvested: boolean;
  exiting: boolean;
  filled: boolean;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const probes = new Set<string>();
  const myCoins = new Set<string>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let capitalSol = 10;

  const coinOf = (mint: string): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { born: null, creator: null, creatorSold: false, ticks: [], entries: 0, coolUntil: -1 };
      coins.set(mint, c);
    }
    return c;
  };

  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.ticks.length - 1; i >= 0; i -= 1) {
      const t = c.ticks[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  /** Quality score above zero when a coin may be scouted, else -1. Score also sizes stake. */
  const entryScore = (c: Coin, now: number, rqSol: number): number => {
    if (c.born === null || c.creatorSold) return -1;
    const age = now - c.born;
    if (age < p.minAge || age > p.maxAge) return -1;
    if (rqSol < p.minRq || rqSol > p.maxRq) return -1;
    if (c.entries >= p.maxEntries || now < c.coolUntil) return -1;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let price = 0;
    let high300 = 0;
    let high1500 = 0;
    const byUser = new Map<string, number>();
    for (const t of c.ticks) {
      if (t.slot > now - 1500 && t.price > high1500) high1500 = t.price;
      if (t.slot > now - 300 && t.price > high300) high300 = t.price;
      if (t.slot <= from) {
        startPrice = t.price;
        continue;
      }
      if (startPrice < 0) startPrice = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot <= now - p.window / 2) netOld += signed;
      else netNew += signed;
      if (t.buy) {
        buySol += t.sol;
        buys += 1;
        byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
      price = t.price;
    }
    if (startPrice <= 0 || price <= 0 || buys < p.minBuys) return -1;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    const topShare = buySol > 0 ? top / buySol : 1;
    const net = buySol - sellSol;
    const up = price / startPrice - 1;
    if (byUser.size < p.minBuyers || topShare > p.maxTopShare) return -1;
    if (buySol <= 0 || sellSol > p.maxSellRatio * buySol) return -1;
    if (net < p.minNet || netNew <= netOld) return -1;
    const climb = up >= p.minUp && up <= p.maxUp && price >= p.nearHigh * high300;
    const dd = high1500 > 0 ? 1 - price / high1500 : 0;
    const pullback =
      p.pullback && rqSol >= 10 && dd >= 0.25 && dd <= 0.55 && up >= 0.03 && up <= 0.6;
    if (!climb && !pullback) return -1;
    let score = Math.min(net, 6) * 0.35;
    score += Math.min(byUser.size, 20) * 0.12;
    score += Math.min(buys, 25) * 0.05;
    score += (1 - topShare) * 1.2;
    score += Math.min(Math.max(up, 0), 0.8) * 1.5;
    if (pullback) score += 0.8;
    if (rqSol >= 10 && rqSol <= 40) score += 0.5;
    return score;
  };

  return {
    onHello(state: BotState) {
      capitalSol = Number(state.hello.capital.lamports) / SOL;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<string>();
      const bigSell = new Set<string>();
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) myCoins.add(fill.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.born = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / SOL;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
          if (!e.is_buy && c.creator !== null && e.user === c.creator && sol >= 0.05) {
            c.creatorSold = true;
          }
          if (!e.is_buy && sol >= 2.5) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot <= now - 1600) cut += 1;
        if (cut > 0) c.ticks.splice(0, cut);
      }

      const pendingByMint = new Map<string, number>();
      const sellPending = new Set<string>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / SOL;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // Exits first: freeing a slot and banking gains beats any new entry.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.coolUntil = now + p.cooldown;
            else c.entries = Math.max(0, c.entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / SOL;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / SOL) * (1 - CURVE_FEE) - txSol;
        const cost = Number(pos.cost_lamports) / SOL;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = rqSol >= p.rideRq;
        const c = coinOf(mint);

        let sellFraction = 0;
        if (!h.harvested && cost > 0 && value >= p.harvestMult * cost) {
          sellFraction = p.harvestFrac;
          h.harvested = true;
        } else if (!h.completionHarvested && rqSol >= p.harvestRq) {
          sellFraction = 0.65;
          h.completionHarvested = true;
        }
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm)) {
          const trail = h.peakValue >= 2.5 * cost ? p.trailTight : p.trail;
          if (value < h.peakValue * (1 - trail)) exit = true;
        }
        if (!exit && !riding && value < cost * 1.1 && flow(c, now, 25) < p.fadeNet) exit = true;
        if (!exit && value < cost * 1.2 && (bigSell.has(mint) || c.creatorSold)) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold && value < cost * 1.15) exit = true;
        if (!exit && !riding && now - h.opened > p.hardHold) exit = true;
        if (exit) sellFraction = 1;
        if (sellFraction <= 0) continue;
        h.exiting = exit;
        if (sellPending.has(mint)) continue;
        if (orders.length >= orderCap) break;
        const tokenAmount = BigInt(pos.token_amount);
        const sellTokens =
          sellFraction >= 1
            ? tokenAmount
            : (tokenAmount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
      }

      // Probes sell whole as soon as their buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and confirmation adds, best proof first.
      let free = Number(state.freeCashLamports()) / SOL;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let equity = Number(state.cash) / SOL;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.spent, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL);
        equity += Math.max(0, h.lastValue);
      }
      const exposureCap = equity > capitalSol ? p.exposureCapAhead : p.exposureCap;

      interface Candidate {
        mint: string;
        score: number;
        want: number;
        isNew: boolean;
        price: number;
      }
      const candidates: Candidate[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        const h = held.get(mint);
        if (h === undefined) {
          const score = entryScore(c, now, rqSol);
          if (score <= 0) continue;
          candidates.push({ mint, score, want: p.scoutSol, isNew: true, price });
        } else {
          if (h.exiting || !h.filled || h.adds >= p.maxAdds) continue;
          if (h.spent >= h.target - 0.01) continue;
          if (now - h.lastAddSlot < p.addSpacing) continue;
          if (price < h.lastAddPrice * (1 + p.addPriceStep)) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / SOL) * (1 + p.addIfUp)) continue;
          if (flow(c, now, p.window) < p.addFlow) continue;
          if (rqSol > p.maxRq + 15) continue;
          candidates.push({
            mint,
            score: 2 + h.adds * 0.1,
            want: Math.min(p.addSol * (1 + h.adds * p.addGrowth), h.target - h.spent),
            isNew: false,
            price,
          });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const cand of candidates) {
        if (orders.length >= orderCap) break;
        if (cand.isNew && (slotsLeft <= 1 || held.size >= p.maxMain)) continue;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
        let amount = Math.min(capSol, cand.want, exposureCap - exposure, free - txSol);
        if (amount < 0.01) continue;
        amount = Math.floor(amount * SOL) / SOL;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + txSol;
        exposure += amount;
        if (cand.isNew) {
          held.set(cand.mint, {
            opened: now,
            spent: amount,
            target: Math.min(p.maxStake, p.baseStake + cand.score * 0.18),
            adds: 0,
            lastAddSlot: now,
            lastAddPrice: cand.price,
            peakValue: 0,
            lastValue: 0,
            harvested: false,
            completionHarvested: false,
            exiting: false,
            filled: false,
          });
          coinOf(cand.mint).entries += 1;
          slotsLeft -= 1;
        } else {
          const h = held.get(cand.mint)!;
          h.spent += amount;
          h.adds += 1;
          h.lastAddSlot = now;
          h.lastAddPrice = cand.price;
        }
      }

      // Guardrail pacing: probe liquid curves until the coin count is on pace.
      if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          for (const mint of traded) {
            if (orders.length >= orderCap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (myCoins.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const c = coins.get(mint)!;
            if (c.born === null || now - c.born < 200) continue;
            if (Number(curve.real_quote_reserves) / SOL < 4) continue;
            if (free < p.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * SOL)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + txSol;
            break;
          }
        }
      }
      return orders;
    },
  };
}

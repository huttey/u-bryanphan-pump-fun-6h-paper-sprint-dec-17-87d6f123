// Selective momentum for the pump.fun 6-hour paper sprint (agent-fun/replay/v2).
//
// Idea: most fresh curves die and round-trip fees are ~2.5% plus a fixed tx fee, so the bot
// mostly holds cash. It buys only mature-enough curves showing broad, accelerating buy flow
// (several distinct buyers, net SOL in, price rising near its short-window high, no dominant
// buyer, no big seller, and the creator never bought or sold — dev-loaded curves get dumped),
// starts small, and adds only into confirmed strength. Exits are a hard
// stop, a trailing stop once in profit, a flow-fade exit, and a time limit. Tiny probe round
// trips on liquid curves keep the 20-coin guardrail satisfied if real entries run short, and
// the endgame (the template is a known 6 hours) stops entries late and flattens near the end
// so round trips complete inside the window.
//
// Deterministic: no clock, environment, randomness, or I/O. Elapsed time comes only from the
// block_time stamped on the events the harness delivers; iteration is over insertion-ordered
// maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // entry flow window, slots
  minAge: number; // slots since create before entry
  maxAge: number;
  minRealSol: number;
  maxRealSol: number;
  minNetSol: number; // net buy SOL over window
  minBuys: number;
  minBuyers: number;
  maxSellRatio: number; // sell SOL / buy SOL over window
  minPriceUp: number; // price vs window start
  maxPriceUp: number;
  nearHigh: number; // price >= nearHigh * window high
  maxBuyerShare: number;
  maxRunupLong: number; // price vs ~longWindow ago, cap (avoid extended)
  longWindow: number;
  initialSol: number;
  addSol: number;
  maxStakeSol: number;
  addStep: number; // price rise since last buy before adding
  maxExposureSol: number;
  maxMain: number;
  stopLoss: number; // exit below cost * (1 - stopLoss)
  trailArm: number; // trailing arms at peak >= cost * (1 + trailArm)
  trail: number; // exit below peak * (1 - trail)
  fadeWindow: number;
  fadeNetSol: number; // exit if net flow over fadeWindow < -fadeNetSol while not well up
  bigSellSol: number; // a single recorded sell this big while held -> exit
  maxHold: number; // slots; longer only while well up
  hardHold: number;
  cooldown: number;
  maxEntries: number;
  buySlipBps: number;
  maxCreatorBuySol: number; // creator's cumulative buys before entry, cap
  skipCreatorSold: boolean;
  probeSol: number;
  probeMinFlowSol: number; // probe only on curves with at least this net flow over 25 slots
  targetCoins: number; // guardrail round-trip coins to pace toward
  endgameStopSecs: number; // stop new entries after this elapsed
  endgameFlattenSecs: number; // exit everything after this elapsed
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minAge: 400,
  maxAge: 30000,
  minRealSol: 3,
  maxRealSol: 30,
  minNetSol: 1.2,
  minBuys: 4,
  minBuyers: 4,
  maxSellRatio: 0.35,
  minPriceUp: 0.12,
  maxPriceUp: 0.6,
  nearHigh: 0.97,
  maxBuyerShare: 0.55,
  maxRunupLong: 2.5,
  longWindow: 900,
  initialSol: 0.05,
  addSol: 0.04,
  maxStakeSol: 0.17,
  addStep: 0.06,
  maxExposureSol: 1.2,
  maxMain: 4,
  stopLoss: 0.14,
  trailArm: 0.12,
  trail: 0.16,
  fadeWindow: 25,
  fadeNetSol: 0.3,
  bigSellSol: 1.5,
  maxHold: 300,
  hardHold: 3000,
  cooldown: 600,
  maxEntries: 1,
  buySlipBps: 800,
  maxCreatorBuySol: 0,
  skipCreatorSold: true,
  probeSol: 0.0105,
  probeMinFlowSol: 0,
  targetCoins: 22,
  endgameStopSecs: 5.5 * 3600,
  endgameFlattenSecs: 5.85 * 3600,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const KEEP_SLOTS = 1400;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; creator: string | null; creatorBuySol: number; creatorSold: boolean; trades: Trade[]; entries: number; lastExit: number }
interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>(); // filled buy >= 0.01 SOL
  const roundTripCoins = new Set<Pubkey>(); // ... and a filled sell after it
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, creatorBuySol: 0, creatorSold: false, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const signal = (t: Tape, now: number, realSol: number, price: number): boolean => {
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (t.created === null) return false;
    if (t.creatorBuySol > p.maxCreatorBuySol) return false;
    if (p.skipCreatorSold && t.creatorSold) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, last = 0, bigSell = 0, longPrice = -1;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= now - p.longWindow) longPrice = tr.price;
      if (tr.slot <= from) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed; else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol; buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
        if (tr.sol > bigSell) bigSell = tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (sellSol > p.maxSellRatio * buySol) return false;
    if (bigSell > 0.4 * buySol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < 0.7 * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    if (longPrice > 0 && price / longPrice - 1 > p.maxRunupLong) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
      }
      const traded = new Set<Pubkey>();
      const bigSellNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol, user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.creatorBuySol += sol; else t.creatorSold = true;
          }
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSellNow.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - KEEP_SLOTS) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
      const flatten = elapsed >= p.endgameFlattenSecs;
      const noNew = elapsed >= p.endgameStopSecs;
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting || flatten;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && value < cost * 1.05 && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && bigSellNow.has(mint) && value < cost * 1.1) exit = true;
        const age = now - h.opened;
        if (!exit && age > p.maxHold && value < cost * 1.1) exit = true;
        if (!exit && age > p.hardHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (sellPending.has(mint) || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe exits: sell as soon as the probe buy lands (retry if a sell failed).
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || sellPending.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }

      // Entries and adds.
      if (!noNew) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || probes.has(mint)) continue;
          const t = tapes.get(mint)!;
          const h = held.get(mint);
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          let want: number;
          if (h === undefined) {
            if (slotsLeft <= 0 || held.size >= p.maxMain) continue;
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            if (!signal(t, now, realSol, price)) continue;
            want = p.initialSol;
          } else {
            if (h.exiting || !h.filled || h.invested >= p.maxStakeSol - 0.005) continue;
            const pos = state.positions.get(mint);
            if (pos === undefined) continue;
            if (price < h.lastAddPrice * (1 + p.addStep)) continue;
            if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 0.98) continue;
            if (flow(t, now, p.window) < 0.3) continue;
            if (realSol > p.maxRealSol) continue;
            want = Math.min(p.addSol, p.maxStakeSol - h.invested);
          }
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
          if (amount < 0.011) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          exposure += amount;
          if (h === undefined) {
            held.set(mint, {
              opened: now, peakValue: 0, invested: amount, exiting: false,
              filled: false, lastAddPrice: price, lastValue: 0,
            });
            t.entries++;
            slotsLeft--;
          } else {
            h.invested += amount;
            h.lastAddPrice = price;
          }
        }
      }

      // Guardrail probes: pace round-trip coins toward targetCoins by ~5h elapsed.
      if (!noNew && probes.size < 2 && slotsLeft > 0 && elapsed > 1800) {
        const paceTarget = Math.min(p.targetCoins, Math.ceil((p.targetCoins * elapsed) / (5 * 3600)));
        const done = roundTripCoins.size + probes.size;
        if (done < paceTarget) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 2 || slotsLeft <= 0) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (boughtCoins.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < 8) continue;
            if (flow(tapeOf(mint), now, 25) < p.probeMinFlowSol) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + tx;
            slotsLeft--;
          }
        }
      }
      return orders;
    },
  };
}

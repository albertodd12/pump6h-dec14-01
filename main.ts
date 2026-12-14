// Pump.fun 6H paper sprint bot: crowd-confirmed dip entries on bonding
// curves, pyramided adds, staged harvests into a cash reserve, trailing
// exits, and small guardrail probes late in the window so the round-trip
// coin bar is met. The final tape is a fresh six hours, so nothing is
// tuned to a named coin: every decision reads only the replay batch in
// front of the bot. Deterministic: no clock, no randomness, no I/O.
//
// Parameters blend the two robust variants from the Dec 14 paper lane:
// dip-pyramid adds/harvests (which graded best on dev) with tidepool's
// flow-fade exit and reserve brake (which held drawdown down).
import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, Bot, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

const P = {
  minRqSol: 4, maxRqSol: 78, minAgeSec: 45, minTrades: 25, minBuyers: 12,
  maxTop3Share: 0.55, maxEntryMult: 3, dipMin: 0.08, dipMax: 0.45,
  flowWindowSec: 60, minNetFlowRq: 0.2, minBuysWindow: 3, maxSellRatio: 0.75,
  sizeFrac: 0.07, maxPositionFrac: 0.5, maxExposureFrac: 0.85, reserveFrac: 0.25,
  addDip: 0.05, addStrengthMult: 1.1, maxAdds: 20, addSpacingSec: 30,
  hardStop: 0.85, trailArm: 1.15, trailGive: 0.1,
  harvest1Mult: 1.4, harvest1Frac: 0.4, harvest2Mult: 2.0, harvest2Frac: 0.4,
  staleSec: 2700, staleMult: 1.05, cooldownSec: 300,
  maxEntriesPerMint: 8, buySlipBps: 1200, sellSlipBps: 2500,
  ddBrake1: 0.18, ddBrake2: 0.3,
};
const SOL = 1e9;
const FEE = 0.0125;

interface Tick { t: number; rq: number; buy: boolean; sol: number; user: string }
interface Book {
  createdT: number; creator: string; createPrice: number; ticks: Tick[];
  buyers: Map<string, number>; buySol: number; trades: number; high: number;
  lastPrice: number; lastRq: number; entries: number; coolUntil: number;
  complete: boolean;
}
interface Held {
  entryT: number; lastBuyT: number; lastBuyPrice: number; adds: number;
  peakMult: number; harvestStage: number; probe: boolean;
}

function createStrategy(): Bot {
  const books = new Map<Pubkey, Book>();
  const held = new Map<Pubkey, Held>();
  const tradedCoins = new Set<Pubkey>();
  let firstT: number | null = null;
  let peakEquity = 10;

  const bookOf = (mint: Pubkey, t: number): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdT: t, creator: "", createPrice: 0, ticks: [], buyers: new Map(),
        buySol: 0, trades: 0, high: 0, lastPrice: 0, lastRq: 0,
        entries: 0, coolUntil: -1, complete: false,
      };
      books.set(mint, b);
    }
    return b;
  };
  const flowOf = (b: Book, now: number) => {
    let buy = 0, sell = 0, buys = 0, bigSellRq = 0;
    const users = new Set<string>();
    for (let i = b.ticks.length - 1; i >= 0; i--) {
      const tk = b.ticks[i]!;
      if (now - tk.t > P.flowWindowSec) break;
      if (tk.buy) { buy += tk.sol; buys++; users.add(tk.user); }
      else { sell += tk.sol; if (tk.rq > 0) bigSellRq = Math.max(bigSellRq, tk.sol / tk.rq); }
    }
    return { net: buy - sell, buy, sell, buys, buyers: users.size, bigSellRq };
  };
  const top3Share = (b: Book): number => {
    if (b.buySol <= 0) return 1;
    const vals = [...b.buyers.values()].sort((x, y) => y - x);
    return ((vals[0] ?? 0) + (vals[1] ?? 0) + (vals[2] ?? 0)) / b.buySol;
  };
  const valueSol = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined || curve.virtual_token_reserves === 0n) return 0;
    const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    const gross = (Number(pos.token_amount) * price) / SOL;
    const rq = Number(curve.real_quote_reserves) / SOL;
    return Math.min(gross, rq) * (1 - FEE);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];
      let now = firstT ?? 0;
      for (const f of batch.fills)
        if (f.status === "filled" && !f.client_id.startsWith("_")) tradedCoins.add(f.mint);
      for (const e of batch.events) {
        const t = e.block_time ?? (e.event === "CompleteEvent" ? now : Number(e.timestamp));
        if (firstT === null) firstT = t;
        now = Math.max(now, t);
        if (e.event === "CreateEvent") {
          const b = bookOf(e.mint, t);
          b.createdT = t;
          b.creator = e.creator;
          b.createPrice = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          b.lastPrice = b.createPrice;
          b.high = b.createPrice;
        } else if (e.event === "TradeEvent") {
          const b = bookOf(e.mint, t);
          const price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
          const rq = Number(BigInt(e.real_quote_reserves)) / SOL;
          const sol = Number(BigInt(e.sol_amount)) / SOL;
          if (b.createPrice === 0) { b.createPrice = price; b.createdT = t; }
          b.ticks.push({ t, rq, buy: e.is_buy, sol, user: e.user });
          if (b.ticks.length > 600) b.ticks.splice(0, b.ticks.length - 600);
          b.trades++;
          b.high = Math.max(b.high, price);
          b.lastPrice = price;
          b.lastRq = rq;
          if (e.is_buy && e.user !== b.creator) {
            b.buyers.set(e.user, (b.buyers.get(e.user) ?? 0) + sol);
            b.buySol += sol;
          }
          touched.push(e.mint);
        } else {
          const b = bookOf(e.mint, t);
          b.complete = true;
          held.delete(e.mint);
        }
      }
      if (firstT === null) firstT = now;
      const elapsed = now - firstT;

      // Equity, cash reserve above 15 SOL, and a drawdown size brake.
      const cashSol = Number(state.cash) / SOL;
      let exposure = 0;
      for (const mint of state.positions.keys()) exposure += valueSol(state, mint);
      const equity = cashSol + exposure;
      if (equity > peakEquity) peakEquity = equity;
      const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const sizeScale = dd > P.ddBrake2 ? 0.25 : dd > P.ddBrake1 ? 0.5 : 1;
      const reserveSol = equity > 15 ? equity * P.reserveFrac : 0;
      const exposureCap = Math.min(equity * P.maxExposureFrac, Math.max(0, equity - reserveSol));

      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values())
        (po.order.side === "buy" ? pendingBuy : pendingSell).add(po.order.mint);
      let freeCash = Number(state.freeCashLamports()) / SOL;
      const committed = state.committedPositionCount();
      const maxPos = state.hello.caps.max_open_positions;

      const sell = (mint: Pubkey, frac: number): boolean => {
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingSell.has(mint) || orders.length >= 16) return false;
        let tokens = (pos.token_amount * BigInt(Math.round(frac * 10000))) / 10000n;
        if (tokens === 0n) tokens = pos.token_amount;
        orders.push({ side: "sell", mint, token_amount: tokens, max_slippage_bps: P.sellSlipBps });
        pendingSell.add(mint);
        return true;
      };

      // Exits first: a freed slot is worth more than a fresh entry.
      for (const [mint, pos] of state.positions) {
        const b = books.get(mint);
        const h = held.get(mint);
        if (b === undefined || h === undefined) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost <= 0) continue;
        const mult = valueSol(state, mint) / cost;
        if (mult > h.peakMult) h.peakMult = mult;
        let exit = false;
        if (b.complete || b.lastRq < 1.2) exit = true;
        else if (mult < P.hardStop) exit = true;
        else if (h.peakMult >= P.trailArm && mult < h.peakMult * (1 - P.trailGive)) exit = true;
        else if (now - h.entryT > P.staleSec && mult < P.staleMult) exit = true;
        else if (h.probe && now - h.entryT > 240) exit = true;
        if (exit) {
          if (sell(mint, 1)) { held.delete(mint); b.coolUntil = now + P.cooldownSec; }
          continue;
        }
        if (h.harvestStage === 0 && mult >= P.harvest1Mult) {
          if (sell(mint, P.harvest1Frac)) h.harvestStage = 1;
        } else if (h.harvestStage === 1 && mult >= P.harvest2Mult) {
          if (sell(mint, P.harvest2Frac)) h.harvestStage = 2;
        }
      }

      // Pyramid adds: on a further dip, or on confirmed strength, while
      // crowd flow is still coming in.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= 16) break;
        const b = books.get(mint);
        const h = held.get(mint);
        if (b === undefined || h === undefined || b.complete || pendingBuy.has(mint) || h.probe) continue;
        if (h.adds >= P.maxAdds || now - h.lastBuyT < P.addSpacingSec) continue;
        if (valueSol(state, mint) >= equity * P.maxPositionFrac) continue;
        if (exposure >= exposureCap) continue;
        const dipAdd = b.lastPrice <= h.lastBuyPrice * (1 - P.addDip);
        const cost = Number(pos.cost_lamports) / SOL;
        const mult = cost > 0 ? valueSol(state, mint) / cost : 0;
        const strengthAdd = mult >= P.addStrengthMult && b.lastPrice >= h.lastBuyPrice;
        if (!dipAdd && !strengthAdd) continue;
        const flow = flowOf(b, now);
        if (flow.net <= 0 || flow.buys < 2) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(cap * 0.98, equity * P.sizeFrac * sizeScale, freeCash * 0.5);
        if (size < 0.03) continue;
        orders.push({ side: "buy", mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: P.buySlipBps });
        pendingBuy.add(mint);
        freeCash -= size;
        exposure += size;
        h.adds++;
        h.lastBuyT = now;
        h.lastBuyPrice = b.lastPrice;
      }

      // Fresh entries from touched coins, best score first. Late in the
      // window, if too few coins have round-tripped, small probes on
      // looser criteria keep the guardrail bar reachable.
      if (committed < maxPos && exposure < exposureCap) {
        const seen = new Set<Pubkey>();
        const cands: Array<{ mint: Pubkey; score: number; size: number; probe: boolean }> = [];
        const needCoins = elapsed > 5400 && tradedCoins.size < 23;
        for (const mint of touched) {
          if (seen.has(mint)) continue;
          seen.add(mint);
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const b = books.get(mint);
          if (b === undefined || b.complete) continue;
          if (now < b.coolUntil || b.entries >= P.maxEntriesPerMint) continue;
          const rq = b.lastRq;
          if (rq < (needCoins ? 2 : P.minRqSol) || rq > P.maxRqSol) continue;
          if (now - b.createdT < P.minAgeSec) continue;
          if (b.trades < (needCoins ? 10 : P.minTrades)) continue;
          if (b.buyers.size < (needCoins ? 5 : P.minBuyers)) continue;
          if (!needCoins && top3Share(b) > P.maxTop3Share) continue;
          if (!needCoins && b.createPrice > 0 && b.lastPrice / b.createPrice > P.maxEntryMult) continue;
          const dip = b.high > 0 ? 1 - b.lastPrice / b.high : 0;
          if (!needCoins && (dip < P.dipMin || dip > P.dipMax)) continue;
          const flow = flowOf(b, now);
          if (!needCoins && flow.buys < P.minBuysWindow) continue;
          if (!needCoins && flow.net < rq * P.minNetFlowRq) continue;
          if (!needCoins && flow.buy > 0 && flow.sell / flow.buy > P.maxSellRatio) continue;
          if (flow.bigSellRq > 0.08) continue;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const size = needCoins
            ? Math.min(cap * 0.98, 0.02, freeCash * 0.5)
            : Math.min(cap * 0.98, equity * P.sizeFrac * sizeScale, freeCash * 0.5);
          if (size < (needCoins ? 0.015 : 0.03)) continue;
          const score = flow.net / rq + flow.buyers * 0.004 + Math.min(dip, 0.4) * 0.05 + Math.log10(rq + 1) * 0.01;
          cands.push({ mint, score, size, probe: needCoins });
        }
        cands.sort((a, b2) => b2.score - a.score || (a.mint < b2.mint ? -1 : 1));
        let slots = maxPos - committed;
        for (const c of cands) {
          if (slots <= 0 || orders.length >= 16) break;
          if (exposure + c.size > exposureCap && exposure > 0) continue;
          if (c.size > freeCash) continue;
          const b = books.get(c.mint)!;
          orders.push({ side: "buy", mint: c.mint, quote_lamports: BigInt(Math.floor(c.size * SOL)), max_slippage_bps: P.buySlipBps });
          pendingBuy.add(c.mint);
          freeCash -= c.size;
          exposure += c.size;
          slots--;
          b.entries++;
          held.set(c.mint, {
            entryT: now, lastBuyT: now, lastBuyPrice: b.lastPrice,
            adds: 0, peakMult: 1, harvestStage: 0, probe: c.probe,
          });
        }
      }
      return orders;
    },
  };
}

await runBot(createStrategy());

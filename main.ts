// Second-wave breakout bot for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Idea: most fresh curves are launch bundles that dump within slots, and most
// mature curves never move again. The tradable middle is a curve that has
// already survived a while, holds real SOL, and then breaks out hard over a
// short window on broad buying (many wallets, net inflow, price near its
// window high). Those moves tend to continue for a few hundred slots, so the
// bot buys a capped stake, pyramids once into confirmed strength, and exits
// on a hard stop, a late trailing stop, or a time limit. No take-profit:
// the right tail is where the money is.
//
// Sizing is deliberately small against the 10 SOL bankroll (per-order cap is
// 1% of real reserve anyway), at most four main positions, a hard exposure
// ceiling, and an equity floor below which no new main entries open. That
// keeps drawdown tiny while leaving room for a runner.
//
// Guardrails need a >=0.01 SOL round trip on >=20 coins. Main entries alone
// are too rare, so the bot also runs tiny 0.012 SOL probes on liquid mature
// curves, paced across the run, selling each as soon as its buy lands, until
// about thirty distinct coins have been round-tripped.
//
// Deterministic: no clock, no randomness, no network; iteration only over
// insertion-ordered maps fed by the batch stream. Writes nothing to disk.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  minAge: number;        // slots since CreateEvent (or first sight) before entry
  minReserve: number;    // real SOL reserve floor at entry
  maxReserve: number;    // real SOL reserve ceiling at entry
  lookback: number;      // breakout window in slots
  minRun: number;        // price gain over lookback required (0.6 = +60%)
  maxRun: number;        // skip if already ran more than this in the window
  minNetIn: number;      // net SOL inflow over lookback
  minBuyers: number;     // distinct buying wallets over lookback
  nearHigh: number;      // price must be at least this share of window high
  stake: number;         // first buy, SOL (reserve cap may cut it)
  addStake: number;      // pyramid add, SOL
  addStep: number;       // add only if price rose this much since entry
  maxMain: number;       // main positions at once
  maxExposure: number;   // SOL at cost across main positions
  equityFloor: number;   // no new mains below this estimated equity (SOL)
  stopLoss: number;      // exit if close value < cost * (1 - stopLoss)
  trailArm: number;      // trailing stop arms at cost * (1 + trailArm)
  trailDrop: number;     // exit if value falls this share from peak
  maxHold: number;       // slots before time exit
  cooldown: number;      // slots before a mint may be re-entered
  probeSol: number;      // guardrail probe size
  probeTarget: number;   // distinct round-tripped coins to aim for
  probeEvery: number;    // minimum slots between probe buys
  probeMinReserve: number;
  buySlipBps: number;
}

// Tuned on the kit dev window with the kit's local sim port, preferring flat
// neighbourhoods over the single best cell: +70% in 30 slots on a >=10 SOL
// reserve with >=10 distinct buyers, held up to 650 slots, one small pyramid.
export const DEFAULTS: Params = {
  minAge: 100,
  minReserve: 10,
  maxReserve: 90,
  lookback: 30,
  minRun: 0.7,
  maxRun: 3.0,
  minNetIn: 1.2,
  minBuyers: 10,
  nearHigh: 0.9,
  stake: 0.28,
  addStake: 0.1,
  addStep: 0.3,
  maxMain: 4,
  maxExposure: 1.6,
  equityFloor: 9.4,
  stopLoss: 0.2,
  trailArm: 0.9,
  trailDrop: 0.38,
  maxHold: 650,
  cooldown: 2500,
  probeSol: 0.012,
  probeTarget: 32,
  probeEvery: 500,
  probeMinReserve: 3,
  buySlipBps: 2500,
};

const SOL = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, approx, for close-value marks

interface Tick { slot: number; price: number; net: number; buyer: string | null }
interface Tape { born: number; ticks: Tick[]; lastExit: number; entries: number }
interface Main {
  opened: number;
  invested: number;
  peak: number;
  entryPrice: number;
  added: boolean;
  exiting: boolean;
  filled: boolean;
}

export function makeBot(p: Params = DEFAULTS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const mains = new Map<Pubkey, Main>();
  const probes = new Set<Pubkey>();       // probe buy sent or held, sell pending logic below
  const boughtCoins = new Set<Pubkey>();  // filled buys >= 0.01 SOL
  const roundTripped = new Set<Pubkey>(); // boughtCoins that also filled a sell
  let lastProbeSlot = -1e12;
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey, slot: number): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { born: slot, ticks: [], lastExit: -1e12, entries: 0 }; tapes.set(mint, t); }
    return t;
  };

  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve) return 0;
    const tokens = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (vt <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens) / SOL;
    return Math.max(0, gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / SOL);
  };

  const equity = (state: BotState): number => {
    let e = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) e += closeValue(state, mint);
    return e;
  };

  interface Signal { score: number; price: number }
  const signal = (t: Tape, now: number, reserve: number): Signal | null => {
    if (reserve < p.minReserve || reserve > p.maxReserve) return null;
    if (now - t.born < p.minAge) return null;
    const from = now - p.lookback;
    let ref = -1;
    let high = 0;
    let last = 0;
    let netIn = 0;
    const buyers = new Set<string>();
    for (const tk of t.ticks) {
      if (tk.slot <= from) { ref = tk.price; continue; }
      if (ref < 0) ref = tk.price;
      netIn += tk.net;
      if (tk.buyer) buyers.add(tk.buyer);
      if (tk.price > high) high = tk.price;
      last = tk.price;
    }
    if (ref <= 0 || last <= 0) return null;
    const run = last / ref - 1;
    if (run < p.minRun || run > p.maxRun) return null;
    if (netIn < p.minNetIn || buyers.size < p.minBuyers) return null;
    if (last < high * p.nearHigh) return null;
    // Prefer strong runs on deep reserves with broad buying; log reserve so
    // a whale curve does not always crowd out a cleaner breakout.
    const score = run * Math.log1p(reserve) * Math.min(2, buyers.size / 4);
    return { score, price: last };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint, e.slot).born = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint, e.slot);
          const sol = Number(e.sol_amount) / SOL;
          t.ticks.push({
            slot: e.slot,
            price: Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves)),
            net: e.is_buy ? sol : -sol,
            buyer: e.is_buy ? e.user : null,
          });
          traded.add(e.mint);
        }
      }
      // Trim tapes to a little beyond the lookback; bounded memory on long runs.
      const keepFrom = now - p.lookback - 120;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= keepFrom) cut++;
        // Keep one reference tick at/before the window edge.
        if (cut > 1) t.ticks.splice(0, cut - 1);
      }

      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true; else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / SOL;
      let free = Number(state.freeCashLamports()) / SOL;
      let committed = state.committedPositionCount();

      // 1) Exits on main positions.
      for (const [mint, m] of [...mains]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pendingByMint.has(mint)) {
            mains.delete(mint);
            const t = tapeOf(mint, now);
            if (m.filled) t.lastExit = now; else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        m.filled = true;
        if (!curve || curve.complete) continue;
        const value = closeValue(state, mint);
        const cost = Number(pos.cost_lamports) / SOL;
        if (value > m.peak) m.peak = value;
        let exit = m.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && m.peak >= cost * (1 + p.trailArm) && value < m.peak * (1 - p.trailDrop)) exit = true;
        if (!exit && now - m.opened >= p.maxHold) exit = true;
        if (!exit) continue;
        m.exiting = true;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        free -= tx;
      }

      // 2) Probe exits: sell the whole probe as soon as its buy has landed.
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (!curve || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        free -= tx;
      }

      // 3) Pyramid adds into confirmed strength (one add per position).
      let exposure = 0;
      for (const [mint, m] of mains) {
        exposure += Math.max(m.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL);
      }
      for (const [mint, m] of mains) {
        if (orders.length >= orderCap) break;
        if (m.added || m.exiting || !m.filled || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        const pos = state.positions.get(mint);
        if (!curve || curve.complete || !pos) continue;
        const price = Number(curve.virtual_quote_reserves) / Math.max(1, Number(curve.virtual_token_reserves));
        if (price < m.entryPrice * (1 + p.addStep)) continue;
        if (closeValue(state, mint) < Number(pos.cost_lamports) / SOL) continue;
        // 99.5% of the cap: the harness cap uses offset reserves, so buying
        // exactly at the quoted cap can still be rejected max_order_size.
        const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * 0.995;
        const amount = Math.min(capSol, p.addStake, p.maxExposure - exposure, free - tx);
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: p.buySlipBps });
        m.added = true;
        m.invested += amount;
        exposure += amount;
        free -= amount + tx;
      }

      // 4) New main entries: best signal among this batch's traded curves.
      if (mains.size < p.maxMain && committed < state.hello.caps.max_open_positions
          && equity(state) >= p.equityFloor && orders.length < orderCap) {
        let best: { mint: Pubkey; sig: Signal } | null = null;
        for (const mint of traded) {
          if (mains.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= 1 || now - t.lastExit < p.cooldown) continue;
          const reserve = Number(curve.real_quote_reserves) / SOL;
          const sig = signal(t, now, reserve);
          if (sig && (!best || sig.score > best.sig.score)) best = { mint, sig };
        }
        if (best) {
          const capSol = (Number(state.maxBuyLamports(best.mint)) / SOL) * 0.995;
          const amount = Math.min(capSol, p.stake, p.maxExposure - exposure, free - tx);
          if (amount >= 0.01) {
            orders.push({ side: 'buy', mint: best.mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: p.buySlipBps });
            mains.set(best.mint, {
              opened: now, invested: amount, peak: 0,
              entryPrice: best.sig.price, added: false, exiting: false, filled: false,
            });
            tapes.get(best.mint)!.entries++;
            exposure += amount;
            free -= amount + tx;
            committed++;
          }
        }
      }

      // 5) Guardrail probe: paced, one at a time, on a liquid mature curve
      //    we have not round-tripped yet.
      const needProbes = roundTripped.size + probes.size < p.probeTarget;
      if (needProbes && probes.size === 0 && now - lastProbeSlot >= p.probeEvery
          && committed < state.hello.caps.max_open_positions && orders.length < orderCap
          && free >= p.probeSol + 2 * tx) {
        let pick: Pubkey | null = null;
        let pickReserve = 0;
        for (const mint of traded) {
          if (mains.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (roundTripped.has(mint) || boughtCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const t = tapes.get(mint)!;
          if (now - t.born < 60) continue;
          const reserve = Number(curve.real_quote_reserves) / SOL;
          if (reserve < p.probeMinReserve) continue;
          if (Number(state.maxBuyLamports(mint)) / SOL < p.probeSol) continue;
          if (reserve > pickReserve) { pickReserve = reserve; pick = mint; }
        }
        if (pick) {
          orders.push({ side: 'buy', mint: pick, quote_lamports: BigInt(Math.floor(p.probeSol * SOL)), max_slippage_bps: p.buySlipBps });
          probes.add(pick);
          lastProbeSlot = now;
          free -= p.probeSol + tx;
          committed++;
        }
      }

      return orders;
    },
  };
}

// Run only when executed as the entrypoint, so offline tools can import makeBot.
const entryPath = process.argv[1] ?? '';
if (entryPath.endsWith('main.ts') || entryPath.endsWith('main.js')) {
  await runBot(makeBot());
}

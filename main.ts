// Pump.fun 6H Paper Sprint (Dec 16) bot: selective trend rider.
// Coordinator check: deterministic, no network, trend rider not scalper.
//
// Six hours of bonding-curve replay, 10 SOL of paper capital, ranked
// by net PnL. Guardrails: a round trip of at least 0.01 SOL on at
// least 20 distinct coins, and maximum drawdown of 50% or less. A
// prize needs net PnL above simply holding cash.
//
// The fee math decides the strategy. A round trip pays roughly
// 1.25% of curve fees on each side (protocol + creator) plus a fixed
// transaction fee per order, so a scalper churning two-percent moves
// bleeds to death with certainty. The winners of these sprints are
// trend riders. This bot therefore trades rarely and deliberately:
//
//   * Main entries only buy a pullback inside a confirmed uptrend:
//     a coin with real reserve behind it, up strongly over roughly
//     half an hour, dipping a few percent from its recent peak
//     instead of going vertical, with broad recent participation
//     (many distinct buyers, buy volume in the majority, no single
//     whale sell dominating), reserve not draining, and no
//     capitulation in progress. Chasing the vertical leg itself is
//     buying somebody else's exit, so it is never an entry.
//   * At most four main positions, one buy per scan, a cooldown
//     between buys, size scaled by signal quality and capped under
//     the harness limit of 1% of real reserve. A coin, once bought,
//     is never re-entered: a second bite at the same curve is how a
//     good first trade gets given back.
//   * Exits are layered: a hard stop, staged take-profits, a
//     trailing stop that widens once a coin has doubled so genuine
//     moons can run, a momentum-flip exit when flow turns to
//     distribution, and time stops for anything going sideways.
//     Near the end of the window everything is closed by the bot
//     itself so round trips are banked, not left to the flatten.
//   * The 20-coin guardrail is paced, not panicked. Distinct-coin
//     round trips are tracked against a 25-coin target spread over
//     the window; when progress falls behind pace, small probe buys
//     pick liquid, actively traded coins under relaxed filters and
//     exit within minutes. Probes are insurance and stay tiny --
//     their job is the guardrail, not the PnL. Late in the window
//     with the bar still unmet, probe filters relax further: a
//     mediocre round trip beats ranking below every entry that met
//     the bar.
//
// Deterministic: no clock, no randomness, no network, no
// environment. Slot counts stand in for time (about 2.5 slots per
// second on Solana mainnet).

import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, OrderInput } from './vendor/makefun-bot.ts';

// --- time, in slots ------------------------------------------------------
const SLOTS_6M = 900; // about six minutes
const SLOTS_30M = 4500; // about thirty minutes
const WINDOW_SLOTS = 54_000; // the six-hour final window
const SCAN_EVERY_SLOTS = 75; // entry scans run on a cadence, not per slot
const PRUNE_EVERY_SLOTS = 3000;

// --- main entries --------------------------------------------------------
const MAX_MAIN_POSITIONS = 4; // leaves a position slot free for probes
const BUY_COOLDOWN_SLOTS = 300;
const MIN_RESERVE_SOL = 4; // below this the curve is a puddle
const MAX_RESERVE_SOL = 65; // near completion the curve is someone else's
const MIN_AGE_SLOTS = 1500; // about ten minutes: younger is a coin flip
const MAX_AGE_SLOTS = 45_000;
const MIN_MOMENTUM_30M = 0.18; // up at least 18% over the lookback
const MAX_MOMENTUM_30M = 3; // already tripled: the move is over
const PULLBACK_MIN = -0.28; // dip, not collapse
const PULLBACK_MAX = -0.03; // must actually be dipping
const MAX_RECENT_DROP = -0.15; // six-minute capitulation filter
const MIN_FLOW_TRADES = 12;
const MIN_FLOW_BUYERS = 7;
const MIN_BUY_SHARE = 0.52;
const MAX_WHALE_SELL_SHARE = 0.25;
const BASE_SIZE_SOL = 0.06;
const MAX_EXTRA_SIZE_SOL = 0.1;

// --- exits ---------------------------------------------------------------
const HARD_STOP = 0.88; // exit at -12% versus cost
const TRAIL_ARM = 1.15; // trailing stop arms at +15%
const TRAIL_GIVEBACK = 0.14; // ... exits 14% below peak
const TRAIL_GIVEBACK_MOON = 0.28; // wider once a coin has doubled
const TAKE_PROFITS: Array<[number, number]> = [
  [1.3, 0.35], // at +30% bank 35%
  [1.8, 0.4], // at +80% bank 40% of the remainder
];
const TIME_STOP_SLOTS = 9000; // about an hour sideways is enough
const TIME_STOP_MAX_RATIO = 1.05;

// --- guardrail probes ----------------------------------------------------
const PROBE_COOLDOWN_SLOTS = 350;
const PROBE_SIZE = 14_000_000n; // 0.014 SOL, above the 0.01 round-trip bar
const PROBE_TAKE = 1.04;
const PROBE_STOP = 0.965;
const PROBE_MAX_HOLD_SLOTS = 750;
const DISTINCT_TARGET = 25; // aim past the 20-coin bar
const DISTINCT_BAR = 20;

// --- order parameters ----------------------------------------------------
const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 1200; // exits must fill
const MIN_ORDER_LAMPORTS = 12_000_000n; // below a useful round trip

interface Checkpoint {
  slot: number;
  price: number; // lamports per token unit, virtual reserves ratio
  reserveSol: number;
}

interface RecentTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinTrack {
  firstSlot: number;
  lastTradeSlot: number;
  checkpoints: Checkpoint[];
  recent: RecentTrade[];
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  tpStage: number;
  probe: boolean;
}

const coins = new Map<string, CoinTrack>();
const meta = new Map<string, PositionMeta>();
const everBought = new Set<string>();
const buyFilled = new Set<string>();
const roundTripped = new Set<string>();
let startSlot = -1;
let lastBuySlot = -1_000_000;
let lastProbeSlot = -1_000_000;
let lastScanSlot = -1_000_000;
let lastPruneSlot = -1_000_000;

function coinTrack(mint: string, slot: number): CoinTrack {
  let c = coins.get(mint);
  if (!c) {
    c = { firstSlot: slot, lastTradeSlot: slot, checkpoints: [], recent: [] };
    coins.set(mint, c);
  }
  return c;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Checkpoint nearest to `slot` from below, or the oldest we keep. */
function checkpointAtOrBefore(c: CoinTrack, slot: number): Checkpoint | null {
  let best: Checkpoint | null = null;
  for (const cp of c.checkpoints) {
    if (cp.slot <= slot) best = cp;
    else break;
  }
  return best ?? c.checkpoints[0] ?? null;
}

function peakPriceSince(c: CoinTrack, sinceSlot: number): number {
  let peak = 0;
  for (const cp of c.checkpoints) {
    if (cp.slot >= sinceSlot && cp.price > peak) peak = cp.price;
  }
  return peak;
}

interface Flow {
  trades: number;
  buyers: number;
  buyShare: number;
  volumeSol: number;
  biggestSellShare: number;
}

/** Participation quality over a recent slot window. */
function flowOver(c: CoinTrack, nowSlot: number, windowSlots: number): Flow {
  const buyers = new Set<string>();
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  let biggestSell = 0;
  for (const t of c.recent) {
    if (t.slot < nowSlot - windowSlots) continue;
    trades++;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  const total = buySol + sellSol;
  return {
    trades,
    buyers: buyers.size,
    buyShare: total > 0 ? buySol / total : 0,
    volumeSol: total,
    biggestSellShare: total > 0 ? biggestSell / total : 0,
  };
}

function pendingMints(state: BotState): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) out.add(p.order.mint);
  return out;
}

/** Estimated lamport value of a holding at the curve's latest reserves. */
function holdingValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  return Number(pos.token_amount) * price;
}

function sellOrder(mint: string, qty: bigint): OrderInput {
  return { side: 'sell', mint, token_amount: qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

/** Layered exits for every open position, checked each batch. */
function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const pending = pendingMints(state);
  const elapsed = startSlot >= 0 ? state.slot - startSlot : 0;
  for (const [mint, pos] of state.positions) {
    if (pending.has(mint)) continue;
    let m = meta.get(mint);
    if (!m) {
      m = { entrySlot: state.slot, peakRatio: 1, tpStage: 0, probe: false };
      meta.set(mint, m);
    }
    const cost = Number(pos.cost_lamports);
    if (cost <= 0) continue;
    const ratio = holdingValue(state, mint) / cost;
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const held = state.slot - m.entrySlot;

    // Near the end of the window, close everything ourselves so
    // round trips are banked rather than left to the flatten.
    if (elapsed > WINDOW_SLOTS - 800) {
      orders.push(sellOrder(mint, pos.token_amount));
      continue;
    }
    if (m.probe) {
      // Probes are guardrail insurance: out fast, win or lose.
      if (ratio >= PROBE_TAKE || ratio <= PROBE_STOP || held > PROBE_MAX_HOLD_SLOTS) {
        orders.push(sellOrder(mint, pos.token_amount));
      }
      continue;
    }
    if (ratio <= HARD_STOP) {
      orders.push(sellOrder(mint, pos.token_amount));
      continue;
    }
    // Trailing stop: firm once in profit, wider after a double so a
    // genuine moon is not shaken out by its first real dip.
    const giveback = m.peakRatio >= 2 ? TRAIL_GIVEBACK_MOON : TRAIL_GIVEBACK;
    if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * (1 - giveback)) {
      orders.push(sellOrder(mint, pos.token_amount));
      continue;
    }
    // Staged take-profit: bank part of a strong move, ride the rest.
    const stage = TAKE_PROFITS[m.tpStage];
    if (stage && ratio >= stage[0]) {
      const qty = (pos.token_amount * BigInt(Math.round(stage[1] * 100))) / 100n;
      if (qty > 0n && qty < pos.token_amount) {
        orders.push(sellOrder(mint, qty));
        m.tpStage++;
        continue;
      }
    }
    // Momentum flip: recent flow has turned to distribution while
    // the position is under water. The thesis is gone; do not hope.
    const c = coins.get(mint);
    if (c && ratio < 1) {
      const f = flowOver(c, state.slot, SLOTS_6M);
      if (f.trades >= 8 && f.buyShare < 0.35) {
        orders.push(sellOrder(mint, pos.token_amount));
        continue;
      }
    }
    if (held > TIME_STOP_SLOTS && ratio < TIME_STOP_MAX_RATIO) {
      orders.push(sellOrder(mint, pos.token_amount));
    }
  }
  return orders;
}

interface Scored {
  mint: string;
  score: number;
}

/** The pullback-in-uptrend entry filter. Null when it fails. */
function mainCandidate(state: BotState, mint: string): Scored | null {
  const curve = state.curves.get(mint);
  const c = coins.get(mint);
  if (!curve || !c || curve.complete) return null;
  const now = state.slot;
  const reserveSol = Number(curve.real_quote_reserves) / 1e9;
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return null;
  const age = now - (curve.created_slot ?? c.firstSlot);
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  if (now - c.lastTradeSlot > 600) return null; // must still be alive

  const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  const halfHourAgo = checkpointAtOrBefore(c, now - SLOTS_30M);
  const sixMinAgo = checkpointAtOrBefore(c, now - SLOTS_6M);
  if (!halfHourAgo || !sixMinAgo || halfHourAgo.price <= 0) return null;
  // The lookback must be real history, not the coin's first checkpoint.
  if (halfHourAgo.slot > now - SLOTS_30M + 900) return null;

  const momentum = price / halfHourAgo.price - 1;
  if (momentum < MIN_MOMENTUM_30M || momentum > MAX_MOMENTUM_30M) return null;
  const peak = peakPriceSince(c, now - SLOTS_30M);
  const pullback = peak > 0 ? price / peak - 1 : 0;
  if (pullback > PULLBACK_MAX || pullback < PULLBACK_MIN) return null;
  const recentMove = sixMinAgo.price > 0 ? price / sixMinAgo.price - 1 : 0;
  if (recentMove < MAX_RECENT_DROP) return null; // capitulation in progress
  if (reserveSol < halfHourAgo.reserveSol * 0.9) return null; // draining

  const f = flowOver(c, now, 1500);
  if (f.trades < MIN_FLOW_TRADES || f.buyers < MIN_FLOW_BUYERS) return null;
  if (f.buyShare < MIN_BUY_SHARE) return null; // buyers still in control
  if (f.biggestSellShare > MAX_WHALE_SELL_SHARE) return null;

  const score =
    Math.log(1 + momentum) +
    f.buyShare +
    Math.min(f.buyers, 30) / 30 -
    Math.abs(pullback) * 1.5;
  return { mint, score };
}

/**
 * Relaxed filter for guardrail probes: liquid, active, not crashing,
 * and with the wind behind it -- buying pure volume is buying other
 * people's exits, and the fees make that a slow bleed. When
 * `desperate` (late window, bar unmet) the quality bar drops.
 */
function probeCandidate(state: BotState, mint: string, desperate: boolean): Scored | null {
  const curve = state.curves.get(mint);
  const c = coins.get(mint);
  if (!curve || !c || curve.complete) return null;
  const now = state.slot;
  const reserveSol = Number(curve.real_quote_reserves) / 1e9;
  if (reserveSol < (desperate ? 1.6 : 2.2) || reserveSol > MAX_RESERVE_SOL) return null;
  if (now - (curve.created_slot ?? c.firstSlot) < (desperate ? 150 : 300)) return null;
  if (now - c.lastTradeSlot > 600) return null;
  const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  const sixMinAgo = checkpointAtOrBefore(c, now - SLOTS_6M);
  const recentMove = sixMinAgo && sixMinAgo.price > 0 ? price / sixMinAgo.price - 1 : 0;
  if (recentMove < (desperate ? -0.25 : -0.08) || recentMove > 0.35) return null;
  const f = flowOver(c, now, 1500);
  if (f.trades < (desperate ? 4 : 6) || f.buyers < (desperate ? 3 : 4)) return null;
  if (f.buyShare < (desperate ? 0.35 : 0.48)) return null;
  return { mint, score: f.buyShare + recentMove + Math.min(f.buyers, 20) / 20 };
}

function buyOrder(state: BotState, mint: string, wanted: bigint): OrderInput | null {
  const cap = (state.maxBuyLamports(mint) * 92n) / 100n;
  let amount = wanted < cap ? wanted : cap;
  const free = state.freeCashLamports() - state.txFeeLamports() * 4n;
  if (amount > free) amount = free;
  if (amount < MIN_ORDER_LAMPORTS) return null;
  return { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

/** Distinct coins already round-tripped, open, or with a buy pending. */
function distinctProgress(state: BotState): number {
  const done = new Set(roundTripped);
  for (const mint of state.positions.keys()) done.add(mint);
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') done.add(p.order.mint);
  }
  return done.size;
}

function openProbeCount(state: BotState): number {
  let n = 0;
  for (const [mint, m] of meta) {
    if (m.probe && state.positions.has(mint)) n++;
  }
  return n;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = state.slot;

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') buyFilled.add(fill.mint);
      else if (buyFilled.has(fill.mint)) roundTripped.add(fill.mint);
    }

    // Fold this batch's trades into per-coin history.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coinTrack(e.mint, e.slot);
      c.lastTradeSlot = e.slot;
      c.recent.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
      });
      const last = c.checkpoints[c.checkpoints.length - 1];
      if (!last || e.slot - last.slot >= 75) {
        c.checkpoints.push({
          slot: e.slot,
          price: curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          reserveSol: Number(BigInt(e.real_quote_reserves)) / 1e9,
        });
      }
    }
    // Prune stale history so a long window cannot grow without bound.
    if (state.slot - lastPruneSlot >= PRUNE_EVERY_SLOTS) {
      lastPruneSlot = state.slot;
      for (const [mint, c] of coins) {
        c.recent = c.recent.filter((t) => t.slot >= state.slot - SLOTS_30M);
        c.checkpoints = c.checkpoints.filter(
          (cp) => cp.slot >= state.slot - SLOTS_30M - 900,
        );
        if (state.slot - c.lastTradeSlot > 20_000 && !state.positions.has(mint)) {
          coins.delete(mint);
        }
      }
    }

    const orders: OrderInput[] = exitOrders(state);
    const exiting = new Set(orders.map((o) => o.mint));

    // Entries are scanned on a cadence, not every slot: the filters
    // look at minutes of history, and scanning less also trades less.
    if (state.slot - lastScanSlot < SCAN_EVERY_SLOTS) return orders;
    lastScanSlot = state.slot;

    const pending = pendingMints(state);
    const openCount = state.committedPositionCount();
    const elapsed = state.slot - startSlot;
    // Stay ahead of the pace the window demands: a probe that fails
    // or a coin that completes must not sink the guardrail.
    const paceNeeded = (DISTINCT_TARGET * Math.min(elapsed, WINDOW_SLOTS)) / WINDOW_SLOTS;
    const behindPace = distinctProgress(state) < paceNeeded + 6;

    // Main entry: best-scoring pullback only, one at a time.
    if (
      openCount < MAX_MAIN_POSITIONS &&
      state.slot - lastBuySlot >= BUY_COOLDOWN_SLOTS &&
      elapsed < WINDOW_SLOTS - 6000
    ) {
      let best: Scored | null = null;
      for (const mint of coins.keys()) {
        if (everBought.has(mint) || pending.has(mint) || exiting.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const s = mainCandidate(state, mint);
        if (s && (!best || s.score > best.score)) best = s;
      }
      if (best) {
        const scaled =
          BASE_SIZE_SOL +
          Math.min(MAX_EXTRA_SIZE_SOL, Math.max(0, best.score - 1.2) * 0.08);
        const wanted = BigInt(Math.round(scaled * 1e9));
        const order = buyOrder(state, best.mint, wanted);
        if (order) {
          orders.push(order);
          everBought.add(best.mint);
          meta.set(best.mint, {
            entrySlot: state.slot,
            peakRatio: 1,
            tpStage: 0,
            probe: false,
          });
          lastBuySlot = state.slot;
          return orders.slice(0, state.hello.caps.max_orders_per_batch);
        }
      }
    }

    // Guardrail probes, only when the distinct-coin pace demands it.
    const probeOpen = openProbeCount(state);
    if (
      behindPace &&
      probeOpen < 4 &&
      openCount < state.hello.caps.max_open_positions &&
      state.slot - lastProbeSlot >= PROBE_COOLDOWN_SLOTS &&
      elapsed > 800 &&
      elapsed < WINDOW_SLOTS - 3000
    ) {
      const desperate = elapsed > 36_000 && distinctProgress(state) < DISTINCT_BAR + 1;
      const candidates: Scored[] = [];
      for (const mint of coins.keys()) {
        if (everBought.has(mint) || pending.has(mint) || exiting.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const s = probeCandidate(state, mint, desperate);
        if (s) candidates.push(s);
      }
      candidates.sort((a, b) => b.score - a.score);
      // Two probes at once when pace demands it: position slots are
      // the scarce resource, and a probe held a few minutes frees
      // its slot quickly.
      let added = 0;
      for (const cand of candidates) {
        if (added >= 2) break;
        if (openCount + added >= state.hello.caps.max_open_positions) break;
        if (probeOpen + added >= 4) break;
        const order = buyOrder(state, cand.mint, PROBE_SIZE);
        if (!order) continue;
        orders.push(order);
        everBought.add(cand.mint);
        meta.set(cand.mint, {
          entrySlot: state.slot,
          peakRatio: 1,
          tpStage: 0,
          probe: true,
        });
        added++;
      }
      if (added > 0) lastProbeSlot = state.slot;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});

// Dip-harvest strategy for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Shape of the idea: a bonding curve that already holds tens of SOL of real reserves has real
// demand behind it; when it sheds roughly a third from a recent high while buyers are still
// stepping in, the dip tends to bounce part of the way back (or the curve completes and the
// harness closes the position near the top). Small curves show no such edge after fees, so the
// bot concentrates size on large curves (tier A) and only trades small curves in tiny size as
// filler when the guardrail pace demands it: at least 20 distinct coins need a closed round
// trip bought for 0.01 SOL or more. Exits sell the whole position on a partial rebound, a
// trailing give-back after a strong run, a stop, or staleness.
//
// Everything is a pure function of the batches delivered: no clock, no randomness, no I/O, so
// the two graded executions emit byte-identical orders. The bot keeps its own book from the
// events and fills it is shown (recorded reserves per curve, its own net flow shifting them,
// recent trade flow, rolling price highs) and never trusts a number it cannot recompute.

export interface HelloView {
  capital: bigint;
  caps: { maxOpen: number; maxOrderBps: number; maxOrders: number };
  latency: number;
  txFee: bigint;
  failedBps: number;
  fbFallback: bigint;
  cbFallback: bigint;
}

export interface FillView {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: bigint;
  token_amount: bigint;
  fee_lamports: bigint;
  tx_fee_lamports: bigint;
}

export interface EventView {
  event: 'CreateEvent' | 'TradeEvent' | 'CompleteEvent';
  slot: number;
  mint: string;
  is_buy?: boolean;
  user?: string;
  quote_amount?: string;
  virtual_quote_reserves: string;
  virtual_token_reserves: string;
  real_quote_reserves?: string;
  real_token_reserves: string;
  fee_basis_points?: string;
  creator_fee_basis_points?: string;
}

export interface BatchView {
  seq: number;
  slot: number;
  events: EventView[];
  fills: FillView[];
  account: { cash_lamports: bigint; positions: { mint: string; token_amount: bigint; cost_lamports: bigint }[] };
  hello: HelloView;
}

export type OrderOut =
  | { side: 'buy'; mint: string; quote_lamports: bigint; max_slippage_bps: number; client_id: string }
  | { side: 'sell'; mint: string; token_amount: bigint; max_slippage_bps: number; client_id: string };

export interface Params {
  highWindow: number;        // slots of price history the drawdown is measured over
  ddMin: number;             // enter at least this far below the recent high
  ddMax: number;             // ...and at most this far (deeper is a collapse)
  tierARealSol: bigint;      // real SOL a curve must hold for a full-size entry
  minHighRealSol: bigint;    // the high must have come with this much real SOL
  minTrades: number;         // trades seen on the curve before entering
  flowTrades: number;        // recent trades inspected for buy flow
  minBuys: number;           // of those, at least this many buys
  tranche: bigint;           // lamports per tier-A buy tranche (still capped per reply)
  maxPosition: bigint;       // most lamports committed to one tier-A coin
  addBandLo: number;         // add a tranche while liquidation/cost stays in [lo, hi]
  addBandHi: number;
  minBuy: bigint;            // smallest buy worth sending
  takeProfit: number;        // sell when liquidation value >= cost * (1 + this)
  softTakeProfit: number;    // smaller win accepted once held past softHoldSlots
  softHoldSlots: number;
  trailArm: number;          // once liquidation/cost peaks at/above this, trail the exit
  trailGiveBack: number;     // sell when it falls this far below the peak ratio
  stopLoss: number;          // sell when liquidation value <= cost * (1 - this)
  maxHoldSlots: number;      // sell after holding this long regardless
  cooldownSlots: number;     // after an exit, ignore the coin this long
  buySlippageBps: number;
  sellSlippageBps: number;
  maxEntriesPerBatch: number;
  fillerRealSol: bigint;     // filler entries need at least this much real SOL
  fillerTranche: bigint;     // tiny size: filler exists for the trip count, not the PnL
  fillerDdMin: number;
  fillerDdMax: number;
  fillerMinBuys: number;     // of the last flowTrades trades
  fillerTakeProfit: number;
  fillerStopLoss: number;
  fillerMaxHoldSlots: number;
  fillerMaxOpen: number;     // most filler positions at once
  reserveSlots: number;      // position slots kept free for tier-A entries
  paceSlots: number;         // aim to have the qualifying trips done by this many slots in
  targetTrips: number;
}

export const DEFAULT_PARAMS: Params = {
  highWindow: 2500,
  ddMin: 0.28,
  ddMax: 0.46,
  tierARealSol: 30_000_000_000n,
  minHighRealSol: 10_000_000_000n,
  minTrades: 25,
  flowTrades: 8,
  minBuys: 5,
  tranche: 2_000_000_000n,
  maxPosition: 4_000_000_000n,
  addBandLo: 0.92,
  addBandHi: 1.06,
  minBuy: 12_000_000n,
  takeProfit: 0.22,
  softTakeProfit: 0.07,
  softHoldSlots: 1200,
  trailArm: 1.3,
  trailGiveBack: 0.1,
  stopLoss: 0.14,
  maxHoldSlots: 6000,
  cooldownSlots: 6000,
  buySlippageBps: 900,
  sellSlippageBps: 2500,
  maxEntriesPerBatch: 2,
  fillerRealSol: 3_000_000_000n,
  fillerTranche: 30_000_000n,
  fillerDdMin: 0.18,
  fillerDdMax: 0.5,
  fillerMinBuys: 4,
  fillerTakeProfit: 0.08,
  fillerStopLoss: 0.06,
  fillerMaxHoldSlots: 700,
  fillerMaxOpen: 3,
  reserveSlots: 2,
  paceSlots: 55000,
  targetTrips: 22,
};

const BPS = 10000n;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

interface Reserves { vq: bigint; vt: bigint; rq: bigint; rt: bigint }
interface Sample { slot: number; price: number; rq: bigint }
interface FlowTick { buy: boolean; q: bigint }

interface MintBook {
  rec: Reserves;
  createdSlot: number;
  complete: boolean;
  trades: number;
  samples: Sample[];
  flow: FlowTick[];
  lastBuy: boolean;
  fb: bigint;
  cb: bigint;
  offQuote: bigint;   // own net curve quote put in (buys minus sells)
  offTokens: bigint;  // own net tokens taken out
  cooldownUntil: number;
  enteredSlot: number; // slot the current position first filled, -1 when flat
  boughtThisTrip: bigint;
  filler: boolean;
  peakRatio: number;
}

interface Pending { mint: string; side: 'buy' | 'sell'; amount: bigint; decidedSlot: number }

export class DipHarvest {
  private p: Params;
  private books = new Map<string, MintBook>();
  private pending = new Map<string, Pending>();
  private nextId = 1;
  private firstSlot = -1;
  private tripsDone = 0;
  private countedMints = new Set<string>();
  private openTrips = new Set<string>();

  constructor(params: Params = DEFAULT_PARAMS) {
    this.p = params;
  }

  private book(mint: string, slot: number): MintBook {
    let b = this.books.get(mint);
    if (!b) {
      b = {
        rec: { vq: 0n, vt: 0n, rq: 0n, rt: 0n },
        createdSlot: slot, complete: false, trades: 0, samples: [], flow: [],
        lastBuy: false, fb: 95n, cb: 30n, offQuote: 0n, offTokens: 0n,
        cooldownUntil: -1, enteredSlot: -1, boughtThisTrip: 0n, filler: false, peakRatio: 0,
      };
      this.books.set(mint, b);
    }
    return b;
  }

  /** Recorded reserves shifted by our own net flow, scaled down the way the harness scales it. */
  private shifted(b: MintBook): Reserves {
    let num = 1n, den = 1n;
    if (b.offTokens > b.rec.rt) { num = b.rec.rt; den = b.offTokens; }
    if (b.offQuote < 0n && b.rec.rq * den < num * -b.offQuote) { num = b.rec.rq; den = -b.offQuote; }
    const scale = (x: bigint) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
    const q = scale(b.offQuote), t = scale(b.offTokens);
    return { vq: b.rec.vq + q, rq: b.rec.rq + q, vt: b.rec.vt - t, rt: b.rec.rt - t };
  }

  /** What selling `tokens` now would pay after curve fees (before the tx fee). */
  private liquidation(b: MintBook, tokens: bigint): bigint {
    const s = this.shifted(b);
    if (tokens <= 0n || s.vt + tokens <= 0n) return 0n;
    let q = (tokens * s.vq) / (s.vt + tokens);
    if (q > s.rq) q = s.rq;
    return q - ceilDiv(q * b.fb, BPS) - ceilDiv(q * b.cb, BPS);
  }

  /** Drawdown from the rolling high, or -1 when the curve does not qualify on shape alone. */
  private drawdown(b: MintBook, slot: number, minHighRealSol: bigint): number {
    const cutoff = slot - this.p.highWindow;
    while (b.samples.length && b.samples[0].slot < cutoff) b.samples.shift();
    let hi = 0, hiRq = 0n;
    for (const sm of b.samples) if (sm.price > hi) { hi = sm.price; hiRq = sm.rq; }
    if (hi <= 0 || hiRq < minHighRealSol) return -1;
    const s = this.shifted(b);
    const price = Number(s.vq) / Number(s.vt);
    return 1 - price / hi;
  }

  private flowOk(b: MintBook, minBuys: number): boolean {
    const recent = b.flow.slice(-this.p.flowTrades);
    if (recent.length < this.p.flowTrades) return false;
    let buys = 0;
    let net = 0n;
    for (const t of recent) { if (t.buy) { buys++; net += t.q; } else net -= t.q; }
    return buys >= minBuys && b.lastBuy && net >= 0n;
  }

  private ingest(view: BatchView): void {
    for (const f of view.fills) {
      this.pending.delete(f.client_id);
      const b = this.books.get(f.mint);
      if (!b || f.status !== 'filled') continue;
      if (f.side === 'buy') {
        b.offQuote += f.quote_lamports - f.fee_lamports;
        b.offTokens += f.token_amount;
        if (b.enteredSlot < 0) { b.enteredSlot = f.slot; b.boughtThisTrip = 0n; b.peakRatio = 0; this.openTrips.add(f.mint); }
        b.boughtThisTrip += f.quote_lamports;
      } else {
        b.offQuote -= f.quote_lamports + f.fee_lamports;
        b.offTokens -= f.token_amount;
      }
    }
    for (const e of view.events) {
      const b = this.book(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        b.createdSlot = e.slot;
        b.rec = { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) };
      } else if (e.event === 'TradeEvent') {
        b.rec = {
          vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves),
          rq: BigInt(e.real_quote_reserves ?? '0'), rt: BigInt(e.real_token_reserves),
        };
        b.trades++;
        b.lastBuy = !!e.is_buy;
        const fb = BigInt(e.fee_basis_points ?? '0');
        if (fb > 0n) { b.fb = fb; b.cb = BigInt(e.creator_fee_basis_points ?? '0'); }
        const price = Number(b.rec.vq) / Number(b.rec.vt);
        b.samples.push({ slot: e.slot, price, rq: b.rec.rq });
        b.flow.push({ buy: !!e.is_buy, q: BigInt(e.quote_amount ?? '0') });
        if (b.flow.length > 32) b.flow.splice(0, b.flow.length - 32);
      } else {
        b.complete = true;
      }
    }
    // Trip bookkeeping: a held coin that vanished from the account closed its round trip.
    const held = new Set(view.account.positions.map((x) => x.mint));
    const pendingBuyMints = new Set<string>();
    for (const pend of this.pending.values()) if (pend.side === 'buy') pendingBuyMints.add(pend.mint);
    for (const mint of [...this.openTrips]) {
      const b = this.books.get(mint);
      if (!b) { this.openTrips.delete(mint); continue; }
      if (!held.has(mint) && !pendingBuyMints.has(mint)) {
        if (b.boughtThisTrip >= 10_000_000n && !this.countedMints.has(mint)) {
          this.countedMints.add(mint);
          this.tripsDone++;
        }
        b.enteredSlot = -1;
        b.boughtThisTrip = 0n;
        b.cooldownUntil = view.slot + this.p.cooldownSlots;
        this.openTrips.delete(mint);
      }
    }
  }

  onBatch(view: BatchView): OrderOut[] {
    const p = this.p;
    const hello = view.hello;
    if (this.firstSlot < 0) this.firstSlot = view.slot;
    this.ingest(view);
    const slot = view.slot;
    const elapsed = slot - this.firstSlot;

    const positions = new Map(view.account.positions.map((x) => [x.mint, x]));
    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    let pendingSpend = 0n;
    for (const pend of this.pending.values()) {
      pendingSpend += hello.txFee;
      if (pend.side === 'buy') { pendingBuys.add(pend.mint); pendingSpend += pend.amount; }
      else pendingSells.add(pend.mint);
    }
    let freeCash = view.account.cash_lamports - pendingSpend;
    const committed = new Set([...positions.keys(), ...pendingBuys]);
    const orders: OrderOut[] = [];
    const room = () => orders.length < hello.caps.maxOrders;
    const sendBuy = (mint: string, amount: bigint) => {
      const id = `b${this.nextId++}`;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps, client_id: id });
      this.pending.set(id, { mint, side: 'buy', amount, decidedSlot: slot });
      pendingBuys.add(mint);
      committed.add(mint);
      freeCash -= amount + hello.txFee;
    };

    // ---- exits -------------------------------------------------------------
    for (const [mint, pos] of positions) {
      if (!room()) break;
      if (pendingSells.has(mint)) continue;
      const b = this.books.get(mint);
      if (!b || b.complete) continue;
      const liq = this.liquidation(b, pos.token_amount);
      const cost = pos.cost_lamports;
      const ratio = cost > 0n ? Number(liq) / Number(cost) : 1;
      if (ratio > b.peakRatio) b.peakRatio = ratio;
      const heldSlots = b.enteredSlot >= 0 ? slot - b.enteredSlot : 0;
      const tp = b.filler ? p.fillerTakeProfit : p.takeProfit;
      const sl = b.filler ? p.fillerStopLoss : p.stopLoss;
      const maxHold = b.filler ? p.fillerMaxHoldSlots : p.maxHoldSlots;
      const exit =
        ratio >= 1 + tp ||
        ratio <= 1 - sl ||
        heldSlots >= maxHold ||
        (!b.filler && heldSlots >= p.softHoldSlots && ratio >= 1 + p.softTakeProfit) ||
        (!b.filler && b.peakRatio >= p.trailArm && ratio <= b.peakRatio - p.trailGiveBack);
      if (!exit) continue;
      const s = this.shifted(b);
      let tokens = pos.token_amount;
      // A sell paying out more than the real reserve is rejected; trim to what the curve can pay.
      if (s.vq > s.rq && s.rq > 0n) {
        const capTokens = (s.rq * s.vt) / (s.vq - s.rq);
        if (capTokens < tokens) tokens = capTokens;
      }
      if (tokens <= 0n) continue;
      const id = `b${this.nextId++}`;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: p.sellSlippageBps, client_id: id });
      this.pending.set(id, { mint, side: 'sell', amount: 0n, decidedSlot: slot });
      pendingSells.add(mint);
      freeCash -= hello.txFee;
    }

    const tradedNow = new Set<string>();
    for (const e of view.events) if (e.event === 'TradeEvent') tradedNow.add(e.mint);

    // ---- add tranches to tier-A positions still in the dip band ------------
    for (const [mint, pos] of positions) {
      if (!room()) break;
      if (pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      const b = this.books.get(mint);
      if (!b || b.complete || b.filler) continue;
      if (pos.cost_lamports >= p.maxPosition) continue;
      const liq = this.liquidation(b, pos.token_amount);
      const ratio = pos.cost_lamports > 0n ? Number(liq) / Number(pos.cost_lamports) : 1;
      if (ratio < p.addBandLo || ratio > p.addBandHi) continue;
      const dd = this.drawdown(b, slot, p.minHighRealSol);
      if (dd < p.ddMin || dd > p.ddMax) continue;
      const s = this.shifted(b);
      const cap = (s.rq * BigInt(hello.caps.maxOrderBps)) / BPS;
      let amount = p.tranche;
      if (amount > cap) amount = cap;
      const headroom = p.maxPosition - pos.cost_lamports;
      if (amount > headroom) amount = headroom;
      if (amount < p.minBuy || freeCash < amount + hello.txFee) continue;
      sendBuy(mint, amount);
    }

    // ---- new entries ---------------------------------------------------------
    const slotsFree = hello.caps.maxOpen - committed.size;
    if (slotsFree > 0 && room()) {
      const behind = this.behindPace(elapsed, positions.size);
      // Filler churns in slots tier A is not using, so the trip count is banked early; it keeps
      // reserveSlots free for a tier-A dip unless the pace is already behind.
      const fillerRoom = committed.size < hello.caps.maxOpen - (behind ? 1 : p.reserveSlots);
      let fillerOpen = 0;
      for (const mint of committed) if (this.books.get(mint)?.filler) fillerOpen++;
      interface Cand { mint: string; score: number; amount: bigint; filler: boolean }
      const cands: Cand[] = [];
      for (const mint of tradedNow) {
        if (committed.has(mint) || pendingSells.has(mint)) continue;
        const b = this.books.get(mint);
        if (!b || b.complete || b.trades < p.minTrades) continue;
        if (slot < b.cooldownUntil) continue;
        const s = this.shifted(b);
        const tierA = s.rq >= p.tierARealSol;
        if (!tierA && !(fillerRoom && fillerOpen < p.fillerMaxOpen && s.rq >= p.fillerRealSol)) continue;
        const dd = this.drawdown(b, slot, tierA ? p.minHighRealSol : p.fillerRealSol);
        if (tierA) {
          if (dd < p.ddMin || dd > p.ddMax) continue;
          if (!this.flowOk(b, p.minBuys)) continue;
        } else {
          if (dd < p.fillerDdMin || dd > p.fillerDdMax) continue;
          if (!this.flowOk(b, p.fillerMinBuys)) continue;
        }
        const cap = (s.rq * BigInt(hello.caps.maxOrderBps)) / BPS;
        let amount = tierA ? p.tranche : p.fillerTranche;
        if (amount > cap) amount = cap;
        if (amount < p.minBuy) continue;
        const score = (tierA ? 100 : 0) + dd * Math.min(3, Number(s.rq) / 2e10);
        cands.push({ mint, score, amount, filler: !tierA });
      }
      cands.sort((a, z) => z.score - a.score || (a.mint < z.mint ? -1 : 1));
      let entries = 0;
      for (const c of cands) {
        if (entries >= Math.min(p.maxEntriesPerBatch, slotsFree) || !room()) break;
        if (c.filler && fillerOpen >= p.fillerMaxOpen) continue;
        if (freeCash < c.amount + hello.txFee) continue;
        const b = this.books.get(c.mint);
        if (b) b.filler = c.filler;
        if (c.filler) fillerOpen++;
        sendBuy(c.mint, c.amount);
        entries++;
      }
    }
    return orders;
  }

  /** True when qualifying trips lag the pace needed to reach the target inside paceSlots. */
  private behindPace(elapsed: number, openCount: number): boolean {
    if (this.tripsDone + openCount >= this.p.targetTrips) return false;
    if (elapsed < 6000) return false;
    const expected = (this.p.targetTrips * elapsed) / this.p.paceSlots;
    return this.tripsDone + openCount < expected;
  }
}

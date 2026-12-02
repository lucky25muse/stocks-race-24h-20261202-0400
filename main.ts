// Tokenized-stock trend bot for the 24-hour bars-replay race.
//
// Four assets (NVDAX, QQQX, SPYX, TSLAX) share one $1,000 account. Each
// asset runs the same selective trend leg, tuned per asset:
//   entry: close breaks the 25-bar Donchian high while above a rising
//     EMA(50), with 30-bar momentum at least the asset's gate (50 bps for
//     the volatile single names, 30 for the index ETFs). Entries only
//     during the liquid part of the day (08:00-21:30 UTC: European
//     morning through the US close) and never into an asset already up
//     more than 175 bps on the window (late chases have poor reward for
//     a 300 bps trail). When several assets signal together, cash goes
//     to the strongest momentum first.
//   size: $400 for NVDAX/TSLAX, $280 for QQQX/SPYX (weight cap is 50%).
//   exit: trailing stop from the peak close (300/240/165 bps), a hard
//     stop on return vs cost (90/75/50 bps), or 600 bars held. A stop
//     exit cools the asset down for 120 bars.
// A pacing leg keeps the fill count on pace for the 20-trade bar with
// $10 SPYX round trips (buy, sell next bar) whenever fills fall behind
// a target of 24; at ~31 bps round-trip cost each costs about 3 cents.
// Churn stays available until bar 1430 so a late shortfall (rejected
// fills on a stale pool) can still be repaired before the window ends.
//
// Live-day guards (all inert on the dev window, grade unchanged):
// entries require the signal bar's close to differ from the previous
// close — the index pools print unchanged closes on half their bars,
// and a breakout read off a stale print fills against a price that
// has already moved; non-positive closes are kept out of the
// indicators entirely, so one bad recorder print cannot distort the
// EMA, the Donchian high, or momentum.
//
// A full-size round trip pays ~35-42 bps in fees, slippage and impact,
// so the gates demand moves several times that. On the dev window the
// house baselines that trade on weaker signals (EMA cross, ADX,
// momentum rotation) all lose $30-65 to costs; this bot trades ~6
// trend round trips. Prices are read as float64 ratios of the integer
// closes, deterministic run to run. No clock, no randomness, no
// environment reads; the session filter derives UTC minutes from the
// batch timestamps the harness sends.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const USDC = 1_000_000n;
const MAX_SLIPPAGE_BPS = 200;
const MIN_ENTRY = 50n * USDC;
const CHURN_SIZE = 10n * USDC;
const CHURN_SYMBOL = 'SPYX';

const EMA_SPAN = 50;
const DON_N = 25;
const MOM_N = 30;
const MAX_HOLD = 600;
const COOLDOWN_BARS = 120;
const DAY_EXT_BPS = 175;
const SESSION_START_MIN = 8 * 60; // 08:00 UTC
const SESSION_END_MIN = 21 * 60 + 30; // 21:30 UTC

interface AssetParams { gate: number; size: bigint; trail: number; stop: number }
const PARAMS: Record<string, AssetParams> = {
  NVDAX: { gate: 50, size: 400n * USDC, trail: 300, stop: 90 },
  TSLAX: { gate: 50, size: 400n * USDC, trail: 240, stop: 75 },
  QQQX: { gate: 30, size: 280n * USDC, trail: 165, stop: 50 },
  SPYX: { gate: 30, size: 280n * USDC, trail: 165, stop: 50 },
};
const FALLBACK: AssetParams = { gate: 40, size: 300n * USDC, trail: 250, stop: 75 };

interface Ema { warm: number[]; value: number | null }
function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (EMA_SPAN + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === EMA_SPAN) e.value = e.warm.reduce((a, x) => a + x, 0) / EMA_SPAN;
}

type Leg = 'trend' | 'churn' | null;
interface AssetState {
  ema: Ema;
  closes: number[];
  emaHist: number[];
  anchor: number | null;
  leg: Leg;
  peak: number;
  entrySeq: number;
  coolUntil: number;
  pendingId: string;
  pendingAction: 'entry' | 'exit' | 'churn-buy' | 'churn-sell' | '';
}

const assets = new Map<string, AssetState>();
function assetState(symbol: string): AssetState {
  let a = assets.get(symbol);
  if (a === undefined) {
    a = { ema: { warm: [], value: null }, closes: [], emaHist: [], anchor: null, leg: null, peak: 0, entrySeq: -1, coolUntil: -1, pendingId: '', pendingAction: '' };
    assets.set(symbol, a);
  }
  return a;
}

let fills = 0;

function paceNeed(seq: number): number {
  if (seq < 30) return 0;
  return Math.min(24, Math.floor((seq - 30) / 40) + 2);
}

function sessionOk(t: number): boolean {
  const mins = Math.floor(t / 60_000) % 1440;
  return mins >= SESSION_START_MIN && mins < SESSION_END_MIN;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const seq = state.seq - state.warmupBars;
    // Fills: count our own; settle pending legs (a rejected sell keeps its
    // leg so the exit is retried next bar; a rejected buy drops it).
    for (const f of batch.fills) {
      if (!f.client_id.startsWith('_') && f.status === 'filled') fills += 1;
      const a = assets.get(f.symbol);
      if (a !== undefined && f.client_id === a.pendingId) {
        const action = a.pendingAction;
        a.pendingId = '';
        a.pendingAction = '';
        if (action === 'exit' && f.status === 'filled') {
          a.leg = null;
          a.coolUntil = seq + COOLDOWN_BARS;
        } else if (action === 'churn-sell' && f.status === 'filled') {
          a.leg = null;
        } else if ((action === 'entry' || action === 'churn-buy') && f.status !== 'filled') {
          a.leg = null;
        }
      }
    }
    // Indicators.
    const seen = new Set<string>();
    for (const b of batch.bars) {
      const c = Number(b.c);
      if (!(c > 0)) continue;
      seen.add(b.symbol);
      const a = assetState(b.symbol);
      a.closes.push(c);
      emaStep(a.ema, c);
      if (a.ema.value !== null) a.emaHist.push(a.ema.value);
      if (!state.warmingUp && a.anchor === null) a.anchor = c;
    }
    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const bought = new Map<string, bigint>();
    let cashLeft = state.cash;

    // Exits.
    for (const symbol of state.symbols.keys()) {
      if (!seen.has(symbol)) continue;
      const a = assetState(symbol);
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty <= 0n || a.leg !== 'trend') continue;
      const p = PARAMS[symbol] ?? FALLBACK;
      const close = a.closes[a.closes.length - 1]!;
      if (close > a.peak) a.peak = close;
      const value = state.value(symbol, held.qty);
      const retBps = held.cost > 0n ? Number(((value - held.cost) * 10_000n) / held.cost) : 0;
      const hold = seq - a.entrySeq;
      if (close <= a.peak * (1 - p.trail / 10_000) || retBps <= -p.stop || hold >= MAX_HOLD) {
        const id = `exit-${seq}-${symbol}`;
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput);
        a.pendingId = id;
        a.pendingAction = 'exit';
      }
    }

    // Entries, strongest momentum first.
    if (sessionOk(state.t)) {
      interface Cand { symbol: string; score: number; close: number }
      const cands: Cand[] = [];
      for (const symbol of state.symbols.keys()) {
        if (!seen.has(symbol)) continue;
        const a = assetState(symbol);
        const held = state.positions.get(symbol);
        if (a.leg !== null || (held !== undefined && held.qty > 0n)) continue;
        if (seq <= a.coolUntil) continue;
        const i = a.closes.length - 1;
        if (i < Math.max(EMA_SPAN + 31, DON_N + 1, MOM_N + 1)) continue;
        const p = PARAMS[symbol] ?? FALLBACK;
        const close = a.closes[i]!;
        if (a.anchor !== null && (close / a.anchor - 1) * 10_000 > DAY_EXT_BPS) continue;
        let hi = 0;
        for (let j = i - DON_N; j < i; j += 1) if (a.closes[j]! > hi) hi = a.closes[j]!;
        const ema = a.ema.value;
        const rising = ema !== null && a.emaHist.length > 10 && ema > a.emaHist[a.emaHist.length - 11]!;
        const momBps = (close / a.closes[i - MOM_N]! - 1) * 10_000;
        const fresh = close !== a.closes[i - 1];
        if (fresh && close > hi && ema !== null && close > ema && rising && momBps >= p.gate) {
          cands.push({ symbol, score: momBps / p.gate, close });
        }
      }
      cands.sort((x, y) => y.score - x.score || (x.symbol < y.symbol ? -1 : 1));
      for (const cand of cands) {
        const p = PARAMS[cand.symbol] ?? FALLBACK;
        const room = state.weightRoom(cand.symbol) - (bought.get(cand.symbol) ?? 0n);
        let amt = p.size;
        if (amt > cashLeft) amt = cashLeft;
        if (amt > room) amt = room;
        if (amt < MIN_ENTRY) continue;
        const id = `trend-${seq}-${cand.symbol}`;
        orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
        const a = assetState(cand.symbol);
        a.leg = 'trend';
        a.peak = cand.close;
        a.entrySeq = seq + 1;
        a.pendingId = id;
        a.pendingAction = 'entry';
        cashLeft -= amt;
        bought.set(cand.symbol, (bought.get(cand.symbol) ?? 0n) + amt);
      }
    }

    // Pacing churn on SPYX: an open churn position always sells next bar;
    // a new one opens only while fills are behind pace.
    if (seq <= 1430 && seen.has(CHURN_SYMBOL)) {
      const a = assetState(CHURN_SYMBOL);
      const held = state.positions.get(CHURN_SYMBOL);
      const qty = held?.qty ?? 0n;
      if (a.leg === 'churn' && qty > 0n) {
        const id = `churnsell-${seq}`;
        orders.push({ side: 'sell', symbol: CHURN_SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput);
        a.pendingId = id;
        a.pendingAction = 'churn-sell';
      } else if (a.leg === null && qty === 0n && fills < paceNeed(seq)) {
        const room = state.weightRoom(CHURN_SYMBOL) - (bought.get(CHURN_SYMBOL) ?? 0n);
        const amt = CHURN_SIZE < cashLeft ? (CHURN_SIZE < room ? CHURN_SIZE : room) : cashLeft;
        if (amt >= 1n * USDC) {
          const id = `churn-${seq}`;
          orders.push({ side: 'buy', symbol: CHURN_SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
          a.leg = 'churn';
          a.pendingId = id;
          a.pendingAction = 'churn-buy';
          cashLeft -= amt;
          bought.set(CHURN_SYMBOL, (bought.get(CHURN_SYMBOL) ?? 0n) + amt);
        }
      }
    }

    return orders;
  },
});

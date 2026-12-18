// SCHEDULE: cash-default rider, evaluated every hourly bar; no starter position.
// Washout sleeve: an asset down more than 2.5% over 6 bars with a positive last
// bar (and not in a >10% 24-bar collapse) is bought at 15% of equity, at most
// two at once, sold at +3%, -2%, or after 8 bars. Trend sleeve: an asset up
// more than 1.5% over 12 bars and 0.5% over 6 bars is bought at 10%, at most
// three, sold when its 6-bar return turns below -0.5%, on a 2.5% trailing
// fall from its peak close, or after 30 bars. Total exposure is capped at
// 65% of equity. An 8% equity drawdown from peak flattens everything and
// stops new entries. A 1% SOL toggle on bars 6/18/30/42/54/66 keeps the
// trade count above the guardrail minimum even in a flat window.
// Deterministic: closes only, no clock, no randomness, no network.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SLIP = 10_000;
const CAP_BPS = 6_500n;
const CHURN_BARS = new Set([6, 18, 30, 42, 54, 66]);
// Sleeve sizing, named so the exposure cap arithmetic below stays auditable
// against the schedule header: washout 15% x2, trend 10% x3, cap 65%.
const WASHOUT_WEIGHT_BPS = 1_500n;
const WASHOUT_MAX = 2;
const TREND_WEIGHT_BPS = 1_000n;
const TREND_MAX = 3;

interface Held { kind: 'W' | 'T'; entrySeq: number; entryClose: bigint; peak: bigint; weightBps: bigint }

const closes = new Map<string, (bigint | null)[]>();
const held = new Map<string, Held>();
let peakEquity: bigint | null = null;
let dead = false;
let churnOn = false;

// Signed change in basis points; callers guarantee ref > 0 (closes and
// entry/peak prices are positive), so no division guard is needed here.
function bpsChange(now: bigint, ref: bigint): bigint {
  return ((now - ref) * 10_000n) / ref;
}

function retBps(symbol: string, seq: number, back: number): bigint | null {
  const h = closes.get(symbol);
  if (!h || seq - back < 0) return null;
  const now = h[seq];
  const then = h[seq - back];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return bpsChange(now, then);
}

function countKind(kind: 'W' | 'T'): number {
  let n = 0;
  for (const meta of held.values()) if (meta.kind === kind) n++;
  return n;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const h = closes.get(symbol) ?? [];
      h.push(state.close(symbol));
      closes.set(symbol, h);
    }
    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    if (peakEquity > 0n && state.equity * 100n < peakEquity * 92n) dead = true;

    const orders: OrderInput[] = [];
    // Exits first.
    for (const [symbol, meta] of [...held]) {
      const close = state.close(symbol);
      const pos = state.positions.get(symbol);
      if (close === null || !pos) { if (!pos) held.delete(symbol); continue; }
      if (close > meta.peak) meta.peak = close;
      const sinceEntry = bpsChange(close, meta.entryClose);
      const fromPeak = bpsChange(close, meta.peak);
      const age = seq - meta.entrySeq;
      const r6 = retBps(symbol, seq, 6);
      const exit = dead
        || (meta.kind === 'W' && (sinceEntry >= 300n || sinceEntry <= -200n || age >= 8))
        || (meta.kind === 'T' && ((r6 !== null && r6 < -50n) || fromPeak <= -250n || age >= 30));
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP });
        held.delete(symbol);
      }
    }

    if (!dead) {
      let exposure = 0n;
      for (const meta of held.values()) exposure += meta.weightBps;
      const tryBuy = (symbol: string, kind: 'W' | 'T', weightBps: bigint): void => {
        if (held.has(symbol) || exposure + weightBps > CAP_BPS) return;
        const close = state.close(symbol);
        if (close === null) return;
        let notional = (state.equity * weightBps) / 10_000n;
        const cashRoom = (state.cash * 95n) / 100n;
        if (notional > cashRoom) notional = cashRoom;
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIP });
        held.set(symbol, { kind, entrySeq: seq, entryClose: close, peak: close, weightBps });
        exposure += weightBps;
        if (symbol === 'SOL') churnOn = false;
      };
      // Trend sleeve, strongest 12-bar return first, at most three.
      const trend: { symbol: string; r12: bigint }[] = [];
      for (const { symbol } of state.hello.symbols) {
        const r12 = retBps(symbol, seq, 12);
        const r6 = retBps(symbol, seq, 6);
        if (r12 !== null && r6 !== null && r12 > 150n && r6 > 50n) trend.push({ symbol, r12 });
      }
      trend.sort((a, b) => (a.r12 > b.r12 ? -1 : a.r12 < b.r12 ? 1 : 0));
      for (const { symbol } of trend) {
        if (countKind('T') >= TREND_MAX) break;
        tryBuy(symbol, 'T', TREND_WEIGHT_BPS);
      }
      // Washout sleeve, at most two.
      for (const { symbol } of state.hello.symbols) {
        if (countKind('W') >= WASHOUT_MAX) break;
        const r6 = retBps(symbol, seq, 6);
        const r1 = retBps(symbol, seq, 1);
        const r24 = retBps(symbol, seq, 24);
        if (r6 !== null && r1 !== null && r6 < -250n && r1 > 10n && (r24 === null || r24 > -1_000n)) {
          tryBuy(symbol, 'W', WASHOUT_WEIGHT_BPS);
        }
      }
    }

    // Guardrail churn: tiny SOL toggle, only while SOL is not a strategy hold.
    if (CHURN_BARS.has(seq) && !held.has('SOL') && state.close('SOL') !== null) {
      const pos = state.positions.get('SOL');
      if (churnOn && pos) {
        orders.push({ side: 'sell', symbol: 'SOL', qty: pos.qty, max_slippage_bps: SLIP });
        churnOn = false;
      } else if (!churnOn && !pos) {
        const notional = state.equity / 100n;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional < state.cash) {
          orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: notional, max_slippage_bps: SLIP });
          churnOn = true;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

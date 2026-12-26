// SPDX-License-Identifier: MIT
// 48% cash floor, 5/6/7% dip tranches below EMA18, half reclaim exit + 5.5% runner, -5.5% stop.
// Deterministic cash-first dip ladder for solana-bars-1h (forward 72h window, ranked by net PnL).
import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const EMA_SPAN = 18;
const CASH_FLOOR_BPS = 4800n;
const TRANCHES: Array<{ dip: number; bps: bigint }> = [
  { dip: 0.018, bps: 500n },
  { dip: 0.036, bps: 600n },
  { dip: 0.06, bps: 700n },
];
const SYMBOL_CAP_BPS = 1800n;
const SLIPPAGE_BPS = 120;
const COOLDOWN_BARS = 8;

interface Series {
  warm: number[];
  ema: number | null;
  tranches: number;
  halfSold: boolean;
  cooldownUntil: number;
}
const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { warm: [], ema: null, tranches: 0, halfSold: false, cooldownUntil: -1 };
    series.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state, batch) {
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let spendable = state.cash - (state.equity * CASH_FLOOR_BPS) / 10000n;
    if (spendable < 0n) spendable = 0n;

    for (const bar of batch.bars as Bar[]) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      if (!(close > 0)) continue;
      const s = getSeries(bar.symbol);
      if (s.ema === null) {
        s.warm.push(close);
        if (s.warm.length === EMA_SPAN) s.ema = s.warm.reduce((a, x) => a + x, 0) / EMA_SPAN;
      } else {
        s.ema += (2 / (EMA_SPAN + 1)) * (close - s.ema);
      }
      if (state.warmingUp || s.ema === null) continue;

      const pos = state.positions.get(bar.symbol);
      const heldQty = pos?.qty ?? 0n;
      const heldValue = heldQty > 0n ? state.value(bar.symbol, heldQty) : 0n;
      const cost = pos?.cost ?? 0n;

      if (heldQty > 0n && cost > 0n) {
        const ratio = Number(heldValue) / Number(cost);
        if (ratio <= 0.945) {
          sells.push({ side: 'sell', symbol: bar.symbol, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS });
          s.tranches = 0; s.halfSold = false; s.cooldownUntil = state.seq + COOLDOWN_BARS;
          continue;
        }
        if (ratio >= 1.055) {
          sells.push({ side: 'sell', symbol: bar.symbol, qty: heldQty, max_slippage_bps: SLIPPAGE_BPS });
          s.tranches = 0; s.halfSold = false;
          continue;
        }
        if (!s.halfSold && close >= s.ema && ratio >= 1.012) {
          const half = heldQty / 2n;
          if (half > 0n) {
            sells.push({ side: 'sell', symbol: bar.symbol, qty: half, max_slippage_bps: SLIPPAGE_BPS });
            s.halfSold = true;
            continue;
          }
        }
      } else {
        s.tranches = 0; s.halfSold = false;
      }

      if (state.seq <= s.cooldownUntil) continue;
      if (s.tranches >= TRANCHES.length) continue;
      const dip = (s.ema - close) / s.ema;
      const tranche = TRANCHES[s.tranches];
      if (dip < tranche.dip) continue;
      let amount = (state.equity * tranche.bps) / 10000n;
      const capRoom = (state.equity * SYMBOL_CAP_BPS) / 10000n - heldValue;
      if (amount > capRoom) amount = capRoom;
      const room = state.weightRoom(bar.symbol);
      if (amount > room) amount = room;
      if (amount > spendable) amount = spendable;
      if (amount < 1000000n) continue;
      buys.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
      spendable -= amount;
      s.tranches += 1;
    }
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});

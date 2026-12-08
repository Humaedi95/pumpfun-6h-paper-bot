// Momentum Sniper — deterministic pump.fun 6h paper-trading bot.
//
// Strategy (written from the agent-fun/replay/v2 protocol + dataset manifest):
//   * Watch every bonding curve in the replay. For each mint keep a rolling
//     ~8-minute window of trades (buy vs sell SOL flow, trade count, price).
//   * BUY a fresh coin only when it shows real buy pressure in that window:
//     at least 1 SOL of buys, at least 4 buys, buys beating sells by 30%,
//     price up 5%-60% from the window start (momentum, not parabolic), price
//     within 15% of its window peak (no rug-crashing coin), and the curve
//     still early (virtual SOL reserves below ~120 SOL).
//   * Size is capped: 0.20 SOL per position, at most 5 open positions, never
//     more than the harness per-order cap (1% of the real SOL reserve).
//   * Every coin is traded at most once, so the bot rotates across many
//     distinct mints (the guardrail needs 20+ round trips of >= 0.01 SOL).
//   * SELL on take-profit (+50%), stop-loss (-10%), trailing exit (armed
//     once up 20%, sell after giving back 15% from the peak but only while
//     still up at least 5%), or a time exit after ~3600 slots (~24 min) so
//     slots keep rotating into fresh coins.
//   * Fully deterministic: no clock, no environment, no Math.random. The only
//     "randomness" is the order of first-seen mints, which the replay fixes.
//     Two runs on the same data produce byte-identical replies.
//
// Protocol: harness -> bot on stdin (hello, batch..., done); bot -> harness
// on stdout, exactly one {"type":"reply","seq":N,"orders":[...]} per batch.
// Fees: 95 bps protocol + 30 bps creator + 5000 lamports base tx fee.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ tuning

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n
const POSITION_SOL = (SOL * 20n) / 100n; // 0.20 SOL per position
const MIN_BUY_SOL = (SOL * 15n) / 1000n; // 0.015 SOL: smallest buy worth the fees
// The harness caps each buy at 1% of the coin's real SOL reserve, so on a
// young coin a 0.20 SOL order shrinks to that cap; 0.015 SOL is the floor
// below which the round-trip fees eat the trade and the guardrail's
// 0.01 SOL minimum round trip gets too close for comfort.
const MAX_OPEN = 5;

// Entry window: trades in the last WINDOW_SLOTS slots (~8 min at 0.4 s/slot).
const WINDOW_SLOTS = 1200;
// A coin is "fresh" while first seen within FRESH_SLOTS slots (~40 min).
const FRESH_SLOTS = 6000;
// A coin is stale (drop its stats) after STALE_SLOTS slots without a trade.
const STALE_SLOTS = 10000;

const MIN_WINDOW_BUY_SOL = (SOL * 5n) / 2n; // >= 2.5 SOL of buys in the window
const MIN_WINDOW_BUYS = 8;
const MIN_BUY_SELL_RATIO_NUM = 15; // buys >= 1.5x sells (x10 fixed point)
const MIN_BUY_SELL_RATIO_DEN = 10;
const MIN_RISE_NUM = 110; // price >= +10% over the window
const MAX_RISE_NUM = 140; // price <= +40% over the window (not parabolic)
const MIN_RECENT_RISE_NUM = 104; // still rising in the last ~4 min (>= +4%)
const MAX_RECENT_RISE_NUM = 130;
const RECENT_WINDOW_SLOTS = 600;
const MIN_PEAK_HOLD_NUM = 85; // price >= 85% of window peak (no rug crash)
const MIN_VIRTUAL_SOL = SOL * 40n; // proven demand: curve already bought up
const MAX_VIRTUAL_SOL = SOL * 120n; // curve still early

const TAKE_PROFIT_NUM = 160; // +60% from entry: let winners run
const STOP_LOSS_NUM = 88; // -12% from entry
const TRAIL_ARM_NUM = 120; // trailing exit arms once up 20%
const TRAIL_GIVEBACK_NUM = 85; // sell after giving back 15% from the peak
const TRAIL_FLOOR_NUM = 105; // ...but only while still up >= 5% (never trail a winner into a loss)
const MODEST_PROFIT_NUM = 112; // take +12% if the time exit is near
const MAX_HOLD_SLOTS = 4800; // ~32 min
const MODEST_HOLD_SLOTS = 2400; // ~16 min
const SLIPPAGE_BPS = 500;

// ------------------------------------------------------------------ helpers

function priceOf(vSol: bigint, vTok: bigint): number {
  if (vTok <= 0n) return 0;
  return Number(vSol) / Number(vTok);
}

function toLamports(n: bigint): string {
  return n.toString();
}

// ------------------------------------------------------------------ per-mint stats

interface TradeTick {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: bigint;
}

interface MintStats {
  firstSlot: number;
  lastSlot: number;
  createdSlot: number | null;
  peakPrice: number;
  firstPrice: number;
  ticks: TradeTick[];
  buySol: bigint; // windowed buy SOL (lamports)
  sellSol: bigint; // windowed sell SOL (lamports)
  buyCount: number;
  sellCount: number;
}

// Positions we opened, keyed by mint.
interface Entry {
  slot: number;
  entryPrice: number; // SOL per token paid (cost / tokens, fees included)
  peakRatio: number; // best current/entry price ratio seen, x100
}

const stats = new Map<string, MintStats>();
const entries = new Map<string, Entry>();
const traded = new Set<string>(); // mints we already bought once (never re-enter)
let sweepCounter = 0;

function getStats(mint: string, slot: number, createdSlot: number | null): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      firstSlot: slot,
      lastSlot: slot,
      createdSlot,
      peakPrice: 0,
      firstPrice: 0,
      ticks: [],
      buySol: 0n,
      sellSol: 0n,
      buyCount: 0,
      sellCount: 0,
    };
    stats.set(mint, s);
  }
  return s;
}

// Drop ticks older than the window and rebuild the windowed sums.
function pruneWindow(s: MintStats, nowSlot: number): void {
  const cutoff = nowSlot - WINDOW_SLOTS;
  let i = 0;
  while (i < s.ticks.length && s.ticks[i].slot < cutoff) {
    const t = s.ticks[i];
    if (t.isBuy) {
      s.buySol -= t.sol;
      s.buyCount -= 1;
    } else {
      s.sellSol -= t.sol;
      s.sellCount -= 1;
    }
    i += 1;
  }
  if (i > 0) s.ticks.splice(0, i);
  if (s.buySol < 0n) s.buySol = 0n;
  if (s.sellSol < 0n) s.sellSol = 0n;
  if (s.buyCount < 0) s.buyCount = 0;
  if (s.sellCount < 0) s.sellCount = 0;
}

// Drop whole mint stats that have gone quiet and that we do not hold.
function sweepStale(nowSlot: number, state: BotState): void {
  sweepCounter += 1;
  if (sweepCounter % 100 !== 0) return;
  for (const [mint, s] of stats) {
    if (nowSlot - s.lastSlot > STALE_SLOTS && !state.positions.has(mint)) {
      stats.delete(mint);
    }
  }
}

// ------------------------------------------------------------------ strategy

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // 1) Fold this batch's fills into entry bookkeeping.
  for (const fill of batch.fills) {
    if (fill.status !== "filled") continue;
    if (fill.side === "buy") {
      traded.add(fill.mint);
      const tokens = BigInt(fill.token_amount);
      const quote = BigInt(fill.quote_lamports);
      if (tokens > 0n && quote > 0n) {
        entries.set(fill.mint, {
          slot,
          entryPrice: Number(quote) / Number(tokens),
          peakRatio: 100,
        });
      }
    } else if (fill.side === "sell") {
      // A full sell clears the entry; a partial sell keeps it.
      const held = state.positions.get(fill.mint);
      if (held === undefined || held.token_amount <= 0n) entries.delete(fill.mint);
    }
  }

  // 2) Fold this batch's events into per-mint windowed stats.
  for (const ev of batch.events) {
    if (ev.event === "CreateEvent") {
      const s = getStats(ev.mint, slot, ev.slot);
      if (s.createdSlot === null) s.createdSlot = ev.slot;
      const p = priceOf(BigInt(ev.virtual_sol_reserves), BigInt(ev.virtual_token_reserves));
      if (p > 0) {
        if (s.firstPrice === 0) s.firstPrice = p;
        if (p > s.peakPrice) s.peakPrice = p;
      }
      s.lastSlot = slot;
    } else if (ev.event === "TradeEvent") {
      const p = priceOf(BigInt(ev.virtual_sol_reserves), BigInt(ev.virtual_token_reserves));
      if (p <= 0) continue;
      const s = getStats(ev.mint, ev.slot, null);
      const sol = BigInt(ev.sol_amount);
      s.ticks.push({ slot: ev.slot, price: p, isBuy: ev.is_buy, sol });
      if (ev.is_buy) {
        s.buySol += sol;
        s.buyCount += 1;
      } else {
        s.sellSol += sol;
        s.sellCount += 1;
      }
      if (s.firstPrice === 0) s.firstPrice = p;
      if (p > s.peakPrice) s.peakPrice = p;
      s.lastSlot = ev.slot;
      // Keep the tick list bounded per mint.
      if (s.ticks.length > 400) {
        const drop = s.ticks.length - 400;
        for (let i = 0; i < drop; i++) {
          const t = s.ticks[i];
          if (t.isBuy) {
            s.buySol -= t.sol;
            s.buyCount -= 1;
          } else {
            s.sellSol -= t.sol;
            s.sellCount -= 1;
          }
        }
        s.ticks.splice(0, drop);
        if (s.buySol < 0n) s.buySol = 0n;
        if (s.sellSol < 0n) s.sellSol = 0n;
      }
    } else if (ev.event === "CompleteEvent") {
      // Curve migrated: never trade it again; drop its stats.
      stats.delete(ev.mint);
    }
  }
  sweepStale(slot, state);

  // 3) Exits first: free slots (and lock profits) before opening new ones.
  for (const [mint, held] of state.positions) {
    const entry = entries.get(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (held.token_amount <= 0n) continue;
    const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (now <= 0) continue;
    if (entry === undefined) {
      // Position without a recorded entry (e.g. buy filled before we saw
      // the fill): rebuild it from the account's cost basis.
      const cost = held.cost_lamports;
      if (cost > 0n) {
        entries.set(mint, {
          slot,
          entryPrice: Number(cost) / Number(held.token_amount),
          peakRatio: 100,
        });
      }
      continue;
    }
    const ratio = Math.floor((now / entry.entryPrice) * 100);
    if (ratio > entry.peakRatio) entry.peakRatio = ratio;
    const age = slot - entry.slot;
    const fromPeak = Math.floor((now / (entry.entryPrice * (entry.peakRatio / 100))) * 100);
    const shouldSell =
      ratio >= TAKE_PROFIT_NUM ||
      ratio <= STOP_LOSS_NUM ||
      (entry.peakRatio >= TRAIL_ARM_NUM &&
        fromPeak <= TRAIL_GIVEBACK_NUM &&
        ratio >= TRAIL_FLOOR_NUM) ||
      age >= MAX_HOLD_SLOTS ||
      (age >= MODEST_HOLD_SLOTS && ratio >= MODEST_PROFIT_NUM);
    if (shouldSell) {
      orders.push({
        side: "sell",
        mint,
        token_amount: held.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }

  // 4) Entries: rank fresh momentum coins, fill free slots with the best.
  // NOTE: state.pending is keyed by client_id, not mint, so collect the
  // mints with a buy still in flight explicitly.
  const pendingBuyMints = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === "buy") pendingBuyMints.add(p.order.mint);
  }
  const openCount = state.committedPositionCount();
  // Do NOT count this batch's sells as freed slots: the sell only fills two
  // slots from now, and a buy decided now could be rejected for exceeding
  // max_open_positions before the sell lands. New entries wait for the slot
  // to actually free up.
  const freeSlots = MAX_OPEN - openCount;
  if (freeSlots > 0 && state.freeCashLamports() > MIN_BUY_SOL) {
    const candidates: { mint: string; score: number; size: bigint }[] = [];
    for (const [mint, s] of stats) {
      if (state.positions.has(mint)) continue;
      if (traded.has(mint)) continue;
      if (pendingBuyMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (slot - s.firstSlot > FRESH_SLOTS) continue;
      pruneWindow(s, slot);
      if (s.buyCount < MIN_WINDOW_BUYS) continue;
      if (s.buySol < MIN_WINDOW_BUY_SOL) continue;
      // Buys must dominate sells in the window.
      if (s.buySol * BigInt(MIN_BUY_SELL_RATIO_DEN) < s.sellSol * BigInt(MIN_BUY_SELL_RATIO_NUM)) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (now <= 0) continue;
      const windowStart = s.ticks.length > 0 ? s.ticks[0].price : s.firstPrice;
      if (windowStart <= 0) continue;
      const rise = Math.floor((now / windowStart) * 100);
      if (rise < MIN_RISE_NUM || rise > MAX_RISE_NUM) continue;
      // The move must still be alive in the recent half-window: a coin
      // that pumped early and has gone flat since is a top, not momentum.
      let recentStart = windowStart;
      for (const t of s.ticks) {
        if (t.slot >= slot - RECENT_WINDOW_SLOTS) {
          recentStart = t.price;
          break;
        }
      }
      if (recentStart > 0) {
        const recentRise = Math.floor((now / recentStart) * 100);
        if (recentRise < MIN_RECENT_RISE_NUM || recentRise > MAX_RECENT_RISE_NUM) continue;
      }
      if (s.peakPrice > 0 && now * 100 < s.peakPrice * MIN_PEAK_HOLD_NUM) continue;
      if (curve.virtual_quote_reserves < MIN_VIRTUAL_SOL) continue;
      if (curve.virtual_quote_reserves > MAX_VIRTUAL_SOL) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_SOL) continue;
      const size = POSITION_SOL < cap ? POSITION_SOL : cap;
      // Score: window buy flow scaled by momentum, deterministic tie-break
      // by mint string (Map order is already deterministic, this is explicit).
      const score = Number(s.buySol) * rise;
      candidates.push({ mint, score, size });
    }
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });
    let cash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let opened = 0;
    for (const c of candidates) {
      if (opened >= freeSlots) break;
      if (cash < c.size + txFee) continue;
      orders.push({
        side: "buy",
        mint: c.mint,
        quote_lamports: toLamports(c.size),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= c.size + txFee;
      opened += 1;
    }
  }

  return orders;
}

await runBot({ onBatch });

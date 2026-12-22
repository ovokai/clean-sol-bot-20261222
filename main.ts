// Clean Hourly Solana Paper Bot Benchmark (Dec 22) entry.
//
// Strategy (chosen by backtest on the kit dev window, see README):
// cross-sectional momentum rotation on a 12h cadence. Every 12 scored
// bars, rank the universe by volatility-adjusted blended momentum
// (0.6 * 12h return + 0.4 * 24h return, divided by the stdev of the
// last 12 hourly log returns). Hold the top 5 names whose blended
// momentum is positive, 20% of equity each (the 25% per-symbol cap
// leaves headroom for drift); hold cash for any slot with no positive
// candidate. Rebalancing is two-step because a sell's proceeds cannot
// fund a buy in the same reply: sells go out on the decision bar, buys
// on the next bar. A small safeguard guarantees the 8-trade minimum:
// late in the window, if fewer than 10 orders have filled, toggle a
// small SOL position a few times.
//
// Protocol: agent-fun/bars-replay/v1, one JSON line in / one reply line
// out per batch. Deterministic: no clock, no randomness, no network,
// no filesystem writes. Zero dependencies; erasable TypeScript only.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; c: string }
interface Fill { status: string }
interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: { symbol: string; qty: string }[];
  };
}
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const REBALANCE_EVERY = 12; // scored bars between decisions
const TOP_K = 5;
const TARGET_BPS = 2000n; // 20% of equity per held name
const SLIPPAGE_BPS = 300;
const MIN_ORDER_UNITS = 5_000_000n; // $5, above the $1 protocol minimum

let hello: Hello | null = null;
const closes = new Map<string, number[]>(); // close prices, scale-free ratios only
const latestClose = new Map<string, bigint>();
let pendingTarget: Map<string, bigint> | null = null; // symbol -> target bps, buys due next bar
let filledCount = 0;

function positionValue(symbol: string, qty: bigint): bigint {
  if (!hello) return 0n;
  const meta = hello.symbols.find((s) => s.symbol === symbol);
  const price = latestClose.get(symbol);
  if (!meta || price === undefined) return 0n;
  const num = qty * price * 10n ** BigInt(hello.capital.quote_scale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / den;
}

function score(symbol: string): number | null {
  const c = closes.get(symbol);
  if (!c || c.length < 13) return null;
  const n = c.length;
  let mom = c[n - 1] / c[n - 13] - 1; // 12h return
  if (n >= 25) mom = 0.6 * mom + 0.4 * (c[n - 1] / c[n - 25] - 1);
  if (mom <= 0) return null;
  const rets: number[] = [];
  for (let i = n - 12; i < n; i++) rets.push(Math.log(c[i] / c[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  return mom / Math.max(vol, 1e-6);
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const warmup = hello.warmup_bars ?? 0;
  const idx = batch.seq - warmup;
  if (idx < 0) return []; // warm-up: build history only

  const equity = BigInt(batch.account.equity_quote_units);
  const cash = BigInt(batch.account.cash_quote_units);
  const held = new Map<string, bigint>();
  for (const p of batch.account.positions) held.set(p.symbol, BigInt(p.qty));
  const orders: Order[] = [];
  const id = (symbol: string) => `o${batch.seq}-${symbol}`;

  // Step 2 of a rebalance: buys toward the target set last bar, now
  // that sell proceeds have landed in cash.
  if (pendingTarget) {
    let budget = cash;
    for (const [symbol, bps] of pendingTarget) {
      const target = (equity * bps) / 10000n;
      const current = positionValue(symbol, held.get(symbol) ?? 0n);
      let spend = target - current;
      const weightRoom = (equity * BigInt(Math.min(hello.caps.max_weight_bps, 2400))) / 10000n - current;
      if (spend > weightRoom) spend = weightRoom;
      if (spend > budget) spend = budget;
      if (spend >= MIN_ORDER_UNITS) {
        orders.push({ side: 'buy', client_id: id(symbol), symbol, notional_quote_units: spend.toString(), max_slippage_bps: SLIPPAGE_BPS });
        budget -= spend;
      }
    }
    pendingTarget = null;
    return orders.slice(0, hello.caps.max_orders_per_bar);
  }

  // Minimum-trade safeguard: near the end of a 72-bar window, make
  // sure at least 8 orders fill by toggling a small SOL position.
  if ((idx === 56 || idx === 60 || idx === 64 || idx === 68) && filledCount < 10) {
    const solQty = held.get('SOL') ?? 0n;
    const solValue = positionValue('SOL', solQty);
    if (solValue * 100n < equity * 3n && cash >= MIN_ORDER_UNITS) {
      const spend = equity / 25n < cash ? equity / 25n : cash; // 4% of equity
      if (spend >= MIN_ORDER_UNITS) {
        orders.push({ side: 'buy', client_id: id('SOL'), symbol: 'SOL', notional_quote_units: spend.toString(), max_slippage_bps: SLIPPAGE_BPS });
      }
    } else if (solQty > 1n) {
      orders.push({ side: 'sell', client_id: id('SOL'), symbol: 'SOL', qty: (solQty / 2n).toString(), max_slippage_bps: SLIPPAGE_BPS });
    } else {
      // Fully invested without SOL: trim ~4% of equity from the largest
      // position instead; the freed cash funds a later toggle buy.
      let best: { symbol: string; qty: bigint; value: bigint } | null = null;
      for (const [symbol, qty] of held) {
        const value = positionValue(symbol, qty);
        if (qty > 1n && value >= MIN_ORDER_UNITS && (!best || value > best.value)) {
          best = { symbol, qty, value };
        }
      }
      if (best) {
        const trim = equity / 25n;
        const sellQty = trim >= best.value ? best.qty / 2n : (best.qty * trim) / best.value;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', client_id: id(best.symbol), symbol: best.symbol, qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }
    if (orders.length > 0) return orders;
  }

  // Decision bar: rank, set target, send sells (buys follow next bar).
  if (idx === 0 || idx % REBALANCE_EVERY !== 0) return [];
  const ranked = hello.symbols
    .map((s) => ({ symbol: s.symbol, score: score(s.symbol) }))
    .filter((r): r is { symbol: string; score: number } => r.score !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const target = new Map<string, bigint>();
  for (const r of ranked.slice(0, TOP_K)) target.set(r.symbol, TARGET_BPS);
  pendingTarget = target;

  for (const [symbol, qty] of held) {
    if (qty <= 0n) continue;
    const targetValue = (equity * (target.get(symbol) ?? 0n)) / 10000n;
    const current = positionValue(symbol, qty);
    if (current > targetValue + equity / 50n) {
      // Sell the excess fraction of the position (all of it if exiting).
      const excess = current - targetValue;
      const sellQty = targetValue === 0n ? qty : (qty * excess) / current;
      if (sellQty > 0n && excess >= MIN_ORDER_UNITS) {
        orders.push({ side: 'sell', client_id: id(symbol), symbol, qty: sellQty.toString(), max_slippage_bps: SLIPPAGE_BPS });
      }
    }
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed) as Hello | Batch | { type: string };
  if (msg.type === 'hello') {
    hello = msg as Hello;
    for (const s of hello.symbols) closes.set(s.symbol, []);
    return;
  }
  if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, arr);
      latestClose.set(bar.symbol, BigInt(bar.c));
    }
    for (const fill of batch.fills ?? []) {
      if (fill.status === 'filled') filledCount++;
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
    return;
  }
  // 'done' or anything else: no reply.
});

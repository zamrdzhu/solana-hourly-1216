// Hourly Solana bars bot: breadth-aware cross-sectional momentum rotation.
//
// Protocol: agent-fun/bars-replay/v1 (hello / batch / done on stdin, one reply
// line per batch on stdout). Orders decided on a batch fill at the next bar's
// open, so every decision uses only bars already seen.
//
// Strategy (long only, deterministic, no clock / network / randomness):
//   * Score every symbol each bar from 6h/12h/24h close momentum plus a
//     6-vs-24 EMA trend term, normalised by the square root of 24h realised
//     volatility so a wild memecoin does not outrank a steadier mover on raw
//     percentage alone.
//   * Absolute filter: a symbol is only bought when its own 12h return clears
//     +0.4% and its score is positive. In a falling tape the book goes flat
//     instead of averaging into buy-and-hold losses.
//   * Hold the top 2 qualifiers at 24% of equity each (under the 25% weight
//     cap). Breadth scales exposure up: 3 names when at least 5 of 7 symbols
//     are up over 12h with a positive median, 4 names (~96% exposure) when
//     breadth is strong (>=6 of 7 up, median 12h return above +1.5%), so a
//     broad rally is not met lagging buy-and-hold in cash.
//   * Rebalance every 12 bars; between rebalances only risk exits trade:
//     a -5% hard stop from entry cost, and a -4% trailing stop once a position
//     has been up at least +3%. Hysteresis keeps a held name ranked 4th.
//   * Position bands: top up only below 85% of target weight, trim only above
//     125%, so fees (10 bps + 5 bps slippage + impact per side) are not paid
//     for cosmetic rebalancing.
//   * Participation floor: if the tape stayed too weak to trade, small 10%
//     positions in the two best-ranked names are opened at scored bars 24/48
//     so the entry still makes the minimum number of trades.
//   * Sell proceeds cannot fund buys in the same reply, so a rotation whose
//     buys were cash-starved is completed on the following bar.

import { createInterface } from "node:readline";

const REBALANCE_EVERY = 12;
const TOP_K = 2;
const TOP_K_STRONG = 4;
const TARGET_WEIGHT = 0.24;
const ABS_MIN_12H = 0.004;
const BREADTH_STRONG = 6;
const MEDIAN_STRONG = 0.015;
const HARD_STOP = -0.05;
const TRAIL_ARM = 0.03;
const TRAIL_STOP = -0.04;
const BAND_LO = 0.85;
const BAND_HI = 1.25;
const MAX_SLIPPAGE_BPS = 300;
const FLOOR_WEIGHT = 0.1;
const FLOOR_BARS = new Set([24, 48]);
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units (the harness minimum)

type Order = Record<string, string | number>;

class Bot {
  hello: any;
  symbols: string[];
  meta = new Map<string, any>();
  quoteScale: number;
  warmup: number;
  closes = new Map<string, number[]>();
  cash: bigint;
  equity: bigint;
  positions = new Map<string, { qty: bigint; cost: bigint }>();
  peakClose = new Map<string, number>();
  lastRebalance = -1e9;
  filledTrades = 0;
  ordersSent = 0;
  seq = -1;
  pendingTargets: Map<string, number> | null = null;

  constructor(hello: any) {
    this.hello = hello;
    this.symbols = hello.symbols.map((s: any) => s.symbol);
    for (const s of hello.symbols) {
      this.meta.set(s.symbol, s);
      this.closes.set(s.symbol, []);
    }
    this.quoteScale = hello.capital.quote_scale;
    this.warmup = Number(hello.warmup_bars ?? 0);
    this.cash = BigInt(hello.capital.quote_units);
    this.equity = this.cash;
  }

  applyBatch(batch: any) {
    this.seq = batch.seq;
    for (const bar of batch.bars) {
      const series = this.closes.get(bar.symbol);
      if (series) series.push(Number(bar.c));
    }
    for (const fill of batch.fills ?? []) {
      if (fill.status === "filled") this.filledTrades += 1;
    }
    this.cash = BigInt(batch.account.cash_quote_units);
    this.equity = BigInt(batch.account.equity_quote_units);
    this.positions = new Map();
    for (const p of batch.account.positions) {
      if (BigInt(p.qty) > 0n) {
        this.positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
      }
    }
    for (const sym of [...this.peakClose.keys()]) {
      if (!this.positions.has(sym)) this.peakClose.delete(sym);
    }
    for (const sym of this.positions.keys()) {
      const series = this.closes.get(sym)!;
      if (series.length) {
        const latest = series[series.length - 1];
        this.peakClose.set(sym, Math.max(this.peakClose.get(sym) ?? latest, latest));
      }
    }
  }

  value(sym: string, qty: bigint): bigint {
    const series = this.closes.get(sym)!;
    if (qty <= 0n || !series.length) return 0n;
    const meta = this.meta.get(sym);
    const latest = BigInt(series[series.length - 1]);
    return (qty * latest * 10n ** BigInt(this.quoteScale)) /
      10n ** BigInt(meta.qty_scale + meta.price_scale);
  }

  ret(sym: string, bars: number): number {
    const c = this.closes.get(sym)!;
    if (c.length <= bars || c[c.length - 1 - bars] <= 0) return 0;
    return c[c.length - 1] / c[c.length - 1 - bars] - 1;
  }

  emaRatio(sym: string, fast = 6, slow = 24): number {
    const c = this.closes.get(sym)!;
    if (c.length < 3) return 0;
    const window = c.slice(-72);
    const ema = (k: number) => {
      const a = 2 / (k + 1);
      let e = window[0];
      for (let i = 1; i < window.length; i++) e = a * window[i] + (1 - a) * e;
      return e;
    };
    const slowE = ema(slow);
    return slowE > 0 ? ema(fast) / slowE - 1 : 0;
  }

  volatility(sym: string, bars = 24): number {
    const c = this.closes.get(sym)!;
    const rets: number[] = [];
    for (let i = Math.max(1, c.length - bars); i < c.length; i++) {
      if (c[i - 1] > 0 && c[i] > 0) rets.push(Math.log(c[i] / c[i - 1]));
    }
    if (rets.length < 3) return 0.01;
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
    return Math.max(Math.sqrt(variance), 0.0005);
  }

  score(sym: string): number {
    const mom = 0.5 * this.ret(sym, 6) + 0.3 * this.ret(sym, 12) + 0.2 * this.ret(sym, 24);
    const trend = 0.5 * this.emaRatio(sym);
    return (mom + trend) / (10 * Math.sqrt(this.volatility(sym)));
  }

  riskExits(): Set<string> {
    const exits = new Set<string>();
    for (const [sym, pos] of this.positions) {
      const heldValue = Number(this.value(sym, pos.qty));
      const cost = Number(pos.cost);
      if (cost > 0 && heldValue / cost - 1 < HARD_STOP) {
        exits.add(sym);
        continue;
      }
      const peak = this.peakClose.get(sym);
      const series = this.closes.get(sym)!;
      const latest = series[series.length - 1];
      if (peak && latest) {
        const peakValue = (heldValue * peak) / latest;
        if (cost > 0 && peakValue / cost - 1 > TRAIL_ARM && latest / peak - 1 < TRAIL_STOP) {
          exits.add(sym);
        }
      }
    }
    return exits;
  }

  decide(): Order[] {
    const scoredBar = this.seq - this.warmup;
    if (scoredBar < 0) return []; // warm-up: orders would be rejected
    const held = new Set(this.positions.keys());
    const exits = this.riskExits();
    if (this.pendingTargets !== null && exits.size === 0) {
      const targets = this.pendingTargets;
      this.pendingTargets = null;
      return this.ordersFor(targets, exits);
    }
    const due = this.seq - this.lastRebalance >= REBALANCE_EVERY || exits.size > 0 || held.size === 0;
    const floorDue = FLOOR_BARS.has(scoredBar) && this.filledTrades + this.ordersSent < 6;
    if (!due && !floorDue) return [];

    const scores = new Map(this.symbols.map((s) => [s, this.score(s)]));
    const ranked = [...this.symbols].sort(
      (a, b) => scores.get(b)! - scores.get(a)! || (a < b ? -1 : 1),
    );
    const r12 = new Map(this.symbols.map((s) => [s, this.ret(s, 12)]));
    const breadth = this.symbols.filter((s) => r12.get(s)! > 0).length;
    const medianR12 = [...r12.values()].sort((a, b) => a - b)[Math.floor(r12.size / 2)];
    const topK =
      breadth >= BREADTH_STRONG && medianR12 > MEDIAN_STRONG ? TOP_K_STRONG
      : breadth >= 5 && medianR12 > 0.005 ? 3
      : TOP_K;

    const targets = new Map<string, number>();
    for (const sym of ranked) {
      if (targets.size >= topK) break;
      if (exits.has(sym)) continue;
      if (r12.get(sym)! <= ABS_MIN_12H || scores.get(sym)! <= 0) continue;
      targets.set(sym, TARGET_WEIGHT);
    }
    // hysteresis: keep a held name ranked just outside the cut
    for (const sym of held) {
      if (
        !targets.has(sym) && !exits.has(sym) &&
        ranked.indexOf(sym) <= topK && targets.size < topK &&
        r12.get(sym)! > ABS_MIN_12H - 0.01
      ) {
        targets.set(sym, TARGET_WEIGHT);
      }
    }
    // participation floor: weakest-tape insurance for the trade minimum
    if (floorDue && targets.size === 0) {
      for (const sym of ranked.slice(0, 2)) {
        if (!exits.has(sym)) targets.set(sym, FLOOR_WEIGHT);
      }
    }

    this.lastRebalance = this.seq;
    return this.ordersFor(targets, exits);
  }

  ordersFor(targets: Map<string, number>, exits: Set<string>): Order[] {
    const orders: Order[] = [];
    // sells first: exits and names dropped from the target book
    for (const sym of [...this.positions.keys()].sort()) {
      if (exits.has(sym) || !targets.has(sym)) {
        orders.push({
          side: "sell",
          symbol: sym,
          qty: this.positions.get(sym)!.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    // then buys / top-ups / trims toward target weights
    let cashLeft = this.cash;
    const byWeight = [...targets.entries()].sort((a, b) => b[1] - a[1]);
    for (const [sym, weight] of byWeight) {
      if (exits.has(sym)) continue;
      const targetValue = BigInt(Math.floor(weight * Number(this.equity)));
      const heldQty = this.positions.get(sym)?.qty ?? 0n;
      const current = this.value(sym, heldQty);
      if (Number(current) < Number(targetValue) * BAND_LO) {
        const wanted = targetValue - current;
        const affordable = (cashLeft * 995n) / 1000n;
        const spend = wanted < affordable ? wanted : affordable;
        if (Number(spend) < Number(wanted) * 0.9) {
          this.pendingTargets = new Map(targets);
        }
        if (spend >= MIN_NOTIONAL) {
          orders.push({
            side: "buy",
            symbol: sym,
            notional_quote_units: spend.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= spend;
        }
      } else if (Number(current) > Number(targetValue) * BAND_HI && heldQty > 0n) {
        const excess = current - targetValue;
        const qty = (heldQty * excess) / current;
        if (qty > 0n) {
          orders.push({
            side: "sell",
            symbol: sym,
            qty: qty.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
    const cap = Number(this.hello.caps.max_orders_per_bar);
    const capped = orders.slice(0, cap);
    for (const order of capped) {
      this.ordersSent += 1;
      order.client_id = `o${this.ordersSent}`;
    }
    return capped;
  }
}

let bot: Bot | null = null;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "hello") {
    bot = new Bot(msg);
  } else if (msg.type === "batch" && bot) {
    bot.applyBatch(msg);
    const orders = bot.decide();
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    rl.close();
  }
});

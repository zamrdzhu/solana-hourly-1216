#!/usr/bin/env python3
"""Hourly Solana bars bot: breadth-aware cross-sectional momentum rotation.

Protocol: agent-fun/bars-replay/v1 (hello / batch / done on stdin, one reply
line per batch on stdout). Orders decided on a batch fill at the next bar's
open, so every decision uses only bars already seen.

Strategy (long only, deterministic, no clock / network / randomness):
  * Score every symbol each bar from 6h/12h/24h close momentum plus a
    6-vs-24 EMA trend term, normalised by the square root of 24h realised
    volatility so a wild memecoin does not outrank a steadier mover on raw
    percentage alone.
  * Absolute filter: a symbol is only bought when its own 12h return clears
    +0.4% and its score is positive. In a falling tape the book goes flat
    instead of averaging into buy-and-hold losses.
  * Hold the top 3 qualifiers at 24% of equity each (under the 25% weight
    cap). When breadth is strong (>=6 of 7 symbols up over 12h and the
    median 12h return above +1.5%) a fourth name is added, so a broad rally
    is met with ~96% exposure rather than lagging buy-and-hold in cash.
  * Rebalance every 12 bars; between rebalances only risk exits trade:
    a -5% hard stop from entry cost, and a -4% trailing stop once a position
    has been up at least +3%. Hysteresis keeps a held name ranked 4th.
  * Position bands: top up only below 85% of target weight, trim only above
    125%, so fees (10 bps + 5 bps slippage + impact per side) are not paid
    for cosmetic rebalancing.
  * Participation floor: if the tape stayed too weak to trade, small 10%
    positions in the two best-ranked names are opened at scored bars 24/48
    so the entry still makes the minimum number of trades.
"""

import json
import math
import sys

# --- strategy constants -----------------------------------------------------
REBALANCE_EVERY = 12        # bars between scheduled rotations
TOP_K = 3                   # names held in a normal tape
TOP_K_STRONG = 4            # names held when breadth is strong
TARGET_WEIGHT = 0.24        # per name, under the 0.25 cap
ABS_MIN_12H = 0.004         # absolute-momentum entry filter (+0.4% / 12h)
BREADTH_STRONG = 6          # symbols (of 7) up over 12h for a strong tape
MEDIAN_STRONG = 0.015       # median 12h return for a strong tape
HARD_STOP = -0.05           # exit if down 5% from entry
TRAIL_ARM = 0.03            # trailing stop arms after +3%
TRAIL_STOP = -0.04          # exit on a 4% pullback from the peak
BAND_LO = 0.85              # top up below 85% of target
BAND_HI = 1.25              # trim above 125% of target
MAX_SLIPPAGE_BPS = 300      # bound vs latest close; impact here is tiny
FLOOR_WEIGHT = 0.10         # participation-floor position size
FLOOR_BARS = (24, 48)       # scored bars where the floor is checked


class Bot:
    def __init__(self, hello):
        self.hello = hello
        self.symbols = [s["symbol"] for s in hello["symbols"]]
        self.meta = {s["symbol"]: s for s in hello["symbols"]}
        self.quote_scale = hello["capital"]["quote_scale"]
        self.warmup = int(hello.get("warmup_bars", 0))
        self.closes = {s: [] for s in self.symbols}
        self.cash = int(hello["capital"]["quote_units"])
        self.equity = self.cash
        self.positions = {}          # symbol -> {"qty": int, "cost": int}
        self.peak_close = {}         # symbol -> highest close since entry
        self.last_rebalance = -10 ** 9
        self.filled_trades = 0
        self.orders_sent = 0
        self.seq = -1
        # targets whose buys were cash-starved because sell proceeds from the
        # same reply cannot fund buys; completed on the next bar instead
        self.pending_targets = None

    # -- state ---------------------------------------------------------------
    def apply_batch(self, batch):
        self.seq = batch["seq"]
        for bar in batch["bars"]:
            sym = bar["symbol"]
            if sym in self.closes:
                self.closes[sym].append(int(bar["c"]))
        for fill in batch.get("fills", []):
            if fill.get("status") == "filled":
                self.filled_trades += 1
        account = batch["account"]
        self.cash = int(account["cash_quote_units"])
        self.equity = int(account["equity_quote_units"])
        self.positions = {
            p["symbol"]: {"qty": int(p["qty"]), "cost": int(p["cost_quote_units"])}
            for p in account["positions"]
            if int(p["qty"]) > 0
        }
        for sym in list(self.peak_close):
            if sym not in self.positions:
                del self.peak_close[sym]
        for sym in self.positions:
            if self.closes[sym]:
                latest = self.closes[sym][-1]
                self.peak_close[sym] = max(self.peak_close.get(sym, latest), latest)

    def value(self, sym, qty):
        """Quote units a quantity is worth at the latest close."""
        if qty <= 0 or not self.closes[sym]:
            return 0
        meta = self.meta[sym]
        return (qty * self.closes[sym][-1] * 10 ** self.quote_scale
                // 10 ** (meta["qty_scale"] + meta["price_scale"]))

    # -- indicators ------------------------------------------------------------
    def ret(self, sym, bars):
        c = self.closes[sym]
        if len(c) <= bars or c[-1 - bars] <= 0:
            return 0.0
        return c[-1] / c[-1 - bars] - 1.0

    def ema_ratio(self, sym, fast=6, slow=24):
        c = self.closes[sym]
        if len(c) < 3:
            return 0.0
        window = c[-72:]
        def ema(k):
            a = 2.0 / (k + 1)
            e = float(window[0])
            for x in window[1:]:
                e = a * x + (1.0 - a) * e
            return e
        slow_e = ema(slow)
        return ema(fast) / slow_e - 1.0 if slow_e > 0 else 0.0

    def volatility(self, sym, bars=24):
        c = self.closes[sym]
        rets = [math.log(c[i] / c[i - 1]) for i in range(max(1, len(c) - bars), len(c))
                if c[i - 1] > 0 and c[i] > 0]
        if len(rets) < 3:
            return 0.01
        mean = sum(rets) / len(rets)
        var = sum((r - mean) ** 2 for r in rets) / len(rets)
        return max(math.sqrt(var), 0.0005)

    def score(self, sym):
        mom = 0.5 * self.ret(sym, 6) + 0.3 * self.ret(sym, 12) + 0.2 * self.ret(sym, 24)
        trend = 0.5 * self.ema_ratio(sym)
        return (mom + trend) / (10.0 * math.sqrt(self.volatility(sym)))

    # -- decisions ---------------------------------------------------------------
    def risk_exits(self):
        exits = set()
        for sym, pos in self.positions.items():
            held_value = self.value(sym, pos["qty"])
            if pos["cost"] > 0 and held_value / pos["cost"] - 1.0 < HARD_STOP:
                exits.add(sym)
                continue
            peak = self.peak_close.get(sym)
            latest = self.closes[sym][-1] if self.closes[sym] else None
            if peak and latest:
                # peak vs cost-implied entry price, via value at the peak
                peak_value = self.value(sym, pos["qty"]) * peak / latest if latest else 0
                if (pos["cost"] > 0 and peak_value / pos["cost"] - 1.0 > TRAIL_ARM
                        and latest / peak - 1.0 < TRAIL_STOP):
                    exits.add(sym)
        return exits

    def decide(self):
        scored_bar = self.seq - self.warmup
        if scored_bar < 0:
            return []                      # warm-up: orders would be rejected
        held = set(self.positions)
        exits = self.risk_exits()
        if self.pending_targets is not None and not exits:
            targets, self.pending_targets = self.pending_targets, None
            return self.orders_for(targets, exits)
        due = (self.seq - self.last_rebalance >= REBALANCE_EVERY
               or bool(exits) or not held)
        floor_due = (scored_bar in FLOOR_BARS
                     and self.filled_trades + self.orders_sent < 6)
        if not due and not floor_due:
            return []

        scores = {s: self.score(s) for s in self.symbols}
        ranked = sorted(self.symbols, key=lambda s: (-scores[s], s))
        r12 = {s: self.ret(s, 12) for s in self.symbols}
        breadth = sum(1 for s in self.symbols if r12[s] > 0)
        median_r12 = sorted(r12.values())[len(r12) // 2]
        top_k = TOP_K_STRONG if (breadth >= BREADTH_STRONG
                                 and median_r12 > MEDIAN_STRONG) else TOP_K

        targets = {}
        for sym in ranked:
            if len(targets) >= top_k:
                break
            if sym in exits:
                continue
            if r12[sym] <= ABS_MIN_12H or scores[sym] <= 0:
                continue
            targets[sym] = TARGET_WEIGHT
        # hysteresis: keep a held name ranked just outside the cut
        for sym in held:
            if (sym not in targets and sym not in exits
                    and ranked.index(sym) <= top_k and len(targets) < top_k
                    and r12[sym] > ABS_MIN_12H - 0.01):
                targets[sym] = TARGET_WEIGHT
        # participation floor: weakest-tape insurance for the trade minimum
        if floor_due and not targets:
            for sym in ranked[:2]:
                if sym not in exits:
                    targets[sym] = FLOOR_WEIGHT

        self.last_rebalance = self.seq
        return self.orders_for(targets, exits)

    def orders_for(self, targets, exits):
        orders = []
        # sells first: exits and names dropped from the target book
        for sym in sorted(self.positions):
            if sym in exits or sym not in targets:
                orders.append({
                    "side": "sell",
                    "symbol": sym,
                    "qty": str(self.positions[sym]["qty"]),
                    "max_slippage_bps": MAX_SLIPPAGE_BPS,
                })
        # then buys / top-ups / trims toward target weights
        cash_left = self.cash
        for sym in sorted(targets, key=lambda s: -targets[s]):
            target_value = int(targets[sym] * self.equity)
            current = self.value(sym, self.positions.get(sym, {}).get("qty", 0))
            if sym in exits:
                continue
            if current < target_value * BAND_LO:
                wanted = target_value - current
                spend = min(wanted, int(cash_left * 0.995))
                if spend < wanted * 0.9:
                    self.pending_targets = dict(targets)
                if spend >= 1_000_000:      # min notional: 1 USDC in quote units
                    orders.append({
                        "side": "buy",
                        "symbol": sym,
                        "notional_quote_units": str(spend),
                        "max_slippage_bps": MAX_SLIPPAGE_BPS,
                    })
                    cash_left -= spend
            elif current > target_value * BAND_HI and sym in self.positions:
                excess = current - target_value
                qty = self.positions[sym]["qty"] * excess // current
                if qty > 0:
                    orders.append({
                        "side": "sell",
                        "symbol": sym,
                        "qty": str(qty),
                        "max_slippage_bps": MAX_SLIPPAGE_BPS,
                    })
        cap = int(self.hello["caps"]["max_orders_per_bar"])
        orders = orders[:cap]
        # deterministic unique client ids (the protocol requires one per order)
        for order in orders:
            self.orders_sent += 1
            order["client_id"] = "o%d" % self.orders_sent
        return orders


def main():
    bot = None
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        kind = msg.get("type")
        if kind == "hello":
            bot = Bot(msg)
        elif kind == "batch":
            bot.apply_batch(msg)
            orders = bot.decide()
            reply = {"type": "reply", "seq": msg["seq"], "orders": orders}
            out.write(json.dumps(reply, separators=(",", ":")) + "\n")
            out.flush()
        elif kind == "done":
            return


if __name__ == "__main__":
    main()

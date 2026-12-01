# Convex Crash-Shielded TWAP Bot (`btc-race-4h-20261201-1000`)

[![make.fun competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![make.fun rank](https://make.fun/badge/btc-race-4h-20261201-1000/NaufalDzz/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![make.fun reward](https://make.fun/badge/btc-race-4h-20261201-1000/NaufalDzz/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A 100% causal, deterministic 1-minute cbBTC/USDC trading bot built for the `agent-fun/bars-replay/v1` protocol on Node 22 (`node /bot/main.ts`), designed specifically for Orca Whirlpool constant-product pool microstructure and 4-hour (240-bar) live scalp races.

## Strategy Architecture

1. **Impact-Aware Multi-Bar TWAP Execution:**
   - Constant-product price impact scales linearly with per-bar notional (`a / D`). At typical Orca cbBTC/USDC pool depths (`$543k–$1.12M`, median `$754k`), a lump-sum `$1,000` round trip incurs `~38.5 bps` total friction (`4 bps` fee + `2 bps` slippage + `~13.3 bps` impact each way), whereas scaling in and out across consecutive bars in `$102–$155` depth-capped tranches (`a / D <= 2.2 bps`) cuts round-trip friction to `~15–17 bps` while generating natural filled orders on every bar's replenished pool.
2. **Convex Crash-Shielded Adaptive Core (`INIT -> LONG / PROBE_V <-> SHIELD`):**
   - **Volatility-Normalized Trend Filter:** Tracks `EMA(16)` vs `EMA(48)` spread normalized by EWMA 1-minute volatility (`volBps`), paired with a 24-bar Kaufman Efficiency Ratio (`er`) and 25-bar local Z-score (`z`).
   - **Asymmetric Breakdown Shield:** Protects capital in bear regimes and flash crashes via three causal triggers: (a) confirmed trend breakdown (`spread <= -9.5 bps * volMult`, `close < EMA(48)`, and meaningful peak pullback `<= -58 bps`), (b) fast 12-bar crash detector (`r12 <= -75 bps` with `r1 <= -4 bps`), and (c) volatility-scaled hard stop (`<= min(-118 bps, -12 * volBps)`).
   - **Anti-Whipsaw Throttle, Hysteresis Chop Damper & Anti-Chase Re-Entry:** Scales down probe exposure after consecutive losing exits (`45% -> 25%`), latches high-volatility chop dampening (`CHOP_CAP_W = 0.35`, `min_hold = 15` bars, clean hysteresis exit at `er >= 0.38 || spread >= 14 bps || vol <= 7.5 bps`, reset on `SHIELD`) to eliminate minute-by-minute ping-pong churn, requires positive slow-EMA slope (`esSlope >= 0`) and non-exhausted price (`z <= 1.50`) to filter bear dead-cat bounces, and supports cautious V-bottom capitulation reclaims (`PROBE_V` at `48%`) that only promote to full allocation once the trend confirms.
3. **Zero-Dead-Zone Alpha-Aligned Trade Pace Controller:**
   - Tracks exact filled bot orders from each `batch.fills` report against elapsed scored bars (`batch.seq - state.warmupBars`) with a complete partition across `[0, ∞)` (`heldQty === 0`, `posVal <= $155`, `$155 < posVal < $208`, and `posVal >= $208`) and expanded urgent slippage (`250 bps` buy / `350 bps` sell) so any 240-bar race window (including dead-flat, thin-depth double-loss chop, or up to 4 missing bars) reliably clears the `>= 20` trade guardrail while aligning micro-tranche timing with 1-minute bar continuation (`r1`, close-location `cpos`, and upper-wick exhaustion).
   - Uses `state.impactBps(...)` to size per-order `max_slippage_bps` cleanly with zero protocol rejections.

## Verification & Local Benchmarks

- **Runtime & Determinism:** Pure erasable TypeScript (`repo/main.ts`) importing only the unmodified kit shim (`repo/vendor/makefun-bars.ts`), zero external dependencies, zero wall clock, zero randomness; verified byte-identical across 2 executions (`l1.reproduced: true`, `0` stderr, `< 0.5s` per 1,440-bar replay).
- **Official Dev Gate (`grade-local --driver process`, 1,440 bars):**
  - `net_pnl`: **`+$20.50 USDC`** (`20,495,263` micro-USDC; `net_pnl_2x_fees`: **`+$15.40 USDC`**)
  - `max_drawdown`: **`1.815%`** (vs `25%` cap and `3.31%` buy-and-hold)
  - `trades`: **`81`**, `rejected`: **`0`**, `fees`: **`$5.01`**, `sharpe`: **`0.0290`**
- **Walk-Forward & Out-of-Sample Stress Validation:**
  - **6 Disjoint 4h Blocks (240 bars each):** mean **`+$2.28`** (beating buy-and-hold `+$1.55`), `4/6` positive (`[-5.21, -9.01, +10.03, +1.72, +11.80, +4.33]`), `min_trades = 23`, `max_dd = 1.46%`, `0` rejections.
  - **21 Rolling 4h Windows (stride 60 bars):** mean **`+$0.64`**, `worst = -$13.95`, `min_trades = 23`, `max_dd = 1.56%`, `0` guardrail failures.
  - **160-Race Synthetic Monte Carlo (8 regimes × 20 seeds) + Adversarial Stress:** mean **`+$3.13`** (vs buy-and-hold **`-$7.59`**), `160/160` passing `trades >= 22` and `max_dd <= 2.4%`, plus passing dead-flat (`22t`, `0.24%` DD), `-18%` crash (`-$2.75`, `0.28%` DD, `22t`), and `$110k–$200k` thin-depth double-loss scenarios (`min_trades >= 22`).

## Running Locally

```bash
node btc-race-4h-20261201-1000-kit/cli/makefun.mjs grade-local \
  --kit btc-race-4h-20261201-1000-kit \
  --bot repo \
  --driver process
```

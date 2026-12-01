// Convex Crash-Shielded Adaptive Core + Depth-Aware TWAP Bot for agent-fun/bars-replay/v1.
// Runs on Node 22 via `node /bot/main.ts` using erasable TypeScript and the vendored SDK shim.
// 100% causal, deterministic (no wall clock, no randomness, no external I/O).

import {
  runBars,
  type Bar,
  type BarsState,
  type OrderInput,
} from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------------
// Strategy parameters (dimensionless / volatility-normalized, zero dev tuning)
// ---------------------------------------------------------------------------
const FAST_EMA_SPAN = 16;
const SLOW_EMA_SPAN = 48;
const ALPHA_FAST = 2 / (FAST_EMA_SPAN + 1);
const ALPHA_SLOW = 2 / (SLOW_EMA_SPAN + 1);

const SHIELD_SPREAD_BPS = -9.5;
const SHIELD_DD_BPS = -58.0;
const CRASH_R12_BPS = -75.0;
const HARD_STOP_BPS = -118.0;
const START_FLOOR_BPS = -14.0;
const REENTER_SPREAD_BPS = 3.0;
const SLOW_SLOPE_MIN_BPS = 0.0;
const MAX_REENTER_Z = 1.50;
const CONFIRM_UP_BPS = 10.0;
const MIN_HOLD_BARS = 14;
const COOL_BASE_BARS = 10;

const INIT_STRONG_W = 0.80;
const INIT_FLAT_W = 0.45;
const REENTER_PROBE_W = 0.55;
const VREC_PROBE_W = 0.48;
const AFTER_1LOSS_W = 0.45;
const AFTER_1LOSS_CONF_W = 0.78;
const AFTER_2LOSS_W = 0.25;
const AFTER_2LOSS_CONF_W = 0.55;
const HIGH_VOL_BPS = 9.5;
const CHOP_CAP_W = 0.35;
const CHOP_ER_ENTER = 0.25;
const CHOP_SP_ENTER_BPS = 10.0;
const CHOP_ER_EXIT = 0.38;
const CHOP_SP_EXIT_BPS = 14.0;
const CHOP_VOL_EXIT_BPS = 7.5;
const CHOP_MIN_HOLD_BARS = 15;

const VREC_R5_BPS = 22.0;
const VREC_MIN_SHIELD_BARS = 12;

// Constant-product AMM impact-aware TWAP tranche caps (in quote units, 1e6 = 1 USDC)
const TRANCHE_BUY_USDC = 125;
const TRANCHE_SELL_USDC = 155;
const CRASH_SELL_MIN_USDC = 280;
const CRASH_SELL_MAX_USDC = 380;
const DEPTH_IMPACT_FRAC = 0.00022; // ~2.2 bps max impact per bar tranche
const DEADBAND_USDC = 104;

// Guardrail pace target for any 240-bar (4h) race window
const TARGET_RACE_TRADES = 23;
const PACE_R1_TRIGGER_BPS = 2.0;
const MAX_SLIPPAGE_BUY_BPS = 65;
const MAX_SLIPPAGE_URGENT_BUY_BPS = 250;
const MAX_SLIPPAGE_SELL_BPS = 180;
const MAX_SLIPPAGE_CRASH_SELL_BPS = 350;

type RegimeMode = 'INIT' | 'LONG' | 'PROBE_V' | 'SHIELD';

interface StrategyState {
  symbol: string;
  priceScalePow: number;
  quoteScalePow: number;
  minNotional: bigint;
  ef: number | null;
  es: number | null;
  prevClose: number | null;
  firstClose: number | null;
  closes: number[];
  esHist: number[];
  volBps: number;
  mode: RegimeMode;
  chopActive: boolean;
  chopSeq: number;
  peakClose: number;
  entryClose: number;
  modeSeq: number;
  consecLosses: number;
  confirmed: boolean;
  startStrong: boolean;
  filledTrades: number;
  paceOpenSeq: number;
  paceEntryClose: number;
  paceTrimUntil: number;
}

let st: StrategyState | null = null;

function initStrategy(state: BarsState): StrategyState {
  const sym = state.hello.symbols[0];
  if (sym === undefined) {
    throw new Error('hello contains no symbols');
  }
  return {
    symbol: sym.symbol,
    priceScalePow: 10 ** sym.price_scale,
    quoteScalePow: 10 ** state.hello.capital.quote_scale,
    minNotional: BigInt(state.hello.fees.min_notional_quote_units),
    ef: null,
    es: null,
    prevClose: null,
    firstClose: null,
    closes: [],
    esHist: [],
    volBps: 6.5,
    mode: 'INIT',
    chopActive: false,
    chopSeq: -999,
    peakClose: 0,
    entryClose: 0,
    modeSeq: 0,
    consecLosses: 0,
    confirmed: false,
    startStrong: false,
    filledTrades: 0,
    paceOpenSeq: -1,
    paceEntryClose: 0,
    paceTrimUntil: -1,
  };
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function toQuoteUnits(usdc: number, quoteScalePow: number): bigint {
  return BigInt(Math.floor(usdc * quoteScalePow));
}

function computeDepthUsdc(bar: Bar): number {
  // Single-hop or multi-hop effective constant-product depth in USDC: 1 / sum(1 / Di)
  let invSum = 0;
  for (const dStr of bar.c_depth) {
    const d = Number(dStr) / 1e6;
    if (d > 0) invSum += 1 / d;
  }
  return invSum > 0 ? 1 / invSum : 500_000;
}

function pushBar(s: StrategyState, bar: Bar): {
  c: number;
  r1: number;
  cpos: number;
  uwick: number;
  cdUsdc: number;
} {
  const o = Number(bar.o) / s.priceScalePow;
  const h = Number(bar.h) / s.priceScalePow;
  const l = Number(bar.l) / s.priceScalePow;
  const c = Number(bar.c) / s.priceScalePow;
  const cdUsdc = computeDepthUsdc(bar);

  if (s.firstClose === null) s.firstClose = c;
  if (s.ef === null || s.es === null) {
    s.ef = c;
    s.es = c;
  } else {
    s.ef = ALPHA_FAST * c + (1 - ALPHA_FAST) * s.ef;
    s.es = ALPHA_SLOW * c + (1 - ALPHA_SLOW) * s.es;
  }

  const r1 = s.prevClose !== null && s.prevClose > 0 ? (c / s.prevClose - 1) * 10_000 : 0;
  if (s.prevClose !== null) {
    s.volBps = Math.sqrt(0.06 * r1 * r1 + 0.94 * s.volBps * s.volBps);
  }
  s.prevClose = c;

  s.closes.push(c);
  if (s.closes.length > 70) s.closes.shift();
  s.esHist.push(s.es);
  if (s.esHist.length > 16) s.esHist.shift();

  const cpos = h > l ? (c - l) / (h - l) - 0.5 : 0;
  const topBody = o > c ? o : c;
  const uwick = c > 0 ? ((h - topBody) / c) * 10_000 : 0;

  return { c, r1, cpos, uwick, cdUsdc };
}

function slipWithImpact(state: BarsState, symbol: string, amountUnits: bigint, baseBps: number): number {
  const imp = state.impactBps(symbol, amountUnits);
  const extra = imp !== null ? Number(imp) + 2 : 0;
  const total = baseBps + extra;
  return total > 10_000 ? 10_000 : total;
}

function buildSafeBuy(
  state: BarsState,
  s: StrategyState,
  desiredUnits: bigint,
  baseSlipBps = MAX_SLIPPAGE_BUY_BPS,
): OrderInput[] {
  const room = state.weightRoom(s.symbol);
  let amt = desiredUnits;
  if (amt > state.cash) amt = state.cash;
  if (amt > room) amt = room;
  if (amt < s.minNotional) return [];
  return [
    {
      side: 'buy',
      symbol: s.symbol,
      notional_quote_units: amt,
      max_slippage_bps: slipWithImpact(state, s.symbol, amt, baseSlipBps),
    },
  ];
}

function buildSafeSell(
  state: BarsState,
  s: StrategyState,
  heldQty: bigint,
  posVal: bigint,
  desiredSellVal: bigint,
  baseSlipBps = MAX_SLIPPAGE_SELL_BPS,
): OrderInput[] {
  if (heldQty <= 0n || posVal <= 0n) return [];
  const minRemain = s.minNotional + 5_000_000n;
  if (desiredSellVal >= posVal || posVal - desiredSellVal < minRemain) {
    return [
      {
        side: 'sell',
        symbol: s.symbol,
        qty: heldQty,
        max_slippage_bps: slipWithImpact(state, s.symbol, posVal, baseSlipBps),
      },
    ];
  }
  const sellQty = (heldQty * desiredSellVal) / posVal;
  if (sellQty <= 0n) return [];
  if (sellQty >= heldQty) {
    return [
      {
        side: 'sell',
        symbol: s.symbol,
        qty: heldQty,
        max_slippage_bps: slipWithImpact(state, s.symbol, posVal, baseSlipBps),
      },
    ];
  }
  // Ensure partial sell meets min_notional at latest close
  const estVal = state.value(s.symbol, sellQty);
  if (estVal < s.minNotional) {
    const bumpedQty = (heldQty * (s.minNotional + 2_000_000n)) / posVal;
    if (bumpedQty > 0n && bumpedQty < heldQty && state.value(s.symbol, bumpedQty) >= s.minNotional) {
      const bumpedVal = state.value(s.symbol, bumpedQty);
      return [
        {
          side: 'sell',
          symbol: s.symbol,
          qty: bumpedQty,
          max_slippage_bps: slipWithImpact(state, s.symbol, bumpedVal, baseSlipBps),
        },
      ];
    }
    return [];
  }
  return [
    {
      side: 'sell',
      symbol: s.symbol,
      qty: sellQty,
      max_slippage_bps: slipWithImpact(state, s.symbol, estVal, baseSlipBps),
    },
  ];
}

await runBars({
  onHello(state) {
    st = initStrategy(state);
  },

  onBatch(state, batch) {
    if (st === null) st = initStrategy(state);
    const s = st;

    // Track exact filled bot trades from the harness's fills report
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        s.filledTrades++;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === s.symbol);
    if (bar === undefined) {
      return [];
    }

    const { c, r1, cpos, uwick, cdUsdc } = pushBar(s, bar);

    if (state.warmingUp) {
      return [];
    }
    // Use true elapsed scored batch index so missing bars (gaps) never delay the pace clock
    const seq = batch.seq - state.warmupBars;

    const held = state.positions.get(s.symbol);
    const heldQty = held?.qty ?? 0n;
    const posVal = heldQty > 0n ? state.value(s.symbol, heldQty) : 0n;
    const equity = state.equity;
    const cash = state.cash;

    const effVol = s.volBps > 4.0 ? s.volBps : 4.0;
    const m = s.closes.length;
    const ef = s.ef!;
    const es = s.es!;
    const sp = ((ef - es) / c) * 10_000;
    const rStart = s.firstClose !== null && s.firstClose > 0 ? (c / s.firstClose - 1) * 10_000 : 0;
    const r12 = m >= 13 ? (c / s.closes[m - 13]! - 1) * 10_000 : rStart;
    const r5 = m >= 6 ? (c / s.closes[m - 6]! - 1) * 10_000 : rStart;
    const esSlope =
      s.esHist.length >= 9
        ? (s.esHist[s.esHist.length - 1]! / s.esHist[s.esHist.length - 9]! - 1) * 10_000
        : 0;

    // Efficiency ratio over up to 24 bars
    let er = 0.35;
    if (m >= 16) {
      const len = m < 24 ? m : 24;
      const startIdx = m - len;
      let path = 0;
      for (let i = startIdx + 1; i < m; i++) {
        const diff = s.closes[i]! - s.closes[i - 1]!;
        path += diff < 0 ? -diff : diff;
      }
      const net = s.closes[m - 1]! - s.closes[startIdx]!;
      const absNet = net < 0 ? -net : net;
      er = path > 0 ? absNet / path : 0;
    }

    // Local Z-score over up to 25 bars (for anti-chase re-entry guard)
    let z = 0;
    if (m >= 16) {
      const len = m < 25 ? m : 25;
      const startIdx = m - len;
      let sum = 0;
      for (let i = startIdx; i < m; i++) sum += s.closes[i]!;
      const mu = sum / len;
      let varSum = 0;
      for (let i = startIdx; i < m; i++) {
        const d = s.closes[i]! - mu;
        varSum += d * d;
      }
      const sdRaw = Math.sqrt(varSum / len);
      const sdFloor = c * 0.0012;
      const sd = sdRaw > sdFloor ? sdRaw : sdFloor;
      z = (c - mu) / sd;
    }

    const volMult = clamp(effVol / 6.5, 0.85, 1.85);
    const effShieldSp = SHIELD_SPREAD_BPS * volMult;
    const lossStep = s.consecLosses > 2 ? 2 : s.consecLosses;
    const lossBoost = 1 + 0.30 * lossStep;
    const effReenterSp = REENTER_SPREAD_BPS * volMult * lossBoost;
    const effCool = COOL_BASE_BARS + 7 * lossStep;

    const isCrash = r12 <= CRASH_R12_BPS && r1 <= -4.0 && sp < 0;

    // --- Convex Crash-Shielded Regime State Machine ---
    if (s.mode === 'INIT') {
      if (seq >= 1) {
        if (rStart <= START_FLOOR_BPS || isCrash) {
          s.mode = 'SHIELD';
          s.modeSeq = seq;
        } else if (seq >= 2 && (r1 >= 0 || rStart >= -3.0)) {
          s.mode = 'LONG';
          s.modeSeq = seq;
          s.entryClose = c;
          s.peakClose = c;
          s.startStrong = rStart >= 2.0 || r1 >= 2.0;
          s.confirmed = false;
        }
      }
    } else if (s.mode === 'LONG' || s.mode === 'PROBE_V') {
      if (c > s.peakClose) s.peakClose = c;
      const ddPeak = (c / s.peakClose - 1) * 10_000;
      const curGain = (c / s.entryClose - 1) * 10_000;
      const heldBars = seq - s.modeSeq;

      if (!s.confirmed && (curGain >= CONFIRM_UP_BPS || (sp >= 3.5 && curGain >= 3.0))) {
        s.confirmed = true;
      }
      if (curGain >= 45.0) {
        s.consecLosses = 0;
      }

      const hardFloor = HARD_STOP_BPS < -12.0 * effVol ? HARD_STOP_BPS : -12.0 * effVol;
      const hardBreak = ddPeak <= hardFloor;
      const trendBreak =
        heldBars >= MIN_HOLD_BARS && sp <= effShieldSp && c < es && ddPeak <= SHIELD_DD_BPS;

      if (hardBreak || trendBreak || isCrash) {
        s.mode = 'SHIELD';
        s.modeSeq = seq;
        s.chopActive = false;
        if (curGain < 5.0) s.consecLosses++;
        else s.consecLosses = 0;
      } else if (s.mode === 'PROBE_V') {
        if (sp >= 1.5 && c > ef && r1 >= 0) {
          s.mode = 'LONG';
        }
      }
    } else {
      // SHIELD
      const inShield = seq - s.modeSeq;
      if (inShield >= effCool) {
        const notChasing = z <= MAX_REENTER_Z;
        const slopeOk = esSlope >= SLOW_SLOPE_MIN_BPS;
        if (
          sp >= effReenterSp &&
          c > es &&
          c > ef &&
          r1 >= 0 &&
          cpos >= -0.05 &&
          notChasing &&
          slopeOk
        ) {
          s.mode = 'LONG';
          s.modeSeq = seq;
          s.entryClose = c;
          s.peakClose = c;
          s.confirmed = false;
          s.startStrong = false;
        } else if (
          inShield >= VREC_MIN_SHIELD_BARS &&
          r5 >= VREC_R5_BPS &&
          c > ef &&
          r1 >= 2.0 &&
          cpos > 0.15 &&
          notChasing &&
          esSlope >= -6.0
        ) {
          s.mode = 'PROBE_V';
          s.modeSeq = seq;
          s.entryClose = c;
          s.peakClose = c;
          s.confirmed = false;
          s.startStrong = false;
        }
      }
    }

    // Hysteresis high-volatility chop damper (prevents minute-by-minute ping-pong churn)
    if (s.mode === 'LONG') {
      if (!s.chopActive) {
        if (effVol > HIGH_VOL_BPS && er < CHOP_ER_ENTER && sp < CHOP_SP_ENTER_BPS) {
          s.chopActive = true;
          s.chopSeq = seq;
        }
      } else if (
        seq - s.chopSeq >= CHOP_MIN_HOLD_BARS &&
        (er >= CHOP_ER_EXIT || sp >= CHOP_SP_EXIT_BPS || effVol <= CHOP_VOL_EXIT_BPS)
      ) {
        s.chopActive = false;
      }
    }

    // --- Target Equity Weight ---
    let targetW = 0;
    if (s.mode === 'LONG') {
      if (s.confirmed) {
        targetW = 1.0;
      } else if (s.modeSeq <= 10) {
        targetW = s.startStrong ? INIT_STRONG_W : INIT_FLAT_W;
      } else {
        targetW = REENTER_PROBE_W;
      }
      if (s.consecLosses === 1) {
        const cap1 = s.confirmed ? AFTER_1LOSS_CONF_W : AFTER_1LOSS_W;
        if (targetW > cap1) targetW = cap1;
      } else if (s.consecLosses >= 2) {
        const cap2 = s.confirmed ? AFTER_2LOSS_CONF_W : AFTER_2LOSS_W;
        if (targetW > cap2) targetW = cap2;
      }
      if (s.chopActive && targetW > CHOP_CAP_W) {
        targetW = CHOP_CAP_W;
      }
    } else if (s.mode === 'PROBE_V') {
      targetW = VREC_PROBE_W;
      if (s.consecLosses >= 2 && targetW > AFTER_2LOSS_W) {
        targetW = AFTER_2LOSS_W;
      }
    }

    if ((s.mode === 'LONG' || s.mode === 'PROBE_V') && seq <= s.paceTrimUntil) {
      const curW = equity > 0n ? Number(posVal) / Number(equity) : 0;
      if (targetW > curW) targetW = curW;
    }

    // --- Depth-Aware Low-Impact TWAP Execution ---
    const depthCapUsdc = Math.max(102, cdUsdc * DEPTH_IMPACT_FRAC);
    const stepBuyUnits = toQuoteUnits(Math.min(TRANCHE_BUY_USDC, depthCapUsdc), s.quoteScalePow);
    let stepSellUsdc = Math.min(TRANCHE_SELL_USDC, depthCapUsdc);
    let sellSlipBps = MAX_SLIPPAGE_SELL_BPS;
    if (s.mode === 'SHIELD' && (r1 < -5.0 || isCrash)) {
      stepSellUsdc = Math.min(CRASH_SELL_MAX_USDC, Math.max(stepSellUsdc, CRASH_SELL_MIN_USDC));
      sellSlipBps = MAX_SLIPPAGE_CRASH_SELL_BPS;
    }
    const stepSellUnits = toQuoteUnits(stepSellUsdc, s.quoteScalePow);
    const deadbandUnits = toQuoteUnits(DEADBAND_USDC, s.quoteScalePow);
    const minBuySafe = s.minNotional + 1_000_000n;

    const targetVal = BigInt(Math.floor(targetW * Number(equity)));
    const diff = targetVal - posVal;

    let orders: OrderInput[] = [];
    if (diff >= deadbandUnits && cash >= s.minNotional) {
      // Avoid buying directly into a sharp downward minute bar
      if (r1 >= -3.5 || cpos > 0.05) {
        let amt = diff < stepBuyUnits ? diff : stepBuyUnits;
        if (amt > cash) amt = cash;
        if (amt < s.minNotional) amt = cash < minBuySafe ? cash : minBuySafe;
        // Absorb tiny leftover cash dust if targeting full allocation
        if (
          cash > amt &&
          cash - amt < s.minNotional + 2_000_000n &&
          targetW >= 0.92 &&
          cash <= (stepBuyUnits * 19n) / 10n
        ) {
          amt = cash;
        }
        orders = buildSafeBuy(state, s, amt);
      }
    } else if (diff <= -deadbandUnits && heldQty > 0n) {
      const sellVal = -diff < stepSellUnits ? -diff : stepSellUnits;
      orders = buildSafeSell(state, s, heldQty, posVal, sellVal, sellSlipBps);
    }

    // --- Alpha-Aligned Trade Pace Controller (zero dead-zone partition across [0, inf)) ---
    if (orders.length === 0 && s.filledTrades < TARGET_RACE_TRADES && seq >= 12) {
      const expected = ((seq - 8) * TARGET_RACE_TRADES) / 216;
      const behind = expected - s.filledTrades;
      const urgent =
        seq >= 192 && s.filledTrades < 22 && 237 - seq <= (23 - s.filledTrades) * 2;
      const paceBuySlip = urgent ? MAX_SLIPPAGE_URGENT_BUY_BPS : MAX_SLIPPAGE_BUY_BPS;
      const paceSellSlip = urgent ? MAX_SLIPPAGE_CRASH_SELL_BPS : MAX_SLIPPAGE_SELL_BPS;

      if (behind >= 1.2 || urgent) {
        if (heldQty === 0n && cash >= minBuySafe) {
          if (
            urgent ||
            (r1 >= PACE_R1_TRIGGER_BPS && cpos >= 0) ||
            (behind >= 2.2 && r1 >= 0.2) ||
            behind >= 3.5
          ) {
            orders = buildSafeBuy(state, s, minBuySafe, paceBuySlip);
            if (orders.length > 0) {
              s.paceOpenSeq = seq;
              s.paceEntryClose = c;
            }
          }
        } else if (heldQty > 0n) {
          const microCeiling = toQuoteUnits(155, s.quoteScalePow);
          // Minimum posVal that can cleanly trim $102 while leaving > minNotional + buffer
          const trimFloor = s.minNotional * 2n + toQuoteUnits(8, s.quoteScalePow);
          if (posVal <= microCeiling) {
            const heldP = s.paceOpenSeq >= 0 ? seq - s.paceOpenSeq : 2;
            const pRet = s.paceEntryClose > 0 ? (c / s.paceEntryClose - 1) * 10_000 : 0;
            if (
              urgent ||
              pRet >= 11.0 ||
              pRet <= -16.0 ||
              (heldP >= 1 && r1 < -1.0) ||
              heldP >= 5 ||
              behind >= 2.2
            ) {
              orders = buildSafeSell(state, s, heldQty, posVal, posVal, paceSellSlip);
              if (orders.length > 0) s.paceOpenSeq = -1;
            }
          } else if (posVal >= trimFloor) {
            if (
              urgent ||
              (r1 <= -PACE_R1_TRIGGER_BPS && cpos <= 0) ||
              uwick > 4.0 ||
              (behind >= 2.5 && r1 <= 0) ||
              behind >= 3.8
            ) {
              const trimVal = toQuoteUnits(102, s.quoteScalePow);
              orders = buildSafeSell(state, s, heldQty, posVal, trimVal, paceSellSlip);
              if (orders.length > 0) s.paceTrimUntil = seq + 1;
            }
          } else {
            // Middle band (microCeiling < posVal < trimFloor): zero dead zone!
            // Close cleanly when urgent/shield/weak/behind, or add a micro-tranche on strength to restore trim headroom.
            if (urgent || s.mode === 'SHIELD' || r1 < -1.0 || behind >= 2.4) {
              orders = buildSafeSell(state, s, heldQty, posVal, posVal, paceSellSlip);
              if (orders.length > 0) s.paceOpenSeq = -1;
            } else if (cash >= minBuySafe && r1 >= PACE_R1_TRIGGER_BPS && cpos >= 0) {
              orders = buildSafeBuy(state, s, minBuySafe, paceBuySlip);
            }
          }
        }
      }
    }

    return orders;
  },
});

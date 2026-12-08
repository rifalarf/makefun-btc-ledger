import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const START_PBTC = 1_000_000_000_000n;
export const QTY_PER_UNIT = 1_000_000_000_000n;
export const BPS = 10_000n;
export const FEE_KEEP = 9_970n;
export const STEP_MS = 15 * 60_000;
export const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;

const HOLD_JSON = '{"action":"hold"}\n';
const ASSET_RE = /^(?!BTC$)[A-Z0-9]{1,20}$/;
const POS_PRICE_RE = /^[1-9][0-9]{0,19}$/;
const NON_NEG_PRICE_RE = /^(0|[1-9][0-9]{0,19})$/;

export interface ParsedCandle {
  asset: string;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

export type Decision =
  | { action: 'hold' }
  | { action: 'buy' | 'sell'; pct: number };

export interface StrategyConfig {
  L1: number;
  L2: number;
  L3: number;
  volFloorPpm: bigint;
  momZ: bigint;
  momExitZ: bigint;
  blowoffZ: bigint;
  dipLookback: number;
  dipPpm: bigint;
  dipTpPpm: bigint;
  dipMaxHold: number;
  shockFloorPpm: bigint;
  shockMultTenths: bigint;
  trailFloorPpm: bigint;
  trailMultTenths: bigint;
  ddHardPpm: bigint;
  cooldown: number;
  minHold: number;
  buyPct: number;
  riskBudgetPpm: bigint;
  maxAssetCap: number;
  maxTotalCap: number;
  enableMom: boolean;
  enableDip: boolean;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  L1: 6,
  L2: 12,
  L3: 24,
  volFloorPpm: 1_500n,
  momZ: 1_100n,
  momExitZ: -350n,
  blowoffZ: 2_000n,
  dipLookback: 18,
  dipPpm: 16_000n,
  dipTpPpm: 18_000n,
  dipMaxHold: 32,
  shockFloorPpm: 15_000n,
  shockMultTenths: 40n,
  trailFloorPpm: 22_000n,
  trailMultTenths: 65n,
  ddHardPpm: 24_000n,
  cooldown: 8,
  minHold: 8,
  buyPct: 50,
  riskBudgetPpm: 2_200n,
  maxAssetCap: 55,
  maxTotalCap: 95,
  enableMom: true,
  enableDip: true,
};

/** Exact floored integer square root via Newton-Raphson for n >= 0n. */
export function isqrt(n: bigint): bigint {
  if (n <= 0n) return 0n;
  if (n < 4n) return 1n;
  let x = n;
  let y = (x + 1n) >> 1n;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1n;
  }
  return x;
}

/** Exact integer value(qty, price) = floor(qty * price / 10^12). */
export function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

/** Exact integer proceeds/spend after 0.3% fee = floor(x * 9970 / 10000). */
export function afterFee(x: bigint): bigint {
  return (x * FEE_KEEP) / BPS;
}

function minBigInt(...xs: bigint[]): bigint {
  return xs.reduce((a, b) => (b < a ? b : a));
}

/** Parses one protocol candle line into exact BigInt fields; returns null on malformed input. */
export function parseCandleLine(line: string): ParsedCandle | null {
  if (line.length === 0) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).length !== 7) return null;
  const { asset, t, open, high, low, close, volume } = obj;
  if (
    typeof asset !== 'string' ||
    !ASSET_RE.test(asset) ||
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    t < 0 ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    volume !== '0' ||
    !POS_PRICE_RE.test(open) ||
    !NON_NEG_PRICE_RE.test(high) ||
    !NON_NEG_PRICE_RE.test(low) ||
    !POS_PRICE_RE.test(close)
  ) {
    return null;
  }
  return {
    asset,
    t,
    open: BigInt(open),
    high: BigInt(high),
    low: BigInt(low),
    close: BigInt(close),
  };
}

interface PendingCurr {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  pct: bigint;
  closeAtDecide: bigint;
  snapshotLatest: Map<string, bigint>;
}

interface PendingPrev {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  expT: number;
}

export interface EffectiveState {
  effBtc: bigint;
  effQty: Map<string, bigint>;
  equity: bigint;
  availBtc: bigint;
  hasUnseenBuy: boolean;
}

/**
 * Exact BigInt replica of the btc-ledger/v1 market ledger: tracks settled BTC, per-asset
 * quantities, pending fills across step boundaries, missing-candle expirations, and fill prices.
 */
export class LedgerMirror {
  btc = START_PBTC;
  readonly qty = new Map<string, bigint>();
  readonly latestClose = new Map<string, bigint>();
  readonly posHigh = new Map<string, bigint>();
  readonly entryStep = new Map<string, number>();
  readonly fillPrice = new Map<string, bigint>();
  pendingPrev = new Map<string, PendingPrev>();
  pendingCurr: PendingCurr[] = [];
  currT: number | null = null;
  stepIdx = -1;
  eqPeak = START_PBTC;
  totalTrades = 0;
  private readonly seenInStep = new Set<string>();

  /** Processes an incoming candle; returns false on out-of-order or duplicate same-step lines. */
  onCandle(c: ParsedCandle): boolean {
    const a = c.asset;
    if (this.currT !== null && (c.t < this.currT || (c.t === this.currT && this.seenInStep.has(a)))) {
      return false;
    }
    if (!this.qty.has(a)) this.qty.set(a, 0n);

    if (this.currT === null || c.t > this.currT) {
      if (this.currT !== null) {
        this.pendingPrev.clear();
        this.reconcilePendingCurr();
        const prevE = this.settledEquity();
        if (prevE > this.eqPeak) this.eqPeak = prevE;
        const expT = this.currT + STEP_MS;
        for (const p of this.pendingCurr) {
          if (p.amount > 0n) {
            this.pendingPrev.set(p.asset, {
              asset: p.asset,
              side: p.side,
              amount: p.amount,
              expT,
            });
          }
        }
        this.pendingCurr = [];
        this.stepIdx += Math.max(1, Math.trunc((c.t - this.currT) / STEP_MS));
      } else {
        this.stepIdx = 0;
      }
      this.seenInStep.clear();
      this.currT = c.t;
      for (const [k, p] of this.pendingPrev) {
        if (p.expT !== this.currT) this.pendingPrev.delete(k);
      }
    }

    this.seenInStep.add(a);

    // Expire any earlier-universe pending orders that had no candle at this step
    const curUIdx = UNIVERSE.indexOf(a as (typeof UNIVERSE)[number]);
    if (curUIdx >= 0) {
      for (const [k] of this.pendingPrev) {
        const ki = UNIVERSE.indexOf(k as (typeof UNIVERSE)[number]);
        if (ki >= 0 && ki < curUIdx) this.pendingPrev.delete(k);
      }
    }

    const pf = this.pendingPrev.get(a);
    if (pf !== undefined && pf.expT === this.currT) {
      if (pf.side === 'buy') {
        const q = (afterFee(pf.amount) * QTY_PER_UNIT) / c.open;
        if (q > 0n) {
          this.btc -= pf.amount;
          this.qty.set(a, (this.qty.get(a) ?? 0n) + q);
          this.posHigh.set(a, c.open > c.close ? c.open : c.close);
          this.entryStep.set(a, this.stepIdx);
          this.fillPrice.set(a, c.open);
          this.totalTrades += 1;
        }
      } else {
        const gross = value(pf.amount, c.open);
        this.btc += afterFee(gross);
        const rem = (this.qty.get(a) ?? 0n) - pf.amount;
        this.qty.set(a, rem);
        if (rem <= 0n) {
          this.posHigh.set(a, 0n);
          this.fillPrice.delete(a);
        }
        this.totalTrades += 1;
      }
      this.pendingPrev.delete(a);
    }

    this.latestClose.set(a, c.close);
    const held = this.qty.get(a) ?? 0n;
    if (held > 0n && c.close > (this.posHigh.get(a) ?? 0n)) {
      this.posHigh.set(a, c.close);
    }
    return true;
  }

  private reconcilePendingCurr(): void {
    let waitingBuys = 0n;
    const waitingSells = new Map<string, bigint>();
    for (const p of this.pendingCurr) {
      let eq = this.btc;
      for (const [a, q] of this.qty) {
        if (q > 0n) {
          const price = p.snapshotLatest.get(a);
          if (price !== undefined) eq += value(q, price);
        }
      }
      const want = (eq * p.pct) / 100n;
      if (p.side === 'buy') {
        if (want > this.btc - waitingBuys) {
          p.amount = 0n;
        } else {
          p.amount = want;
          waitingBuys += want;
        }
      } else {
        const already = waitingSells.get(p.asset) ?? 0n;
        const left = (this.qty.get(p.asset) ?? 0n) - already;
        const q = (want * QTY_PER_UNIT) / p.closeAtDecide;
        if (left <= 0n || q === 0n) {
          p.amount = 0n;
        } else {
          const amt = q >= left ? left : q;
          p.amount = amt;
          waitingSells.set(p.asset, already + amt);
        }
      }
    }
  }

  settledEquity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) {
      if (q > 0n) {
        const p = this.latestClose.get(a);
        if (p !== undefined) e += value(q, p);
      }
    }
    return e;
  }

  effectiveState(): EffectiveState {
    let eb = this.btc;
    let conservativeBtc = this.btc;
    const eqMap = new Map(this.qty);
    let hasUnseenBuy = false;

    for (const [a, p] of this.pendingPrev) {
      if (p.expT !== this.currT) continue;
      const estP = this.latestClose.get(a);
      if (estP === undefined) continue;
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / estP;
        if (q > 0n) {
          hasUnseenBuy = true;
          eb -= p.amount;
          conservativeBtc -= p.amount;
          eqMap.set(a, (eqMap.get(a) ?? 0n) + q);
        }
      } else {
        eb += afterFee(value(p.amount, estP));
        // Unseen sell proceeds are NOT added to conservativeBtc until the sell candle arrives
        eqMap.set(a, (eqMap.get(a) ?? 0n) - p.amount);
      }
    }

    let equity = eb;
    for (const [a, q] of eqMap) {
      if (q > 0n) {
        const p = this.latestClose.get(a);
        if (p !== undefined) equity += value(q, p);
      }
    }
    const waitingBuys = this.pendingCurr.reduce(
      (s, p) => (p.side === 'buy' ? s + p.amount : s),
      0n,
    );
    return {
      effBtc: eb,
      effQty: eqMap,
      equity,
      availBtc: conservativeBtc - waitingBuys,
      hasUnseenBuy,
    };
  }

  recordDecision(asset: string, close: bigint, decision: Decision): Decision {
    if (decision.action === 'hold') return decision;
    const st = this.effectiveState();
    const pctBig = BigInt(decision.pct);
    const want = (st.equity * pctBig) / 100n;
    if (decision.action === 'buy') {
      const margin = st.hasUnseenBuy ? st.equity / 20n : 0n;
      if (
        want <= 0n ||
        want > st.availBtc - margin ||
        (afterFee(want) * QTY_PER_UNIT) / close === 0n
      ) {
        return { action: 'hold' };
      }
      this.pendingCurr.push({
        asset,
        side: 'buy',
        amount: want,
        pct: pctBig,
        closeAtDecide: close,
        snapshotLatest: new Map(this.latestClose),
      });
      return decision;
    }
    const selling = this.pendingCurr.reduce(
      (s, p) => (p.side === 'sell' && p.asset === asset ? s + p.amount : s),
      0n,
    );
    const left = (this.qty.get(asset) ?? 0n) - selling;
    if (left <= 0n) return { action: 'hold' };
    const q = (want * QTY_PER_UNIT) / close;
    if (q === 0n) return { action: 'hold' };
    this.pendingCurr.push({
      asset,
      side: 'sell',
      amount: q >= left ? left : q,
      pct: pctBig,
      closeAtDecide: close,
      snapshotLatest: new Map(this.latestClose),
    });
    return decision;
  }
}

/**
 * Adaptive Momentum + Dip Hybrid with Exact Ledger Mirror & 3-Layer Risk Shield.
 * Pure BigInt arithmetic, deterministic across runs, zero network/clock/random calls.
 */
export class TradingBot {
  readonly cfg: StrategyConfig;
  readonly mirror = new LedgerMirror();
  private readonly closes = new Map<string, bigint[]>();
  private readonly emaZ = new Map<string, bigint>();
  private readonly lastSmZ = new Map<string, bigint>();
  private readonly entryMode = new Map<string, 'mom' | 'dip'>();
  private readonly assetCooldown = new Map<string, number>();

  constructor(cfg: StrategyConfig = DEFAULT_CONFIG) {
    this.cfg = cfg;
    for (const a of UNIVERSE) {
      this.closes.set(a, []);
      this.emaZ.set(a, 0n);
      this.lastSmZ.set(a, 0n);
      this.assetCooldown.set(a, -1);
    }
  }

  decide(c: ParsedCandle): Decision {
    if (!this.mirror.onCandle(c)) return { action: 'hold' };
    const a = c.asset;

    let arr = this.closes.get(a);
    if (arr === undefined) {
      arr = [];
      this.closes.set(a, arr);
    }
    arr.push(c.close);
    const maxHistory = Math.max(this.cfg.L3, this.cfg.dipLookback) + 2;
    if (arr.length > maxHistory) arr.shift();
    const n = arr.length;

    const st = this.mirror.effectiveState();
    const E = st.equity;
    if (E <= 0n) return { action: 'hold' };

    const stepIdx = this.mirror.stepIdx;
    if (E > this.mirror.eqPeak) this.mirror.eqPeak = E;
    const ddPpm = ((this.mirror.eqPeak - E) * 1_000_000n) / this.mirror.eqPeak;
    const qHeld = this.mirror.qty.get(a) ?? 0n;

    const minWarmup = this.cfg.L3 > this.cfg.dipLookback ? this.cfg.L3 : this.cfg.dipLookback;
    if (n <= minWarmup) return { action: 'hold' };

    const retPpm = (L: number): bigint => ((c.close - arr[n - 1 - L]!) * 1_000_000n) / arr[n - 1 - L]!;
    const r1 = retPpm(this.cfg.L1);
    const r2 = retPpm(this.cfg.L2);
    const r3 = retPpm(this.cfg.L3);
    const prevClose = arr[n - 2]!;
    const r1bar = ((c.close - prevClose) * 1_000_000n) / prevClose;

    let sumSq = 0n;
    for (let i = n - this.cfg.L3; i < n; i++) {
      const prev = arr[i - 1]!;
      const dr = ((arr[i]! - prev) * 1_000_000n) / prev;
      sumSq += dr * dr;
    }
    let sig = isqrt(sumSq / BigInt(this.cfg.L3));
    if (sig < this.cfg.volFloorPpm) sig = this.cfg.volFloorPpm;

    const zH = (r: bigint, L: number): bigint =>
      (r * 100_000n) / (sig * isqrt(BigInt(L) * 10_000n));
    const zts = (zH(r1, this.cfg.L1) * 3n + zH(r2, this.cfg.L2) * 4n + zH(r3, this.cfg.L3) * 3n) / 10n;
    const smZ = ((this.emaZ.get(a) ?? 0n) * 4n + zts * 6n) / 10n;
    this.emaZ.set(a, smZ);
    this.lastSmZ.set(a, smZ);

    const dipRet = retPpm(this.cfg.dipLookback);

    let posCount = 0;
    for (const u of UNIVERSE) {
      if ((this.lastSmZ.get(u) ?? 0n) >= this.cfg.momZ) posCount += 1;
    }
    const broad = posCount >= 2;

    // 1. Portfolio Drawdown Circuit Breaker (72h window protection)
    if (ddPpm >= this.cfg.ddHardPpm) {
      if (qHeld > 0n) {
        return this.mirror.recordDecision(a, c.close, { action: 'sell', pct: 100 });
      }
      return { action: 'hold' };
    }

    // 2. Exits for held positions
    if (qHeld > 0n) {
      const mode = this.entryMode.get(a) ?? 'mom';
      const held = stepIdx - (this.mirror.entryStep.get(a) ?? stepIdx);
      const ep = this.mirror.fillPrice.get(a) ?? c.close;
      const pnlPpm = ((c.close - ep) * 1_000_000n) / ep;
      const ph = this.mirror.posHigh.get(a) ?? c.close;
      const dropFromPh = ph > 0n ? ((ph - c.close) * 1_000_000n) / ph : 0n;

      // Upgrade dip trade to momentum mode once a broad rally confirms
      if (mode === 'dip' && broad && smZ >= this.cfg.momZ) {
        this.entryMode.set(a, 'mom');
      }
      const effMode = this.entryMode.get(a) ?? 'mom';

      const shockScaled = (sig * this.cfg.shockMultTenths) / 10n;
      const effShock = shockScaled > this.cfg.shockFloorPpm ? shockScaled : this.cfg.shockFloorPpm;
      const trailScaled = (sig * this.cfg.trailMultTenths) / 10n;
      const effTrail = trailScaled > this.cfg.trailFloorPpm ? trailScaled : this.cfg.trailFloorPpm;

      const shockHit = r1bar <= -effShock;
      const trailHit = held >= this.cfg.minHold && dropFromPh >= effTrail;
      const momExit = effMode === 'mom' && held >= this.cfg.minHold && smZ <= this.cfg.momExitZ;
      const blowoffHit =
        this.cfg.blowoffZ > 0n &&
        effMode === 'mom' &&
        held >= this.cfg.minHold &&
        smZ >= this.cfg.blowoffZ &&
        r1bar < 0n;
      const dipTp =
        effMode === 'dip' &&
        !broad &&
        held >= 4 &&
        pnlPpm >= this.cfg.dipTpPpm &&
        r1bar <= 0n;
      const dipTimeout =
        effMode === 'dip' &&
        held >= this.cfg.dipMaxHold &&
        smZ < this.cfg.momZ &&
        r1bar <= 0n;

      if (shockHit || trailHit || momExit || blowoffHit || dipTp || dipTimeout) {
        if (shockHit || trailHit || blowoffHit) {
          this.assetCooldown.set(a, stepIdx + this.cfg.cooldown);
        }
        return this.mirror.recordDecision(a, c.close, { action: 'sell', pct: 100 });
      }
      return { action: 'hold' };
    }

    if (stepIdx < (this.assetCooldown.get(a) ?? -1)) {
      return { action: 'hold' };
    }

    // 3. Dual-Leg Entry Signals: Broad Momentum OR Rebound-Confirmed Dip
    const momSignal = this.cfg.enableMom && broad && smZ >= this.cfg.momZ;
    const dipSignal = this.cfg.enableDip && dipRet <= -this.cfg.dipPpm && r1bar > 0n;
    if (!momSignal && !dipSignal) return { action: 'hold' };

    // 4. Pure-BigInt Inverse-Volatility Risk-Parity Position Sizing
    const totalExp = E > st.availBtc ? E - st.availBtc : 0n;
    const totalExpPct = (totalExp * 100n) / E;
    const maxTotalBig = BigInt(this.cfg.maxTotalCap);

    let assetCap = (this.cfg.riskBudgetPpm * 100n) / sig;
    if (assetCap < 20n) assetCap = 20n;
    const maxAssetBig = BigInt(this.cfg.maxAssetCap);
    if (assetCap > maxAssetBig) assetCap = maxAssetBig;
    if (ddPpm >= this.cfg.ddHardPpm / 2n && assetCap > 20n) assetCap = 20n;

    if (totalExpPct < maxTotalBig) {
      const roomTotal = maxTotalBig - totalExpPct;
      const availPctRaw = st.availBtc > 0n ? (st.availBtc * 100n) / E : 0n;
      const availPct = st.hasUnseenBuy ? (availPctRaw > 5n ? availPctRaw - 5n : 0n) : availPctRaw;
      const pctBig = minBigInt(BigInt(this.cfg.buyPct), assetCap, roomTotal, availPct);
      if (pctBig >= 20n) {
        const d = this.mirror.recordDecision(a, c.close, { action: 'buy', pct: Number(pctBig) });
        if (d.action === 'buy') this.entryMode.set(a, momSignal ? 'mom' : 'dip');
        return d;
      }
    }

    return { action: 'hold' };
  }

  decideLine(line: string): string {
    const parsed = parseCandleLine(line);
    if (parsed === null) return HOLD_JSON;
    const d = this.decide(parsed);
    if (d.action === 'hold') return HOLD_JSON;
    return `{"action":"${d.action}","pct":${d.pct}}\n`;
  }
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

async function runStdio(): Promise<void> {
  const bot = new TradingBot(DEFAULT_CONFIG);
  for await (const line of stdinLines()) {
    const out = bot.decideLine(line);
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

function isEntrypoint(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(arg);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  await runStdio();
}

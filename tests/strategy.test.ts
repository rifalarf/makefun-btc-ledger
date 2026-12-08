import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  START_PBTC,
  QTY_PER_UNIT,
  STEP_MS,
  value,
  afterFee,
  TradingBot,
  DEFAULT_CONFIG,
  type ParsedCandle,
  type Decision,
} from '../main.ts';

const T0 = 1_796_084_100_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;

function mkStep(step: number, prices: Record<string, { o: bigint; c: bigint }>): ParsedCandle[] {
  const t = T0 + step * STEP_MS;
  return ASSETS.map((asset) => {
    const { o, c } = prices[asset]!;
    return {
      asset,
      t,
      open: o,
      high: o > c ? o : c,
      low: o < c ? o : c,
      close: c,
    };
  });
}

function runSim(steps: ParsedCandle[][], bot: TradingBot): {
  final: bigint;
  score: bigint;
  ddPpm: number;
  trades: number;
  rejected: number;
  decisions: Array<{ step: number; asset: string; d: Decision }>;
} {
  let btc = START_PBTC;
  const qty = new Map<string, bigint>(ASSETS.map((a) => [a, 0n]));
  const latest = new Map<string, bigint>();
  let pending: Array<{ asset: string; side: 'buy' | 'sell'; amount: bigint }> = [];
  const curve: bigint[] = [START_PBTC];
  let trades = 0;
  let rejected = 0;
  const decisions: Array<{ step: number; asset: string; d: Decision }> = [];

  const eq = (): bigint => {
    let e = btc;
    for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a)!);
    return e;
  };

  const last = steps.length - 1;
  steps.forEach((step, k) => {
    const opens = new Map(step.map((c) => [c.asset, c.open]));
    for (const p of pending) {
      const op = opens.get(p.asset);
      if (op === undefined) {
        rejected++;
        continue;
      }
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / op;
        if (q === 0n) {
          rejected++;
          continue;
        }
        btc -= p.amount;
        qty.set(p.asset, qty.get(p.asset)! + q);
      } else {
        btc += afterFee(value(p.amount, op));
        qty.set(p.asset, qty.get(p.asset)! - p.amount);
      }
      trades++;
    }
    pending = [];
    for (const c of step) {
      latest.set(c.asset, c.close);
      const d = bot.decide(c);
      decisions.push({ step: k, asset: c.asset, d });
      if (d.action === 'hold') continue;
      if (k === last) {
        rejected++;
        continue;
      }
      const want = (eq() * BigInt(d.pct)) / 100n;
      if (d.action === 'buy') {
        const w = pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
        if (want > btc - w) {
          rejected++;
          continue;
        }
        pending.push({ asset: c.asset, side: 'buy', amount: want });
      } else {
        const s = pending.reduce((acc, p) => (p.side === 'sell' && p.asset === c.asset ? acc + p.amount : acc), 0n);
        const left = qty.get(c.asset)! - s;
        if (left <= 0n) {
          rejected++;
          continue;
        }
        const q = (want * QTY_PER_UNIT) / c.close;
        if (q === 0n) {
          rejected++;
          continue;
        }
        pending.push({ asset: c.asset, side: 'sell', amount: q >= left ? left : q });
      }
    }
    curve.push(eq());
  });

  for (const a of ASSETS) {
    const q = qty.get(a)!;
    if (q > 0n) btc += afterFee(value(q, latest.get(a)!));
  }
  curve.push(btc);
  let pk = curve[0]!;
  let num = 1n;
  let den = 1n;
  for (const e of curve) {
    if (e > pk) pk = e;
    if (e * den < num * pk) {
      num = e;
      den = pk;
    }
  }
  return {
    final: btc,
    score: (btc * num) / den,
    ddPpm: Number(((den - num) * 1_000_000n) / den),
    trades,
    rejected,
    decisions,
  };
}

describe('TradingBot signal & risk shield behavior', () => {
  it('holds during warmup window (<= L3 candles per asset)', () => {
    const bot = new TradingBot(DEFAULT_CONFIG);
    for (let k = 0; k < DEFAULT_CONFIG.L3; k++) {
      const p = 10_000_000_000n + BigInt(k) * 50_000_000n;
      for (const c of mkStep(k, {
        ETH: { o: p, c: p + 10_000_000n },
        SOL: { o: p, c: p + 10_000_000n },
        RAY: { o: p, c: p + 10_000_000n },
      })) {
        assert.deepEqual(bot.decide(c), { action: 'hold' });
      }
    }
  });

  it('buys diversified positions on broad uptrend and shock-exits on sudden drop', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 60; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        let c: bigint;
        if (k < 25) {
          c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        } else if (k < 45) {
          c = (o * 10040n) / 10000n;
        } else if (k === 45 && a === 'SOL') {
          c = (o * 9700n) / 10000n;
        } else {
          c = o;
        }
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }

    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    const buys = res.decisions.filter((x) => x.d.action === 'buy');
    assert.ok(buys.length >= 2, 'should enter on broad uptrend');
    for (const b of buys) {
      assert.ok(b.d.action === 'buy' && b.d.pct >= 20 && b.d.pct <= 50);
    }
    const solShockSell = res.decisions.find((x) => x.step === 45 && x.asset === 'SOL');
    assert.deepEqual(solShockSell?.d, { action: 'sell', pct: 100 });
    assert.equal(res.rejected, 0);
  });

  it('triggers trailing peak pullback exit when asset retraces from positionHigh', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 65; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        let c: bigint;
        if (k < 25) {
          c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        } else if (k < 45) {
          c = (o * 10040n) / 10000n;
        } else {
          c = (o * 9940n) / 10000n;
        }
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }
    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    const sells = res.decisions.filter((x) => x.d.action === 'sell' && x.step >= 46);
    assert.ok(sells.length >= 1, 'should trigger trailing stop during gradual pullback');
    assert.equal(res.rejected, 0);
  });

  it('triggers portfolio drawdown guard and pauses buys when equity falls >= ddHardPpm', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 60; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        let c: bigint;
        if (k < 25) {
          c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        } else if (k < 40) {
          c = (o * 10040n) / 10000n;
        } else if (k === 40) {
          c = (o * 9650n) / 10000n;
        } else {
          c = (o * 10040n) / 10000n;
        }
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }
    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    const crashSells = res.decisions.filter((x) => x.step === 40 && x.d.action === 'sell');
    assert.ok(crashSells.length >= 1, 'should liquidate held positions on DD guard');
    const buysDuringCooldown = res.decisions.filter(
      (x) => x.step > 40 && x.step < 40 + DEFAULT_CONFIG.cooldown && x.d.action === 'buy',
    );
    assert.equal(buysDuringCooldown.length, 0, 'must pause buys during cooldown');
    assert.equal(res.rejected, 0);
  });

  it('does not force hack trades in a monotonic -0.1%/bar crash', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 288; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        const c = (o * 9990n) / 10000n;
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }
    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    assert.equal(res.trades, 0, 'must not force un-signaled late trades in monotonic crash');
    assert.equal(res.rejected, 0);
    assert.equal(res.final, START_PBTC);
  });

  it('enters dip on rebound confirmation and takes profit when non-broad bounce stalls', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 60; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        let c = o;
        if (a === 'RAY') {
          if (k >= 25 && k <= 30) c = (o * 9950n) / 10000n; // ~ -3% dip
          else if (k === 31) c = (o * 10050n) / 10000n; // green rebound confirmation
          else if (k >= 32 && k <= 38) c = (o * 10040n) / 10000n; // +2.8% recovery
          else if (k === 39) c = (o * 9990n) / 10000n; // stall in non-broad market
        }
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }
    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    const rayBuy = res.decisions.find((x) => x.asset === 'RAY' && x.d.action === 'buy');
    assert.ok(rayBuy && rayBuy.step === 31, `expected RAY dip buy at step 31, got ${JSON.stringify(rayBuy)}`);
    const raySell = res.decisions.find((x) => x.asset === 'RAY' && x.d.action === 'sell');
    assert.ok(raySell && raySell.step === 39, `expected RAY dipTP sell at step 39, got ${JSON.stringify(raySell)}`);
    assert.equal(res.rejected, 0);
  });

  it('upgrades a dip position to momentum on broad rally and holds past dipMaxHold', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 90; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        let c = o;
        if (k < 25) {
          c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        } else if (a === 'RAY' && k >= 25 && k <= 30) {
          c = (o * 9950n) / 10000n; // RAY dips alone
        } else if (a === 'RAY' && k === 31) {
          c = (o * 10040n) / 10000n; // RAY dip buy at 31
        } else if (k >= 35 && k < 85) {
          c = (o * 10030n) / 10000n; // Broad steady uptrend across all 3 assets (upgrades RAY dip -> mom!)
        }
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }
    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    const rayBuy = res.decisions.find((x) => x.asset === 'RAY' && x.d.action === 'buy');
    assert.ok(rayBuy && rayBuy.step === 31, 'RAY should enter on dip at step 31');
    const rayTimeoutSell = res.decisions.find(
      (x) => x.asset === 'RAY' && x.d.action === 'sell' && x.step >= 65 && x.step <= 72,
    );
    assert.equal(rayTimeoutSell, undefined, 'upgraded dip position must NOT exit at dipMaxHold during broad uptrend');
    assert.equal(res.rejected, 0);
  });

  it('locks in profit on parabolic blow-off exhaustion (smZ >= blowoffZ and red bar)', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 70; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        let c = o;
        if (k < 25) {
          c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        } else if (k < 36) {
          c = (o * 10035n) / 10000n; // broad uptrend triggers buy
        } else if (k < 48) {
          c = (o * 10090n) / 10000n; // parabolic acceleration pushes smZ >= 2.1 sigma
        } else if (k === 48) {
          c = (o * 9960n) / 10000n; // first red bar exhaustion (too small for -1.5% shock, triggers blowoff!)
        }
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }
    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    const sellsAt48 = res.decisions.filter((x) => x.step === 48 && x.d.action === 'sell');
    assert.ok(sellsAt48.length >= 1, 'should lock profit on parabolic blow-off red bar');
    assert.equal(res.rejected, 0);
  });

  it('halts new entries for the rest of the window once portfolio DD circuit breaker triggers, while per-asset cooldown expires after cooldown steps', () => {
    const steps: ParsedCandle[][] = [];
    const cur: Record<string, bigint> = {
      ETH: 28_000_000_000n,
      SOL: 1_200_000_000n,
      RAY: 22_000_000n,
    };
    for (let k = 0; k < 100; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur[a]!;
        let c: bigint;
        if (k < 25) c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        else if (k < 40) c = (o * 10040n) / 10000n;
        else if (k === 40) c = (o * 9650n) / 10000n; // DD circuit breaker triggers at step 40
        else if (k < 55) c = o;
        else c = (o * 10050n) / 10000n;
        row[a] = { o, c };
        cur[a] = c;
      }
      steps.push(mkStep(k, row));
    }
    const res = runSim(steps, new TradingBot(DEFAULT_CONFIG));
    const postCircuitEntries = res.decisions.filter((x) => x.step > 40 && x.d.action === 'buy');
    assert.equal(postCircuitEntries.length, 0, 'portfolio DD circuit breaker must prevent deepening worst drawdown');
    assert.equal(res.rejected, 0);

    // Per-asset shock cooldown (small single-asset drop, portfolio DD < ddHardPpm) DOES allow re-entry after cooldown
    const shockReSteps: ParsedCandle[][] = [];
    const cur2: Record<string, bigint> = { ETH: 28_000_000_000n, SOL: 1_200_000_000n, RAY: 22_000_000n };
    for (let k = 0; k < 90; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur2[a]!;
        let c: bigint;
        if (k < 25) c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        else if (a === 'ETH') c = k % 2 === 0 ? (o * 10180n) / 10000n : (o * 9910n) / 10000n;
        else if (k < 38) c = (o * 10040n) / 10000n;
        else if (k === 38 && a === 'SOL') c = (o * 9780n) / 10000n; // -2.2% SOL-only shock (portfolio DD ~ 1.1% < 2.4%)
        else c = (o * 10045n) / 10000n;
        row[a] = { o, c };
        cur2[a] = c;
      }
      shockReSteps.push(mkStep(k, row));
    }
    const shockRes = runSim(shockReSteps, new TradingBot(DEFAULT_CONFIG));
    const solSell = shockRes.decisions.find((x) => x.step === 38 && x.asset === 'SOL' && x.d.action === 'sell');
    assert.ok(solSell !== undefined, 'SOL should shock-exit at step 38');
    const solBuyDuringCd = shockRes.decisions.filter(
      (x) => x.asset === 'SOL' && x.step > 38 && x.step < 38 + DEFAULT_CONFIG.cooldown && x.d.action === 'buy',
    );
    assert.equal(solBuyDuringCd.length, 0, 'SOL must respect per-asset cooldown');
    const solReBuy = shockRes.decisions.filter(
      (x) => x.asset === 'SOL' && x.step >= 38 + DEFAULT_CONFIG.cooldown && x.d.action === 'buy',
    );
    assert.ok(solReBuy.length >= 1, 'SOL must re-enter after per-asset cooldown expires');
    assert.equal(shockRes.rejected, 0);
  });

  it('triggers dipTimeout and momExit on slow stagnation or gradual trend reversal', () => {
    // 1. dipTimeout test: RAY dips, bounces once, then drifts flat for >= dipMaxHold with red bar at timeout
    const dipSteps: ParsedCandle[][] = [];
    const cur1: Record<string, bigint> = { ETH: 28_000_000_000n, SOL: 1_200_000_000n, RAY: 22_000_000n };
    for (let k = 0; k < 80; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur1[a]!;
        let c = o;
        if (a === 'RAY') {
          if (k >= 25 && k <= 30) c = (o * 9950n) / 10000n;
          else if (k === 31) c = (o * 10020n) / 10000n; // enters dip at 31
          else if (k >= 32) c = (o * 9998n) / 10000n; // slow red drift -> triggers dipTimeout around step 64
        }
        row[a] = { o, c };
        cur1[a] = c;
      }
      dipSteps.push(mkStep(k, row));
    }
    const dipRes = runSim(dipSteps, new TradingBot(DEFAULT_CONFIG));
    const timeoutSell = dipRes.decisions.find((x) => x.asset === 'RAY' && x.d.action === 'sell' && x.step >= 60);
    assert.ok(timeoutSell !== undefined, 'should trigger dipTimeout');
    assert.equal(dipRes.rejected, 0);

    // 2. momExit test: broad rally then gradual -0.2%/bar drift (never hits -2.2% trailStop before smZ <= -0.35)
    const momSteps: ParsedCandle[][] = [];
    const cur2: Record<string, bigint> = { ETH: 28_000_000_000n, SOL: 1_200_000_000n, RAY: 22_000_000n };
    for (let k = 0; k < 80; k++) {
      const row: Record<string, { o: bigint; c: bigint }> = {};
      for (const a of ASSETS) {
        const o = cur2[a]!;
        let c: bigint;
        if (k < 25) c = o + (k % 2 === 0 ? o / 1000n : -o / 1000n);
        else if (k < 36) c = (o * 10035n) / 10000n;
        else c = (o * 9985n) / 10000n;
        row[a] = { o, c };
        cur2[a] = c;
      }
      momSteps.push(mkStep(k, row));
    }
    const momRes = runSim(momSteps, new TradingBot(DEFAULT_CONFIG));
    const momSells = momRes.decisions.filter((x) => x.step >= 44 && x.d.action === 'sell');
    assert.ok(momSells.length >= 1, 'should trigger momExit on trend deterioration');
    assert.equal(momRes.rejected, 0);
  });

  it('handles vertical rally (+0.5%/bar), mid-run multi-step gaps, and first-candle gaps with zero rejections', () => {
    const buildWithGap = (skipFn: (k: number, a: string) => boolean, multFn: (k: number, o: bigint) => bigint) => {
      const cur: Record<string, bigint> = { ETH: 28_000_000_000n, SOL: 1_200_000_000n, RAY: 22_000_000n };
      const steps: ParsedCandle[][] = [];
      for (let k = 0; k < 120; k++) {
        const t = T0 + k * STEP_MS;
        const step: ParsedCandle[] = [];
        for (const a of ASSETS) {
          const o = cur[a]!;
          const c = multFn(k, o);
          cur[a] = c;
          if (!skipFn(k, a)) step.push({ asset: a, t, open: o, high: o > c ? o : c, low: o < c ? o : c, close: c });
        }
        steps.push(step);
      }
      return steps;
    };

    const rally = runSim(buildWithGap(() => false, (_k, o) => (o * 10050n) / 10000n), new TradingBot(DEFAULT_CONFIG));
    assert.equal(rally.rejected, 0);
    assert.ok(rally.final > START_PBTC * 12n / 10n);

    const midGap = runSim(
      buildWithGap((k, a) => (a === 'RAY' && k >= 40 && k <= 45) || k === 60, (k, o) => (k < 25 ? o : (o * 10035n) / 10000n)),
      new TradingBot(DEFAULT_CONFIG),
    );
    assert.equal(midGap.rejected, 0);

    const firstGap = runSim(
      buildWithGap((k, a) => (a === 'ETH' && k <= 4) || (a === 'SOL' && k === 0), (k, o) => (k < 25 ? o : (o * 10035n) / 10000n)),
      new TradingBot(DEFAULT_CONFIG),
    );
    assert.equal(firstGap.rejected, 0);
  });
});

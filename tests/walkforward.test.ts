import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  START_PBTC,
  QTY_PER_UNIT,
  STEP_MS,
  UNIVERSE,
  value,
  afterFee,
  TradingBot,
  DEFAULT_CONFIG,
  type ParsedCandle,
  type StrategyConfig,
} from '../main.ts';

const DATASET_DIR =
  '/home/ubuntu/btc-ledger-kit-work/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/dataset/candles';
const MAIN_TS = path.resolve(import.meta.dirname, '..', 'main.ts');

interface RawCandle {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

function loadRaw(name: string): RawCandle[] {
  const gz = fs.readFileSync(`${DATASET_DIR}/${name}.ndjson.gz`);
  return zlib
    .gunzipSync(gz)
    .toString('utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as RawCandle);
}

function loadPracticeSteps(): ParsedCandle[][] {
  const btc = loadRaw('BTC');
  const byAsset = new Map<string, Map<number, RawCandle>>();
  for (const a of UNIVERSE) {
    byAsset.set(a, new Map(loadRaw(a).map((c) => [c.t, c])));
  }
  return btc.map((b) => {
    const bo = BigInt(b.o);
    const bh = BigInt(b.h);
    const bl = BigInt(b.l);
    const bc = BigInt(b.c);
    const step: ParsedCandle[] = [];
    for (const a of UNIVERSE) {
      const c = byAsset.get(a)!.get(b.t);
      if (!c) continue;
      const o = (BigInt(c.o) * START_PBTC) / bo;
      const cl = (BigInt(c.c) * START_PBTC) / bc;
      const hiRaw = (BigInt(c.h) * START_PBTC) / bl;
      const loRaw = (BigInt(c.l) * START_PBTC) / bh;
      const high = hiRaw > o && hiRaw > cl ? hiRaw : o > cl ? o : cl;
      const low = loRaw < o && loRaw < cl ? loRaw : o < cl ? o : cl;
      step.push({ asset: a, t: b.t, open: o, high, low, close: cl });
    }
    return step;
  });
}

function stepsToNdjson(steps: ParsedCandle[][]): string {
  const lines: string[] = [];
  for (const step of steps) {
    for (const c of step) {
      lines.push(
        `{"asset":"${c.asset}","t":${c.t},"open":"${c.open}","high":"${c.high}","low":"${c.low}","close":"${c.close}","volume":"0"}`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

function parseDecisionStrict(line: string): { action: 'hold' } | { action: 'buy' | 'sell'; pct: number } {
  const obj = JSON.parse(line) as { action?: unknown; pct?: unknown };
  if (obj.action === 'hold') return { action: 'hold' };
  if ((obj.action === 'buy' || obj.action === 'sell') && typeof obj.pct === 'number') {
    return { action: obj.action, pct: obj.pct };
  }
  throw new Error(`Invalid decision line: ${line}`);
}

function scoreDecisions(
  steps: ParsedCandle[][],
  decideFn: (stepIdx: number, c: ParsedCandle) => { action: 'hold' } | { action: 'buy' | 'sell'; pct: number },
): {
  score: bigint;
  final: bigint;
  ddPpm: number;
  trades: number;
  rejected: number;
  fees: bigint;
} {
  let btc = START_PBTC;
  const qty = new Map<string, bigint>(UNIVERSE.map((a) => [a, 0n]));
  const latest = new Map<string, bigint>();
  let pending: Array<{ asset: string; side: 'buy' | 'sell'; amount: bigint }> = [];
  const curve: bigint[] = [START_PBTC];
  let trades = 0;
  let rejected = 0;
  let fees = 0n;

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
        const net = afterFee(p.amount);
        const q = (net * QTY_PER_UNIT) / op;
        if (q === 0n) {
          rejected++;
          continue;
        }
        btc -= p.amount;
        qty.set(p.asset, qty.get(p.asset)! + q);
        fees += p.amount - net;
      } else {
        const gross = value(p.amount, op);
        const net = afterFee(gross);
        btc += net;
        qty.set(p.asset, qty.get(p.asset)! - p.amount);
        fees += gross - net;
      }
      trades++;
    }
    pending = [];
    for (const c of step) {
      latest.set(c.asset, c.close);
      const d = decideFn(k, c);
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

  for (const a of UNIVERSE) {
    const q = qty.get(a)!;
    if (q > 0n) {
      const gross = value(q, latest.get(a)!);
      const net = afterFee(gross);
      btc += net;
      fees += gross - net;
    }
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
    score: (btc * num) / den,
    final: btc,
    ddPpm: Number(((den - num) * 1_000_000n) / den),
    trades,
    rejected,
    fees,
  };
}

function runSubprocessOnSteps(steps: ParsedCandle[][]) {
  const input = stepsToNdjson(steps);
  const res = spawnSync(process.execPath, [MAIN_TS], {
    input,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(res.status, 0);
  assert.equal(res.stderr, '');
  const outLines = res.stdout.trimEnd().split('\n');
  let i = 0;
  const stats = scoreDecisions(steps, () => parseDecisionStrict(outLines[i++]!));
  assert.equal(i, outLines.length);
  return { rawStdout: res.stdout, stats };
}

describe('practice dataset, walk-forward, determinism, and robustness', () => {
  const allSteps = loadPracticeSteps();

  it('produces byte-identical output across two full practice subprocess runs and exceeds 1.08 BTC with DD < 2%', () => {
    const r1 = runSubprocessOnSteps(allSteps);
    const r2 = runSubprocessOnSteps(allSteps);
    assert.equal(r1.rawStdout, r2.rawStdout);
    assert.equal(r1.stats.rejected, 0);
    assert.ok(r1.stats.trades >= 1);
    assert.ok(r1.stats.score > 1_080_000_000_000n, `score ${r1.stats.score} must exceed 1.08 BTC`);
    assert.ok(r1.stats.ddPpm < 20_000, `dd ${r1.stats.ddPpm} must stay below 20,000 ppm`);
  });

  it('passes walk-forward validation (H1 chop > 1.0 BTC, H2 out-of-sample > 1.05 BTC)', () => {
    const h1 = allSteps.slice(0, 144);
    const h2 = allSteps.slice(144);
    const rH1 = runSubprocessOnSteps(h1).stats;
    const rH2 = runSubprocessOnSteps(h2).stats;
    assert.equal(rH1.rejected, 0);
    assert.equal(rH2.rejected, 0);
    assert.ok(rH1.score > START_PBTC, `H1 chop score ${rH1.score} must exceed 1.0 BTC`);
    assert.ok(rH2.score > 1_050_000_000_000n, `H2 out-of-sample score ${rH2.score} must exceed 1.05 BTC`);
  });

  it('beats both Momentum-Only and Dip-Only on Full and H2 out-of-sample', () => {
    const h2 = allSteps.slice(144);
    const evalCfg = (steps: ParsedCandle[][], cfg: StrategyConfig) => {
      const b = new TradingBot(cfg);
      return scoreDecisions(steps, (_k, c) => b.decide(c));
    };
    const momCfg: StrategyConfig = { ...DEFAULT_CONFIG, enableDip: false };
    const dipCfg: StrategyConfig = { ...DEFAULT_CONFIG, enableMom: false };
    const hybF = evalCfg(allSteps, DEFAULT_CONFIG);
    const momF = evalCfg(allSteps, momCfg);
    const dipF = evalCfg(allSteps, dipCfg);
    const hybH2 = evalCfg(h2, DEFAULT_CONFIG);
    const momH2 = evalCfg(h2, momCfg);
    const dipH2 = evalCfg(h2, dipCfg);

    assert.ok(hybF.score > momF.score && hybF.score > dipF.score, 'Hybrid must beat both legs on Full');
    assert.ok(hybH2.score > momH2.score && hybH2.score > dipH2.score, 'Hybrid must beat both legs on H2 OOS');
  });

  it('remains profitable across all active parameter perturbations with no dead groups', () => {
    const h1 = allSteps.slice(0, 144);
    const h2 = allSteps.slice(144);
    const bearSteps = allSteps.map((step) =>
      step.map((cd) => {
        const base = allSteps[0]!.find((x) => x.asset === cd.asset)!.open;
        const inv = (p: bigint): bigint => (base * base) / p;
        const o = inv(cd.open);
        const c = inv(cd.close);
        return { ...cd, open: o, close: c, high: o > c ? o : c, low: o < c ? o : c };
      }),
    );

    const perturbations: Array<[string, StrategyConfig]> = [
      ['L=5/10/20', { ...DEFAULT_CONFIG, L1: 5, L2: 10, L3: 20 }],
      ['L=8/16/28', { ...DEFAULT_CONFIG, L1: 8, L2: 16, L3: 28 }],
      ['momZ=900', { ...DEFAULT_CONFIG, momZ: 900n }],
      ['momZ=1300', { ...DEFAULT_CONFIG, momZ: 1_300n }],
      ['momExitZ=-200', { ...DEFAULT_CONFIG, momExitZ: -200n }],
      ['momExitZ=-500', { ...DEFAULT_CONFIG, momExitZ: -500n }],
      ['blowoffZ=1900', { ...DEFAULT_CONFIG, blowoffZ: 1_900n }],
      ['blowoffZ=2400', { ...DEFAULT_CONFIG, blowoffZ: 2_400n }],
      ['dipLB=14', { ...DEFAULT_CONFIG, dipLookback: 14 }],
      ['dipLB=22', { ...DEFAULT_CONFIG, dipLookback: 22 }],
      ['dipPpm=13000', { ...DEFAULT_CONFIG, dipPpm: 13_000n }],
      ['dipPpm=19000', { ...DEFAULT_CONFIG, dipPpm: 19_000n }],
      ['dipTp=14000', { ...DEFAULT_CONFIG, dipTpPpm: 14_000n }],
      ['dipTp=22000', { ...DEFAULT_CONFIG, dipTpPpm: 22_000n }],
      ['dipMaxHold=28', { ...DEFAULT_CONFIG, dipMaxHold: 28 }],
      ['dipMaxHold=40', { ...DEFAULT_CONFIG, dipMaxHold: 40 }],
      ['trailMult=50', { ...DEFAULT_CONFIG, trailMultTenths: 50n }],
      ['trailMult=80', { ...DEFAULT_CONFIG, trailMultTenths: 80n }],
      ['ddHard=20000', { ...DEFAULT_CONFIG, ddHardPpm: 20_000n }],
      ['ddHard=28000', { ...DEFAULT_CONFIG, ddHardPpm: 28_000n }],
      ['riskBudget=1800', { ...DEFAULT_CONFIG, riskBudgetPpm: 1_800n }],
      ['riskBudget=2600', { ...DEFAULT_CONFIG, riskBudgetPpm: 2_600n }],
    ];

    const evalCfg = (steps: ParsedCandle[][], cfg: StrategyConfig) => {
      const b = new TradingBot(cfg);
      return scoreDecisions(steps, (_k, c) => b.decide(c));
    };
    const baseFull = evalCfg(allSteps, DEFAULT_CONFIG).score;
    const baseH1 = evalCfg(h1, DEFAULT_CONFIG).score;
    const baseBear = evalCfg(bearSteps, DEFAULT_CONFIG).score;

    let activeCount = 0;
    for (const [label, cfg] of perturbations) {
      const fullStats = evalCfg(allSteps, cfg);
      const h1Stats = evalCfg(h1, cfg);
      const h2Stats = evalCfg(h2, cfg);
      const bearStats = evalCfg(bearSteps, cfg);
      assert.ok(fullStats.score > 1_020_000_000_000n, `${label} full score ${fullStats.score} <= 1.02 BTC`);
      assert.ok(h2Stats.score > 1_020_000_000_000n, `${label} H2 score ${h2Stats.score} <= 1.02 BTC`);
      if (fullStats.score !== baseFull || h1Stats.score !== baseH1 || bearStats.score !== baseBear) {
        activeCount++;
      }
    }
    assert.ok(activeCount >= 20, `expected >= 20/22 active perturbations, got ${activeCount}`);
  });

  it('controls drawdown on synthetic inverted bear and reversed-time windows', () => {
    const bearSteps = allSteps.map((step) =>
      step.map((cd) => {
        const base = allSteps[0]!.find((x) => x.asset === cd.asset)!.open;
        const inv = (p: bigint): bigint => (base * base) / p;
        const o = inv(cd.open);
        const c = inv(cd.close);
        return { ...cd, open: o, close: c, high: o > c ? o : c, low: o < c ? o : c };
      }),
    );
    const revSteps = [...allSteps].reverse().map((step, k) =>
      step.map((cd) => ({
        ...cd,
        t: allSteps[0]![0]!.t + k * STEP_MS,
        open: cd.close,
        close: cd.open,
      })),
    );
    const bearStats = runSubprocessOnSteps(bearSteps).stats;
    const revStats = runSubprocessOnSteps(revSteps).stats;
    assert.equal(bearStats.rejected, 0);
    assert.equal(revStats.rejected, 0);
    assert.ok(bearStats.score > 940_000_000_000n, `bear score too low: ${bearStats.score}`);
    assert.ok(revStats.score > 940_000_000_000n, `reversed score too low: ${revStats.score}`);
  });

  it('maintains 0-pBTC LedgerMirror vs LedgerEngine parity across all 288 practice steps and avoids insufficient_btc on step-252 RAY gap', () => {
    const checkParity = (steps: ParsedCandle[][]) => {
      const bot = new TradingBot(DEFAULT_CONFIG);
      let btc = START_PBTC;
      const qty = new Map<string, bigint>(UNIVERSE.map((a) => [a, 0n]));
      const lat = new Map<string, bigint>();
      let pend: Array<{ asset: string; side: 'buy' | 'sell'; amount: bigint }> = [];
      let rejInsufficient = 0;
      const eq = (): bigint => {
        let e = btc;
        for (const [a, q] of qty) if (q > 0n) e += value(q, lat.get(a)!);
        return e;
      };
      const last = steps.length - 1;
      steps.forEach((step, k) => {
        const opens = new Map(step.map((c) => [c.asset, c.open]));
        for (const p of pend) {
          const op = opens.get(p.asset);
          if (op === undefined) continue;
          if (p.side === 'buy') {
            const q = (afterFee(p.amount) * QTY_PER_UNIT) / op;
            if (q > 0n) {
              btc -= p.amount;
              qty.set(p.asset, qty.get(p.asset)! + q);
            }
          } else {
            btc += afterFee(value(p.amount, op));
            qty.set(p.asset, qty.get(p.asset)! - p.amount);
          }
        }
        pend = [];
        for (const c of step) {
          lat.set(c.asset, c.close);
          const d = bot.decide(c);
          if (d.action === 'hold' || k === last) continue;
          const want = (eq() * BigInt(d.pct)) / 100n;
          if (d.action === 'buy') {
            const w = pend.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
            if (want > btc - w) {
              rejInsufficient++;
              continue;
            }
            pend.push({ asset: c.asset, side: 'buy', amount: want });
          } else {
            const s = pend.reduce((acc, p) => (p.side === 'sell' && p.asset === c.asset ? acc + p.amount : acc), 0n);
            const left = qty.get(c.asset)! - s;
            const q = (want * QTY_PER_UNIT) / c.close;
            if (left > 0n && q > 0n) pend.push({ asset: c.asset, side: 'sell', amount: q >= left ? left : q });
          }
        }
        assert.equal(bot.mirror.btc, btc, `step ${k} btc drift`);
        for (const a of UNIVERSE) {
          assert.equal(bot.mirror.qty.get(a) ?? 0n, qty.get(a) ?? 0n, `step ${k} ${a} qty drift`);
        }
      });
      return rejInsufficient;
    };

    assert.equal(checkParity(allSteps), 0);
    const gap252 = allSteps.map((s, k) => (k === 252 ? s.filter((c) => c.asset !== 'RAY') : s));
    assert.equal(checkParity(gap252), 0, 'must have zero insufficient_btc rejections when RAY gaps at step 252');
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAIN_TS = path.resolve(import.meta.dirname, '..', 'main.ts');
const STEP_MS = 900_000;
const T0 = 1_796_084_100_000;

function runBotSubprocess(stdinText: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [MAIN_TS], {
    input: stdinText,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function validDecision(line: string): boolean {
  const obj = JSON.parse(line) as Record<string, unknown>;
  if (obj.action === 'hold') return Object.keys(obj).length === 1;
  if (obj.action === 'buy' || obj.action === 'sell') {
    return (
      Object.keys(obj).length === 2 &&
      typeof obj.pct === 'number' &&
      Number.isInteger(obj.pct) &&
      obj.pct >= 20 &&
      obj.pct <= 100
    );
  }
  return false;
}

function buildSyntheticStream(steps: number, skipAssetAtStep?: { step: number; asset: string }): string {
  const lines: string[] = [];
  const base: Record<string, bigint> = {
    ETH: 28_000_000_000n,
    SOL: 1_200_000_000n,
    RAY: 22_000_000n,
  };
  for (let k = 0; k < steps; k++) {
    const t = T0 + k * STEP_MS;
    for (const asset of ['ETH', 'SOL', 'RAY']) {
      if (skipAssetAtStep && skipAssetAtStep.step === k && skipAssetAtStep.asset === asset) continue;
      // Ramp up after step 25 so the bot actually triggers buys and sells
      const mult = k < 25 ? 10000n : 10000n + BigInt((k - 24) * 35);
      const o = (base[asset]! * mult) / 10000n;
      const c = (o * 10015n) / 10000n;
      lines.push(
        JSON.stringify({
          asset,
          t,
          open: o.toString(),
          high: c.toString(),
          low: o.toString(),
          close: c.toString(),
          volume: '0',
        }),
      );
    }
  }
  return lines.join('\n') + '\n';
}

describe('protocol lockstep, malformed handling, and determinism', () => {
  it('answers malformed lines with hold in 1-for-1 lockstep and empty stderr', () => {
    const malformed = [
      '',
      'not json',
      '{}',
      '[]',
      '{"asset":"ETH","t":1796084100000,"open":"100","close":"100"}',
      '{"asset":"ETH","t":1796084100000,"open":"0","high":"100","low":"0","close":"100","volume":"0"}',
      '{"asset":"ETH","t":-1,"open":"100","high":"100","low":"100","close":"100","volume":"0"}',
      '{"asset":"BTC","t":1796084100000,"open":"100","high":"100","low":"100","close":"100","volume":"0"}',
      '{"asset":"ETH","t":1796084100000,"open":"100","high":"100","low":"100","close":"100","volume":"0","extra":1}',
    ];
    const valid = JSON.stringify({
      asset: 'ETH',
      t: T0,
      open: '28000000000',
      high: '28100000000',
      low: '27900000000',
      close: '28050000000',
      volume: '0',
    });
    const validLowZero = JSON.stringify({
      asset: 'RAY',
      t: T0,
      open: '22000000',
      high: '23000000',
      low: '0',
      close: '22500000',
      volume: '0',
    });
    const validHuge = JSON.stringify({
      asset: 'SOL',
      t: T0,
      open: '99999999999999999999',
      high: '99999999999999999999',
      low: '99999999999999999999',
      close: '99999999999999999999',
      volume: '0',
    });
    const unknownAsset = JSON.stringify({
      asset: 'DOGE',
      t: T0,
      open: '100',
      high: '100',
      low: '100',
      close: '100',
      volume: '0',
    });
    // Include duplicate ETH line and out-of-order timestamp
    const outOfOrder = JSON.stringify({
      asset: 'ETH',
      t: T0 - STEP_MS,
      open: '28000000000',
      high: '28100000000',
      low: '27900000000',
      close: '28050000000',
      volume: '0',
    });
    const input =
      [...malformed.slice(0, 4), valid, valid, outOfOrder, validHuge, validLowZero, unknownAsset, ...malformed.slice(4), valid].join('\n') +
      '\n';
    const res = runBotSubprocess(input);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    const outLines = res.stdout.trimEnd().split('\n');
    assert.equal(outLines.length, malformed.length + 7);
    for (let i = 0; i < outLines.length; i++) {
      assert.ok(validDecision(outLines[i]!), `invalid decision line ${i}: ${outLines[i]}`);
    }
    // Every malformed / duplicate / out-of-order line must answer hold
    for (const idx of [0, 1, 2, 3, 5, 6, 10, 11, 12, 13, 14, 15]) {
      assert.equal(outLines[idx], '{"action":"hold"}', `expected hold at line ${idx}`);
    }
  });

  it('handles empty stdin (0 bytes) and unterminated final line cleanly', () => {
    const emptyRes = runBotSubprocess('');
    assert.equal(emptyRes.status, 0);
    assert.equal(emptyRes.stdout, '');
    assert.equal(emptyRes.stderr, '');

    const noNewline = JSON.stringify({
      asset: 'ETH',
      t: T0,
      open: '28000000000',
      high: '28100000000',
      low: '27900000000',
      close: '28050000000',
      volume: '0',
    });
    const unterminatedRes = runBotSubprocess(noNewline);
    assert.equal(unterminatedRes.status, 0);
    assert.equal(unterminatedRes.stderr, '');
    assert.equal(unterminatedRes.stdout, '{"action":"hold"}\n');
  });

  it('handles missing candle gaps and EOF cleanly without crash', () => {
    const stream = buildSyntheticStream(45, { step: 30, asset: 'RAY' });
    const inLines = stream.trimEnd().split('\n');
    const res = runBotSubprocess(stream);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    const outLines = res.stdout.trimEnd().split('\n');
    assert.equal(outLines.length, inLines.length);
    for (const line of outLines) {
      assert.ok(validDecision(line), `bad line: ${line}`);
    }
  });

  it('is byte-identical across repeated subprocess runs', () => {
    const stream = buildSyntheticStream(60);
    const run1 = runBotSubprocess(stream);
    const run2 = runBotSubprocess(stream);
    assert.equal(run1.status, 0);
    assert.equal(run2.status, 0);
    assert.equal(run1.stderr, '');
    assert.equal(run2.stderr, '');
    assert.equal(run1.stdout, run2.stdout);
  });

  it('contains no forbidden nondeterministic, clock, or network APIs', () => {
    const src = fs.readFileSync(path.resolve(MAIN_TS), 'utf8');
    const forbidden = [
      /Math\.random/,
      /\bDate\b/,
      /performance\.now/,
      /\bfetch\s*\(/,
      /node:http/,
      /node:https/,
      /node:net/,
      /node:dgram/,
      /node:dns/,
      /node:child_process/,
    ];
    for (const pat of forbidden) {
      assert.ok(!pat.test(src), `main.ts must not match ${pat}`);
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  START_PBTC,
  QTY_PER_UNIT,
  STEP_MS,
  isqrt,
  value,
  afterFee,
  parseCandleLine,
  LedgerMirror,
  type ParsedCandle,
  type Decision,
} from '../main.ts';

describe('integer math primitives', () => {
  it('computes exact floored integer square root', () => {
    assert.equal(isqrt(0n), 0n);
    assert.equal(isqrt(1n), 1n);
    assert.equal(isqrt(2n), 1n);
    assert.equal(isqrt(3n), 1n);
    assert.equal(isqrt(4n), 2n);
    assert.equal(isqrt(99n), 9n);
    assert.equal(isqrt(100n), 10n);
    assert.equal(isqrt(10n ** 24n), 10n ** 12n);
    assert.equal(isqrt(10n ** 24n - 1n), 10n ** 12n - 1n);
  });

  it('computes exact floored value and afterFee', () => {
    assert.equal(value(QTY_PER_UNIT, 25_000_000_000n), 25_000_000_000n);
    assert.equal(value(QTY_PER_UNIT / 2n, 3n), 1n); // floor(1.5) = 1
    assert.equal(afterFee(10_000n), 9_970n);
    assert.equal(afterFee(9_999n), 9_969n); // floor(9999 * 9970 / 10000) = 9969
    assert.equal(afterFee(START_PBTC), 997_000_000_000n);
  });
});

describe('parseCandleLine', () => {
  it('parses a valid candle line into BigInt prices', () => {
    const line =
      '{"asset":"ETH","t":1796084100000,"open":"28000000000","high":"28500000000","low":"27900000000","close":"28200000000","volume":"0"}';
    const c = parseCandleLine(line);
    assert.ok(c !== null);
    assert.equal(c.asset, 'ETH');
    assert.equal(c.t, 1796084100000);
    assert.equal(c.open, 28_000_000_000n);
    assert.equal(c.high, 28_500_000_000n);
    assert.equal(c.low, 27_900_000_000n);
    assert.equal(c.close, 28_200_000_000n);
  });

  it('rejects malformed, missing-key, zero-price, leading-zero, or non-safe-int lines', () => {
    assert.equal(parseCandleLine(''), null);
    assert.equal(parseCandleLine('not json'), null);
    assert.equal(parseCandleLine('[]'), null);
    assert.equal(parseCandleLine('null'), null);
    // Missing high/low/volume
    assert.equal(
      parseCandleLine('{"asset":"ETH","t":900000,"open":"100","close":"100"}'),
      null,
    );
    // Zero price
    assert.equal(
      parseCandleLine(
        '{"asset":"ETH","t":900000,"open":"0","high":"100","low":"0","close":"100","volume":"0"}',
      ),
      null,
    );
    // Leading zero
    assert.equal(
      parseCandleLine(
        '{"asset":"ETH","t":900000,"open":"0100","high":"100","low":"100","close":"100","volume":"0"}',
      ),
      null,
    );
    // Negative t
    assert.equal(
      parseCandleLine(
        '{"asset":"ETH","t":-900000,"open":"100","high":"100","low":"100","close":"100","volume":"0"}',
      ),
      null,
    );
    // Float t
    assert.equal(
      parseCandleLine(
        '{"asset":"ETH","t":900000.5,"open":"100","high":"100","low":"100","close":"100","volume":"0"}',
      ),
      null,
    );
    // Extra key (additionalProperties: false)
    assert.equal(
      parseCandleLine(
        '{"asset":"ETH","t":900000,"open":"100","high":"100","low":"100","close":"100","volume":"0","extra":1}',
      ),
      null,
    );
    // Forbidden asset "BTC" or lowercase
    assert.equal(
      parseCandleLine(
        '{"asset":"BTC","t":900000,"open":"100","high":"100","low":"100","close":"100","volume":"0"}',
      ),
      null,
    );
    assert.equal(
      parseCandleLine(
        '{"asset":"eth","t":900000,"open":"100","high":"100","low":"100","close":"100","volume":"0"}',
      ),
      null,
    );
  });

  it('accepts valid low:"0" candles per protocol.schema.json', () => {
    const c = parseCandleLine(
      '{"asset":"RAY","t":900000,"open":"100","high":"120","low":"0","close":"110","volume":"0"}',
    );
    assert.ok(c !== null);
    assert.equal(c.low, 0n);
    assert.equal(c.open, 100n);
  });
});

function mkCandle(asset: string, step: number, o: bigint, c: bigint): ParsedCandle {
  return {
    asset,
    t: 1_796_084_100_000 + step * STEP_MS,
    open: o,
    high: o > c ? o : c,
    low: o < c ? o : c,
    close: c,
  };
}

/** Independent reference LedgerEngine implementing RULES.txt exactly for parity tests. */
class ReferenceLedger {
  btc = START_PBTC;
  qty = new Map<string, bigint>([
    ['ETH', 0n],
    ['SOL', 0n],
    ['RAY', 0n],
  ]);
  latest = new Map<string, bigint>();
  pending: Array<{ asset: string; side: 'buy' | 'sell'; amount: bigint }> = [];

  equity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) {
      if (q > 0n) e += value(q, this.latest.get(a)!);
    }
    return e;
  }

  fillStep(step: ParsedCandle[]): void {
    const opens = new Map(step.map((c) => [c.asset, c.open]));
    for (const p of this.pending) {
      const open = opens.get(p.asset);
      if (open === undefined) continue;
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
        if (q === 0n) continue;
        this.btc -= p.amount;
        this.qty.set(p.asset, this.qty.get(p.asset)! + q);
      } else {
        const gross = value(p.amount, open);
        this.btc += afterFee(gross);
        this.qty.set(p.asset, this.qty.get(p.asset)! - p.amount);
      }
    }
    this.pending = [];
  }

  applyDecision(c: ParsedCandle, d: Decision): void {
    this.latest.set(c.asset, c.close);
    if (d.action === 'hold') return;
    const want = (this.equity() * BigInt(d.pct)) / 100n;
    if (d.action === 'buy') {
      const waiting = this.pending.reduce(
        (s, p) => (p.side === 'buy' ? s + p.amount : s),
        0n,
      );
      if (want > this.btc - waiting) return;
      this.pending.push({ asset: c.asset, side: 'buy', amount: want });
    } else {
      const selling = this.pending.reduce(
        (s, p) => (p.side === 'sell' && p.asset === c.asset ? s + p.amount : s),
        0n,
      );
      const left = this.qty.get(c.asset)! - selling;
      if (left <= 0n) return;
      const q = (want * QTY_PER_UNIT) / c.close;
      if (q === 0n) return;
      this.pending.push({
        asset: c.asset,
        side: 'sell',
        amount: q >= left ? left : q,
      });
    }
  }
}

describe('LedgerMirror exact accounting', () => {
  it('starts with 1 BTC, zero holdings, zero trades', () => {
    const m = new LedgerMirror();
    assert.equal(m.btc, START_PBTC);
    assert.equal(m.totalTrades, 0);
    assert.equal(m.effectiveState().equity, START_PBTC);
  });

  it('fills buy and sell at next candle open with exact 0.3% fee and dust clamp', () => {
    const m = new LedgerMirror();
    // Step 0: buy 50% ETH at close 10_000_000_000
    const c0 = mkCandle('ETH', 0, 10_000_000_000n, 10_000_000_000n);
    m.onCandle(c0);
    const d0 = m.recordDecision('ETH', c0.close, { action: 'buy', pct: 50 });
    assert.deepEqual(d0, { action: 'buy', pct: 50 });

    // Step 1: fills at open 10_000_000_000
    const c1 = mkCandle('ETH', 1, 10_000_000_000n, 10_000_000_000n);
    m.onCandle(c1);
    const expectedSpend = 500_000_000_000n;
    const expectedQty = (afterFee(expectedSpend) * QTY_PER_UNIT) / c1.open;
    assert.equal(m.btc, START_PBTC - expectedSpend);
    assert.equal(m.qty.get('ETH'), expectedQty);
    assert.equal(m.totalTrades, 1);

    // Price drops so ETH is < 10% of portfolio, then sell 20% -> should sell whole dust position!
    const c2 = mkCandle('ETH', 2, 1_000_000_000n, 1_000_000_000n);
    m.onCandle(c2);
    const d2 = m.recordDecision('ETH', c2.close, { action: 'sell', pct: 20 });
    assert.deepEqual(d2, { action: 'sell', pct: 20 });

    const c3 = mkCandle('ETH', 3, 1_000_000_000n, 1_000_000_000n);
    m.onCandle(c3);
    assert.equal(m.qty.get('ETH'), 0n);
    assert.equal(m.totalTrades, 2);
    const expectedProceeds = afterFee(value(expectedQty, c3.open));
    assert.equal(m.btc, START_PBTC - expectedSpend + expectedProceeds);
  });

  it('expires pending order as no_candle when next step lacks the asset candle', () => {
    const m = new LedgerMirror();
    const eth0 = mkCandle('ETH', 0, 10_000_000_000n, 10_000_000_000n);
    m.onCandle(eth0);
    assert.deepEqual(
      m.recordDecision('ETH', eth0.close, { action: 'buy', pct: 40 }),
      { action: 'buy', pct: 40 },
    );

    // Step 1 only has SOL (ETH missing!)
    const sol1 = mkCandle('SOL', 1, 1_000_000_000n, 1_000_000_000n);
    m.onCandle(sol1);
    // Step 2 has ETH again -> step 0 order must NOT fill at step 2!
    const eth2 = mkCandle('ETH', 2, 10_000_000_000n, 10_000_000_000n);
    m.onCandle(eth2);
    assert.equal(m.btc, START_PBTC);
    assert.equal(m.qty.get('ETH'), 0n);
    assert.equal(m.totalTrades, 0);
  });

  it('rejects locally when spend exceeds available BTC or same-step sell proceeds are un-settled', () => {
    const m = new LedgerMirror();
    const eth0 = mkCandle('ETH', 0, 10_000_000_000n, 10_000_000_000n);
    m.onCandle(eth0);
    assert.deepEqual(
      m.recordDecision('ETH', eth0.close, { action: 'buy', pct: 60 }),
      { action: 'buy', pct: 60 },
    );
    const sol0 = mkCandle('SOL', 0, 1_000_000_000n, 1_000_000_000n);
    m.onCandle(sol0);
    // 50% > remaining 40% available BTC -> must be coerced to hold
    assert.deepEqual(
      m.recordDecision('SOL', sol0.close, { action: 'buy', pct: 50 }),
      { action: 'hold' },
    );
    // 40% fits -> accepted
    assert.deepEqual(
      m.recordDecision('SOL', sol0.close, { action: 'buy', pct: 40 }),
      { action: 'buy', pct: 40 },
    );
  });

  it('maintains 0 pBTC parity with ReferenceLedger across multi-asset fills and gaps', () => {
    const mirror = new LedgerMirror();
    const ref = new ReferenceLedger();

    const plan: Array<{ step: number; asset: string; o: bigint; c: bigint; d: Decision }> = [
      { step: 0, asset: 'ETH', o: 28_000_000_000n, c: 28_100_000_000n, d: { action: 'buy', pct: 35 } },
      { step: 0, asset: 'SOL', o: 1_200_000_000n, c: 1_210_000_000n, d: { action: 'buy', pct: 30 } },
      { step: 0, asset: 'RAY', o: 22_000_000n, c: 22_500_000n, d: { action: 'hold' } },

      { step: 1, asset: 'ETH', o: 28_200_000_000n, c: 28_300_000_000n, d: { action: 'hold' } },
      { step: 1, asset: 'SOL', o: 1_215_000_000n, c: 1_225_000_000n, d: { action: 'sell', pct: 20 } },
      { step: 1, asset: 'RAY', o: 22_600_000n, c: 23_000_000n, d: { action: 'buy', pct: 25 } },

      { step: 2, asset: 'ETH', o: 28_350_000_000n, c: 28_500_000_000n, d: { action: 'sell', pct: 100 } },
      { step: 2, asset: 'SOL', o: 1_230_000_000n, c: 1_220_000_000n, d: { action: 'sell', pct: 100 } },
      // RAY missing at step 2 -> step 1 RAY buy must expire as no_candle!

      { step: 3, asset: 'ETH', o: 28_400_000_000n, c: 28_600_000_000n, d: { action: 'hold' } },
      { step: 3, asset: 'SOL', o: 1_225_000_000n, c: 1_240_000_000n, d: { action: 'hold' } },
      { step: 3, asset: 'RAY', o: 23_100_000n, c: 23_200_000n, d: { action: 'buy', pct: 30 } },

      { step: 4, asset: 'ETH', o: 28_650_000_000n, c: 28_700_000_000n, d: { action: 'buy', pct: 40 } },
      { step: 4, asset: 'SOL', o: 1_245_000_000n, c: 1_250_000_000n, d: { action: 'hold' } },
      { step: 4, asset: 'RAY', o: 23_300_000n, c: 23_400_000n, d: { action: 'sell', pct: 100 } },

      { step: 5, asset: 'ETH', o: 28_700_000_000n, c: 28_800_000_000n, d: { action: 'hold' } },
      { step: 5, asset: 'SOL', o: 1_250_000_000n, c: 1_255_000_000n, d: { action: 'hold' } },
      { step: 5, asset: 'RAY', o: 23_400_000n, c: 23_500_000n, d: { action: 'hold' } },
    ];

    const byStep = new Map<number, typeof plan>();
    for (const row of plan) {
      if (!byStep.has(row.step)) byStep.set(row.step, []);
      byStep.get(row.step)!.push(row);
    }

    for (const [stepIdx, rows] of byStep) {
      const candles = rows.map((r) => mkCandle(r.asset, r.step, r.o, r.c));
      ref.fillStep(candles);
      for (let i = 0; i < rows.length; i++) {
        const c = candles[i]!;
        const d = rows[i]!.d;
        mirror.onCandle(c);
        // On the very first line of step, provisional unseen fills may exist; verify exact state by step end
        const actualD = mirror.recordDecision(c.asset, c.close, d);
        assert.deepEqual(actualD, d, `step ${stepIdx} ${c.asset} decision mismatch`);
        ref.applyDecision(c, actualD);
      }
      assert.equal(mirror.btc, ref.btc, `step ${stepIdx} btc mismatch`);
      for (const a of ['ETH', 'SOL', 'RAY']) {
        assert.equal(
          mirror.qty.get(a) ?? 0n,
          ref.qty.get(a) ?? 0n,
          `step ${stepIdx} ${a} qty mismatch`,
        );
      }
      assert.equal(mirror.settledEquity(), ref.equity(), `step ${stepIdx} equity mismatch`);
      if (stepIdx !== 2) {
        assert.equal(mirror.effectiveState().equity, ref.equity(), `step ${stepIdx} effective equity mismatch`);
      }
    }
  });

  it('expires earlier-universe missed candle immediately when later asset arrives at step k', () => {
    const m = new LedgerMirror();
    const eth0 = mkCandle('ETH', 0, 10_000_000_000n, 10_000_000_000n);
    m.onCandle(eth0);
    assert.deepEqual(m.recordDecision('ETH', eth0.close, { action: 'buy', pct: 40 }), { action: 'buy', pct: 40 });
    // Step 1: ETH missing, SOL arrives -> ETH pendingPrev must be expired immediately so SOL sees full 1 BTC availBtc
    const sol1 = mkCandle('SOL', 1, 1_000_000_000n, 1_000_000_000n);
    m.onCandle(sol1);
    assert.equal(m.effectiveState().availBtc, START_PBTC);
    assert.equal(m.effectiveState().equity, START_PBTC);
  });

  it('does not spend unseen sell proceeds when the sold asset gaps (no_candle) at step k', () => {
    const m = new LedgerMirror();
    const ref = new ReferenceLedger();
    const ray0 = mkCandle('RAY', 0, 20_000_000n, 20_000_000n);
    m.onCandle(ray0);
    const dBuy = m.recordDecision('RAY', ray0.close, { action: 'buy', pct: 80 });
    assert.equal(dBuy.action, 'buy');
    ref.applyDecision(ray0, dBuy);

    const ray1 = mkCandle('RAY', 1, 20_000_000n, 20_000_000n);
    ref.fillStep([ray1]);
    m.onCandle(ray1);
    const dSell = m.recordDecision('RAY', ray1.close, { action: 'sell', pct: 100 });
    assert.equal(dSell.action, 'sell');
    ref.applyDecision(ray1, dSell);

    // Step 2: RAY missing! ETH arrives first and tries buy 50% (only 0.20 BTC is actually settled!)
    const eth2 = mkCandle('ETH', 2, 28_000_000_000n, 28_000_000_000n);
    ref.fillStep([eth2]);
    m.onCandle(eth2);
    const dEth2 = m.recordDecision('ETH', eth2.close, { action: 'buy', pct: 50 });
    assert.deepEqual(dEth2, { action: 'hold' }, 'must not spend un-settled RAY sell proceeds');
  });

  it('reserves equity-inflation margin when an unseen buy opens lower at step k', () => {
    const m = new LedgerMirror();
    const ref = new ReferenceLedger();
    const sol0 = mkCandle('SOL', 0, 1_000_000_000n, 1_000_000_000n);
    m.onCandle(sol0);
    const dSol = m.recordDecision('SOL', sol0.close, { action: 'buy', pct: 50 });
    ref.applyDecision(sol0, dSol);

    // Step 1: ETH arrives first while SOL opens -1% lower (990_000_000 vs 1_000_000_000)
    const eth1 = mkCandle('ETH', 1, 28_000_000_000n, 28_000_000_000n);
    const sol1 = mkCandle('SOL', 1, 990_000_000n, 990_000_000n);
    ref.fillStep([eth1, sol1]);
    m.onCandle(eth1);
    // Unseen SOL buy inflated ref.equity() above 1 BTC; mirror must reject buy 50 (only ~45% safe)
    const dEth = m.recordDecision('ETH', eth1.close, { action: 'buy', pct: 50 });
    assert.deepEqual(dEth, { action: 'hold' }, 'must reserve safety margin against unseen buy open drop');
  });

  it('tracks stepIdx accurately over multi-step BTC gaps, rejects zero_qty buys, and records fillPrice', () => {
    const m = new LedgerMirror();
    const eth0 = mkCandle('ETH', 0, 10_000_000_000n, 10_000_000_000n);
    m.onCandle(eth0);
    m.recordDecision('ETH', eth0.close, { action: 'buy', pct: 40 });
    const eth1 = mkCandle('ETH', 1, 10_500_000_000n, 10_600_000_000n);
    m.onCandle(eth1);
    assert.equal(m.fillPrice.get('ETH'), 10_500_000_000n);

    // Jump 3 steps (BTC missing steps 2 and 3)
    const eth4 = mkCandle('ETH', 4, 10_600_000_000n, 10_700_000_000n);
    m.onCandle(eth4);
    assert.equal(m.stepIdx, 4);

    // zero_qty buy when price > afterFee(want) * 10^12
    const mTiny = new LedgerMirror();
    const huge = mkCandle('RAY', 0, 99_999_999_999_999_999_999n, 99_999_999_999_999_999_999n);
    // Spend 20% = 0.2 BTC = 2e11; 2e11 * 0.997 * 1e12 / 1e20 = 1.994e3 -> let's test when btc drops tiny or price huge
    mTiny.btc = 100n;
    mTiny.onCandle(huge);
    assert.deepEqual(mTiny.recordDecision('RAY', huge.close, { action: 'buy', pct: 20 }), { action: 'hold' });
  });
});

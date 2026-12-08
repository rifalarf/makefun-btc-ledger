# Strategy: Adaptive Momentum + Mean-Reversion Dip Hybrid with Exact Ledger Mirror & Risk Shield

## Overview

`main.ts` implements an adaptive, pure-integer (`BigInt`) dual-leg trading engine built for the `btc-ledger/v1` objective: maximizing `floor(F × (1 - D))` pBTC, where `F` is final BTC and `D` is worst equity drawdown. Every round-trip pays at least `0.6%` in fees (`0.3%` buy + `0.3%` sell) plus a 1-candle (`15 min`) fill lag, and drawdown enters the score multiplicatively. To participate effectively in both choppy ranges and broad breakouts without chasing isolated spikes or over-trading, the bot combines:
1. A rebound-confirmed **Dip leg** that accumulates mean-reverting pullbacks in choppy/dip regimes and hands off into trend mode if a broad rally ignites.
2. A breadth-confirmed **Momentum leg** that deploys into multi-asset breakouts and locks in parabolic exhaustion.
3. An **Exact Ledger Mirror** and **3-Layer Risk Shield** to prevent rejected orders (`insufficient_btc`, `no_position`, `zero_qty`) and bound worst drawdown.

## 1. Exact Ledger Mirror (`LedgerMirror`)

The bot maintains an exact `BigInt` replica of the grader's accounting state:
- Tracks settled `btc` (in pBTC, `10^-12` BTC), per-asset `qty` (in `10^-12` units), `latestClose`, and actual fill `open` price (`fillPrice`).
- Models the 1-step fill delay (`t -> t + 15 min` at next candle `open`, `0.3%` fee via `floor(x * 9970 / 10000)`), expiring orders as `no_candle` whenever an asset skips a step (both cross-step gaps and earlier-universe missed candles within a step) and advancing `stepIdx` accurately across multi-step BTC gaps.
- Handles cross-asset step-start fills conservatively: unseen `pendingPrev` sell proceeds are **never** credited to `availBtc` until the sold asset's candle arrives (preventing phantom-BTC `insufficient_btc` if the sold asset gaps), and when an unseen `pendingPrev` buy exists, a `5%` (`equity / 20`) equity-inflation margin is reserved against a lower open price. Pending orders decided during a step are reconciled to the exact pBTC at step end using the decision-time `latestClose` snapshot.
- Rejects locally any order that would hit `insufficient_btc`, `no_position`, or `zero_qty`, preventing wasted/rejected orders when prices and balances are valid and avoiding cross-asset over-allocation. (An order placed on step `k` whose asset happens to have no candle on step `k+1` is inherently unknowable ahead of time and expires cleanly as `no_candle`.)

## 2. Dual-Leg Entry Engine (Momentum + Rebound-Confirmed Dip)

After a `24`-candle (`6`-hour) warmup:
- **Multi-horizon risk-adjusted Z-momentum (`smZ`)**: computes `6`-bar (`1.5h`), `12`-bar (`3h`), and `24`-bar (`6h`) returns normalized by realized 1-bar RMS volatility `sig` (over `24` bars, floored at `1500 ppm` = `0.15%`), combined as `(3*z1 + 4*z2 + 3*z3) / 10` and smoothed via integer EMA (`smZ = (4*prev + 6*zts) / 10`).
- **Broad Momentum Leg**: requires market breadth (`>= 2` of `{ETH, SOL, RAY}` with `smZ >= 1.10σ`) and `smZ >= 1.10σ` on the candidate asset. Isolated single-asset spikes are ignored so the momentum leg stays out of false chop breakouts.
- **Rebound-Confirmed Dip Leg**: triggers when an asset's `18`-bar (`4.5h`) return falls `<= -1.60%` (`-16,000 ppm`) and prints a positive stabilization bar (`r1bar > 0`), avoiding catching falling knives in straight-line crashes.
- **Dip-to-Momentum Hand-off**: if a held dip position transitions into a broad rally (`broad && smZ >= 1.10σ`), its mode upgrades to momentum so winners are not exited prematurely by short-term dip targets.

## 3. Pure-BigInt Inverse-Volatility Risk-Parity Sizing

- All sizing calculations use pure `BigInt` floor arithmetic (converting `Number(pctBig)` only for the final `20..100` integer `pct` field): `assetCap = clamp(2200 * 100 / sig, 20, 55)`, clamped to `20%` whenever portfolio drawdown reaches half the circuit-breaker limit (`1.2%`).
- Individual buy orders are bounded to `20–50%` of total holdings (`E`), total portfolio exposure is capped at `95%`, and all orders respect the `20%` minimum trade rule.

## 4. Three-Layer Risk Shield & Profit-Lock Exits

1. **Portfolio Drawdown Circuit Breaker**: if live portfolio drawdown from `eqPeak` reaches `2.4%` (`24,000 ppm`), all held positions are sold immediately (`sell 100`) and new entries are halted for the remainder of the 72-hour window so a severe crash cannot compound `worst drawdown` (`D`).
2. **Per-Asset Shock Exit & Volatility-Scaled Trailing Stop**: exits immediately with an `8`-step (`2`-hour) per-asset cooldown if a single candle drops `max(1.5%, 4.0 * sig)` or if a position held `>= 8` steps pulls back `max(2.2%, 6.5 * sig)` from its post-entry peak (`posHigh`).
3. **Mode-Specific Profit & Trend Exits**:
   - **Momentum trend breakdown**: after `minHold = 8` steps, exits if `smZ <= -0.35σ`.
   - **Parabolic blow-off profit-lock**: after `minHold = 8` steps, if a momentum position hits extreme extension (`smZ >= 2.00σ`) and prints a red candle (`r1bar < 0`), locks profit immediately (`sell 100`) with an `8`-step per-asset cooldown and frees capital for rotation.
   - **Dip non-broad take-profit & timeout**: in non-broad regimes after `>= 4` steps, takes profit at `>= +1.80%` above fill `open` on stall (`r1bar <= 0`), or exits after `32` steps (`8` hours) if momentum has not turned positive (`smZ < 1.10σ` and `r1bar <= 0`).

## 5. Protocol Hardening, Determinism & Runtime Guarantees

- Single-file erasable TypeScript (`main.ts`) running directly on Node 22 with standard library only (`node:fs`, `node:url`).
- Strict `protocol.schema.json` validation: requires exactly the 7 expected keys, `asset` matching `^(?!BTC$)[A-Z0-9]{1,20}$`, positive `open`/`close`, non-negative `high`/`low` (allowing `"0"` per schema), `volume === "0"`, and safe non-negative integer `t`. Out-of-order timestamps or duplicate same-step lines answer `{"action":"hold"}` without mutating state.
- Zero floating-point arithmetic on prices, balances, signals, or sizing; zero `Math.random`, zero `Date`/clock calls, zero network calls.
- Strict `\n`-delimited UTF-8 lockstep I/O answering every line (including malformed input) with one valid JSON decision before reading the next.

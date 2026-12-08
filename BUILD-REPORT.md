# BTC Ledger Build & Validation Report

## 1. Authoritative Local Grading (`makefun grade-local`)

`makefun grade-local --driver docker` reported `spawnSync docker ENOENT` (Docker is not installed on this machine). Authoritative replay and scoring were run via `node <kit>/cli/makefun.mjs grade-local --driver process --worktree --json` on `dataset btc-ledger-01-dev` (288 steps of 15 min, 864 lines, Dec 1–4 2026).

| Entry | Score (`score_pbtc`) | Final BTC (`final_pbtc`) | Worst DD (`ppm`) | Trades | Rejected | Fees (`pBTC`) | Compliant |
|---|---:|---:|---:|---:|---:|---:|---|
| `baselines/hold` | `1000000000000` (1.0000 BTC) | `1000000000000` | `0` (0.00%) | `0` | `0` | `0` | `false` |
| `baselines/momentum` | `620892344722` (0.6209 BTC) | `787967223127` (0.7880 BTC) | `212032` (21.20%) | `440` | `3` | `232407921365` | `true` |
| Turn 1 (`main.ts` v1) | `1030395984813` (1.0304 BTC) | `1048920959468` (1.0489 BTC) | `17660` (1.77%) | `6` | `0` | `7394853633` | `true` |
| Round 2 (`V6 Hybrid`) | `1088775518690` (1.0888 BTC) | `1108109917054` (1.1081 BTC) | `17448` (1.74%) | `12` | `0` | `20250523466` | `true` |
| **Round 3 (Reviewed Final)** | **`1090819491170` (1.0908 BTC)** | **`1110174729719` (1.1102 BTC)** | **`17434` (1.74%)** | **`12`** | **`0`** | **`20229894769`** | **`true`** |

Per-asset breakdown for Round 3 Final (`grade-local`):
- `ETH`: `1` trade, `3135613895` pBTC fees
- `SOL`: `3` trades, `5360004318` pBTC fees
- `RAY`: `8` trades, `11734276556` pBTC fees
- `l1.reproduced`: `true`, `valid`: `true`, `constraints.compliant`: `true`

---

## 2. Round 2 Tek-Tok Findings (5 Challenges Investigated)

1. **Dead Parameters Removed**: Turn 1 gate instrumentation over `792` post-warmup lines measured sole-binding counts `{ smZ: 10, er2: 3, zts: 0, r2: 0, r3: 0, r1: 0, zcsOrBroad: 0 }`. Five redundant gates were removed and replaced with a single momentum threshold (`broad && smZ >= momZ`).
2. **H1 Chop Loss Eliminated (`0.9902 -> 1.0087`)**: Turn 1's 2 H1 trades (`step 124 BUY RAY` -> `step 143 SELL RAY`, `-1.48%`) were caused by solo momentum chasing. Removing solo chasing lifted `MomOnly` H1 to `1.0000` (`0` trades), and adding the rebound-confirmed Dip leg with `1.80%` non-broad stall TP turned H1 into `1.0087` (`5793 ppm` DD, `4` trades).
3. **Step-280 Safeguard Removed**: Had `0 pBTC` impact on practice and risked a forced `-0.6%` fee loss in a monotonic crash. Removed completely; monotonic `-0.1%/bar` crash now executes `0` trades (`1.0000 BTC`).
4. **Leg Comparison (`MomOnly` vs `DipOnly` vs `Hybrid` vs Unprotected `LeakDip_100%`)**:

| Variant | Full Score | Full Final | Full DD (`ppm`) | Tr | H1 Score | H2 Score | Bear Score | Rev Score |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `LeakDip_100%` (18-bar -1.7%, hold 30, 100%, no stops) | `1.1532` | `1.1782` | `21182` | `13` | `1.0311` | `1.1077` | **`0.7704`** | **`0.8555`** |
| `MomOnly` (`enableDip: false`) | `1.0306` | `1.0513` | `19723` | `2` | `1.0000` | `1.0306` | `0.9469` | `0.9902` |
| `DipOnly` (`enableMom: false`) | `1.0552` | `1.0671` | `11190` | `10` | `1.0087` | `1.0400` | `0.9489` | `0.9501` |
| `Hybrid (no blowoff)` (`blowoffZ: 0`) | `1.0751` | `1.0968` | `19850` | `10` | `1.0087` | `1.0596` | `0.9510` | `0.9501` |
| **`Hybrid Final` (`blowoffZ: 2000`)** | **`1.0908`** | **`1.1102`** | **`17434`** | **`12`** | **`1.0087`** | **`1.0751`** | **`0.9510`** | **`0.9501`** |

5. **Winners Cut Short**: Loosening `momExitZ=-350`, `minHold=8`, `trailMult=65` while adding `blowoffZ=2000` (`2.0σ` + red candle profit-lock + cooldown) captured `RAY` step-252 parabolic peak and rotated into `SOL` at step 253 (`1.0751 -> 1.0908` Full, DD `19850 -> 17434`).

---

## 3. Round 3 Formal Adversarial Review Findings & Fixes

An independent adversarial review of `main.ts`, `STRATEGY.md`, `BUILD-REPORT.md`, and all tests identified **4 MAJOR** and **5 MINOR** defects; all were fixed and verified with new TDD tests:

| ID | Severity | Finding | Fix Applied | Re-Verification |
|---|---|---|---|---|
| **M1** | MAJOR | `cooldownUntil` was dead code because `mirror.eqPeak` never rebased, making `ddPpm >= ddHardPpm` lock out permanently while `STRATEGY.md` claimed an 8-step pause. | Tested Option A/C (auto-rebase after 8–16 steps -> Bear collapsed to `0.8129`–`0.8981`) vs Option B (permanent 72h circuit breaker -> Bear `0.9510`). Adopted Option B, removed dead `cooldownUntil`, updated `STRATEGY.md` accurately. | `strategy.test.ts` verifies DD circuit breaker halts post-crash re-entry while per-asset cooldown re-opens after 8 steps. |
| **M2** | MAJOR | `LedgerMirror` allowed `insufficient_btc` on unseen prior-step fills: (1) zero margin on unseen buy opening lower, (2) spending unseen sell proceeds if asset gaps (`no_candle`), (3) stale earlier-universe `pendingPrev` not expired, (4) `blowoffHit` lacked asset cooldown. | Expired earlier-universe `pendingPrev` on later asset arrival; removed unseen sell proceeds from `availBtc` (`conservativeBtc`); added `5%` (`equity/20`) margin when `hasUnseenBuy`; added `assetCooldown` on `blowoffHit`. | `ledger.test.ts` + `walkforward.test.ts` verify `0` `insufficient_btc` across all 288 practice steps AND step-252 `RAY` gap. |
| **M3** | MAJOR | `parseCandleLine` rejected valid `"low":"0"` candles allowed by `protocol.schema.json`, skipping `mirror.onCandle` and permanently desyncing state. | Validated `high`/`low` with `/^(0\|[1-9][0-9]{0,19})$/` while keeping `/^[1-9][0-9]{0,19}$/` for `open`/`close`. | `ledger.test.ts` + `protocol.test.ts` pass valid `"low":"0"` lines. |
| **M4** | MAJOR | Overfit & report audit: H2 was inspected during Round 2 (`blowoffZ=2100`, `dipMaxHold=34`), and `riskB=2600` perturbation in `walkforward.test.ts` changed 3 parameters at once. | Replaced `blowoffZ=2100`/`dipMaxHold=34` with round priors `2000n` (`2.0σ`) and `32` (`8h`); fixed `walkforward.test.ts` to perturb `riskBudgetPpm` alone; added honest provenance audit below (also reporting `blowoffZ=0` baseline `1.0751`). | All 22 single-knob perturbations pass in `walkforward.test.ts`. |
| **m1** | MINOR | `parseCandleLine` missed `Object.keys.length === 7` and `ASSET_RE`; `onCandle` accepted out-of-order `t < currT` and duplicate same-step lines. | Enforced exact 7-key check, `^(?!BTC$)[A-Z0-9]{1,20}$`, and `seenInStep` / `c.t < currT` guard returning `hold` without mutating state. | `protocol.test.ts` verifies duplicate, out-of-order, extra-key, `"BTC"`, `"eth"` lines all return `hold`. |
| **m2** | MINOR | Missing `zero_qty` buy guard in `recordDecision`; `stepIdx` incremented by 1 across multi-step BTC gaps; `entryPrice` used decision `close` instead of fill `open`. | Added `zero_qty` buy check; incremented `stepIdx` by `Math.max(1, Math.trunc((c.t - currT) / STEP_MS))`; tracked `fillPrice` at actual fill `open`. | `ledger.test.ts` verifies multi-step `stepIdx`, `zero_qty` buy rejection, and exact `fillPrice`. |
| **m3** | MINOR | `main.ts` used `Number()`/`Math.min`/`Math.floor` in sizing while claiming pure `BigInt`; `BUILD-REPORT.md` had two misstatements (`momExitZ` Bear score and `momZ=900` Full score). | Converted sizing to 100% pure `BigInt` (`minBigInt`); fixed `BUILD-REPORT.md` tables and narrative. | `main.ts` lines 555–576; verified table values below. |
| **m4** | MINOR | Dead `hasPending()`, dead `posVal`/`posPct`, symlink-unsafe `isEntrypoint()`, unbounded `closes[]`, hardcoded `/home/ubuntu/...` test paths. | Removed dead code, bounded `closes` to `maxHistory`, fixed `isEntrypoint` via `realpathSync(fileURLToPath(...))`, used `import.meta.dirname` in tests. | Verified in `main.ts` and `tests/*.test.ts`. |
| **m5** | MINOR | Missing tests for empty stdin, unterminated EOF, huge 20-digit prices, DD/cooldown behavior, `dipTimeout`/`momExit`, vertical rally, mid-run/first-candle gaps, and 288-step mirror parity. | Added all 9 test scenarios across `tests/*.test.ts` (`26 -> 36` tests). | `36/36` tests pass (`node --test`). |

---

## 4. Overfit & Provenance Audit (Honest Disclosure)

Notice that in Round 2, practice window H2 (`144..287`) was inspected forensically (`step 252`/`253`), so H2 is **not** a blind out-of-sample split for `blowoffZ` and `dipMaxHold`; rather, it is a split-window stability check. Provenance of every constant in `DEFAULT_CONFIG`:

| Parameter | Value | Provenance / Justification |
|---|---|---|
| `L1, L2, L3` | `6, 12, 24` | Structural multi-scale priors (`1.5h`, `3h`, `6h` on 15m bars). |
| `volFloorPpm` | `1500n` (`0.15%`) | Structural noise floor preventing near-zero denominator explosion in quiet chop. |
| `momZ` | `1100n` (`1.10σ`) | Calibrated on H1 (`> 1.0σ` broad momentum avoids H1 chop trades; `MomOnly` H1 `= 1.0000`). |
| `momExitZ` | `-350n` (`-0.35σ`) | Structural trend-reversal threshold (`< 0` with hysteresis; flat on practice `[-200..-500]`, active on Bear). |
| `blowoffZ` | `2000n` (`2.00σ`) | **Round-2 practice-informed** structural prior (`2σ` + red bar profit-lock). Without it (`blowoffZ=0`), Full=`1.0751`, H1=`1.0087`, H2=`1.0596`, Bear=`0.9510`. |
| `dipLookback, dipPpm` | `18, 16000n` | Literature/H1-consistent pullback (`4.5h`, `-1.6%` ~ 2.7× round-trip fee) + rebound confirmation (`r1bar > 0`). |
| `dipTpPpm, dipMaxHold` | `18000n, 32` | Non-broad TP (`+1.8%` = 3× round-trip fee, active in H1); `32` bars (`8h`) structural mean-reversion horizon. |
| `shockFloorPpm, shockMultTenths` | `15000n, 40n` | Structural tail-shock guard (`max(1.5%, 4.0σ)` 1-bar crash). |
| `trailFloorPpm, trailMultTenths` | `22000n, 65n` | Structural trailing stop (`max(2.2%, 6.5σ)` from post-entry high; active on Bear). |
| `ddHardPpm, cooldown, minHold` | `24000n, 8, 8` | Score-metric DD circuit breaker (`2.4%`) and `2h` (`8`-bar) asset cooldown / minimum hold. |
| `buyPct, riskBudgetPpm, maxAssetCap, maxTotalCap` | `50, 2200n, 55, 95` | Inverse-vol risk-parity bounds (`20–50%` orders, `<= 55%` single asset, `<= 95%` portfolio). |

---

## 5. Single-Parameter Perturbation Robustness (`DEFAULT_CONFIG`)

Every single parameter perturbed one at a time stays above `1.027` BTC on Full and `1.028` BTC on H2:

| Perturbation | Full Score | Full DD (`ppm`) | H1 Score | H2 Score | Bear Score |
|---|---:|---:|---:|---:|---:|
| `L=5/10/20` | `1.0830` | `17192` | `1.0087` | `1.0674` | `0.9483` |
| `L=8/16/28` | `1.0912` | `17903` | `1.0087` | `1.0755` | `0.9514` |
| `momZ=900` | `1.0273` | `20269` | `0.9845` | `1.0792` | `0.9513` |
| `momZ=1300` | `1.0815` | `18612` | `1.0087` | `1.0659` | `0.9473` |
| `momExitZ=-200` | `1.0908` | `17434` | `1.0087` | `1.0751` | `0.9510` |
| `momExitZ=-500` | `1.0908` | `17434` | `1.0087` | `1.0751` | `0.9476` |
| `blowoffZ=1900` | `1.0883` | `14184` | `1.0087` | `1.0726` | `0.9510` |
| `blowoffZ=2400` | `1.0751` | `19850` | `1.0087` | `1.0596` | `0.9510` |
| `dipLB=14` | `1.0806` | `17433` | `1.0031` | `1.0725` | `0.9480` |
| `dipLB=22` | `1.0560` | `19993` | `1.0092` | `1.0409` | `0.9507` |
| `dipPpm=13000` | `1.0861` | `17434` | `1.0019` | `1.0751` | `0.9510` |
| `dipPpm=19000` | `1.0420` | `19723` | `1.0068` | `1.0283` | `0.9490` |
| `dipTp=14000` | `1.0878` | `17434` | `1.0060` | `1.0751` | `0.9510` |
| `dipTp=22000` | `1.0867` | `17434` | `0.9957` | `1.0751` | `0.9510` |
| `dipMaxHold=28` | `1.0876` | `17433` | `1.0087` | `1.0719` | `0.9479` |
| `dipMaxHold=40` | `1.0736` | `17313` | `1.0087` | `1.0581` | `0.9510` |
| `trailMult=50` | `1.0908` | `17434` | `1.0087` | `1.0751` | `0.9521` |
| `trailMult=80` | `1.0908` | `17434` | `1.0087` | `1.0751` | `0.9476` |
| `ddHard=20000` | `1.0908` | `17434` | `1.0087` | `1.0751` | `0.9561` |
| `ddHard=28000` | `1.0908` | `17434` | `1.0087` | `1.0751` | `0.9445` |
| `riskBudget=1800` | `1.0861` | `14242` | `1.0087` | `1.0704` | `0.9510` |
| `riskBudget=2600` | `1.0954` | `18141` | `1.0087` | `1.0796` | `0.9510` |

---

## 6. Synthetic Stress Scenarios, Determinism & Kit Check

- **Synthetic stress suite** (verified with `0` rejected orders and `0n` BTC mirror drift):
  - Monotonic crash (`-0.1%/bar`, 288 steps): `1.0000 BTC`, `0` DD, `0` trades, `0` rejected.
  - Vertical rally (`+0.5%/bar`, 288 steps): `3.3577 BTC` (`F = 3.3675`, `2893 ppm` DD, `2` trades, `0` rejected).
  - Rally then crash (`120` steps): `1.0021 BTC` (`F = 1.0344`, `31201 ppm` DD, `8` trades, `0` rejected).
  - Mid-run multi-step gaps (`RAY` missing 40..45 + BTC missing 60): `1.3484 BTC`, `0` rejected.
  - First-candle gaps (`ETH` missing 0..4 + `SOL` missing 0): `1.3496 BTC`, `0` rejected.
  - Step-252 `RAY` gap on practice: `0` `insufficient_btc` rejections (`1.0821` BTC, only unavoidable `RAY no_candle`).
- **Test suite (`node --test tests/*.test.ts`)**: `36/36` tests passing across `6` suites.
- **Determinism & runtime**: Dual subprocess runs on 864 practice candles produce byte-identical stdout, `0` stderr bytes, `< 0.2s` wall time (`<< 300s` budget).
- **`makefun check` (`MAKEFUN_OFFLINE=1 --worktree --json`)**:
  - Pass: `competition_open`, `snapshot`, `license_osi` (`MIT`), `entrypoint` (`main.ts` -> `node22`), `strategy_note` (`STRATEGY.md`).
  - Skip: `committed_secret` (no `--dotenv`), `transcripts_recorded`, `thinking_*`, `transcripts_run_record`.
  - Fail (expected prior to transcript bundling): `transcripts_present`; submission-time checks (`repo_public`, `repo_owner`, `repo_created_after_open`, `commit_in_repo`, `duplicate_snapshot`) pending commit/submission.

/**
 * Settlement lock-in — the probability model *inside* the averaging window.
 *
 * The contract pays YES when the Chainlink BTC/USD 30-second TWAP stream at the
 * window close is at least its value at the open:
 *
 *     YES  <=>  X(T) >= K,   X(t) = (1/h) * integral of S over [t-h, t],  K = X(0)
 *
 * Once `tau = T - t` drops below `h`, the interval `[T-h, T]` that `X(T)`
 * averages is **partly in the past**. Splitting it at `t`:
 *
 *     h * X(T) = integral over [T-h, t] of S du   +   integral over [t, T] of S du
 *                \_______ already realised ______/     \_____ still unknown _____/
 *
 * The first term is a number, not a random variable. `S` is a martingale over
 * the second, so
 *
 *     E[X(T)] = ( I + S(t) * tau ) / h,     I = integral over [T-h, t] of S du
 *     Var[X(T)] = sigma^2 S^2 tau^3 / (3 h^2)
 *
 * That mean is what {@link import('./probability.js').fairProbability} does not
 * have: it uses `E[X(T)] = X(t)`, the *trailing* average, because the venue
 * publishes the TWAP stream and not the underlying it averages. The difference
 * is the whole trade. With 25 of the 30 seconds already banked, `X(T)` is 5/6
 * decided and the remaining sixth is worth `sigma * S * tau^{3/2} / (h sqrt 3)`
 * — about **$0.84 at tau = 5s** against a typical five-minute move of $65.
 *
 * The realised half is recovered by {@link import('../data/settlementTracker.js').SettlementTracker},
 * which reconstructs the settlement series' underlying from Binance plus a
 * measured basis. See that module for why that is admissible.
 *
 * ### Two floors, and why they are not optional
 *
 * Taken literally the formula says a $6 margin at `tau = 3s` is a 15-sigma
 * event, i.e. certain. It is not, and nothing about Brownian motion makes it
 * so: the strike could be wrong, the basis could jump, the venue could read a
 * report we never saw, BTC could gap on a headline. As `tau -> 0` the *model*
 * variance vanishes but the *model risk* does not, so:
 *
 *  - `sdFloorUsd` puts a hard floor under the settlement standard deviation,
 *  - `maxProbability` caps the answer regardless of `z`.
 *
 * Both are load-bearing. Kelly sizing on an uncapped 0.9999 against an ask of
 * 0.90 asks for the entire bankroll on a number the model cannot support.
 *
 * Pure: same inputs, same output, no clock, no state.
 */

import { clamp, normalCdf } from '../core/math.js';

/**
 * Two-component normal mixture CDF: `(1-w)·Φ(z) + w·Φ(z/width)`.
 *
 * Widening the tail component pulls extreme `z` back toward 0.5, which is
 * exactly where this model operates and exactly where a plain Gaussian is most
 * overconfident. A second line of defence behind `maxProbability`, which is a
 * hard cap rather than a distributional correction.
 */
export function mixtureCdf(z: number, tailWeight: number, tailWidth: number): number {
  const w = clamp(tailWeight, 0, 0.5);
  const width = Math.max(1, tailWidth);
  return (1 - w) * normalCdf(z) + w * normalCdf(z / width);
}

export interface LockInInputs {
  /** `K` — the settlement series' value at the window open. */
  readonly strike: number;
  /** `S(t)` — current level of the series the contract settles on. */
  readonly underlying: number;
  /** `tau` — seconds until the window closes. */
  readonly secondsToExpiry: number;
  /** `h` — averaging window of the settlement series, in seconds. */
  readonly twapWindowSec: number;
  /** Per-sqrt-second volatility of log returns of the underlying. */
  readonly sigmaPerSqrtSec: number;
  /**
   * `I` — time integral of the underlying over `[T-h, min(t, T)]`, in
   * price-seconds. Zero when `tau >= h`, where nothing is realised yet.
   */
  readonly realisedTailIntegral: number;
  /** Seconds of `[T-h, t]` that `realisedTailIntegral` actually covers. */
  readonly realisedTailCoveredSec: number;
  /** Fat-tail mixture, as in the main probability model. */
  readonly tailWeight: number;
  readonly tailWidth: number;
  /** Irreducible uncertainty about the settlement value, in USD. */
  readonly sdFloorUsd: number;
  /** Hard cap on the reported probability, in [0.5, 1). */
  readonly maxProbability: number;
}

export interface LockInResult {
  /** `E[X(T)]` — expected settlement value of the TWAP series. */
  readonly expectedSettlement: number;
  /** `sd[X(T)]` after the floor, in price units. */
  readonly settlementSd: number;
  /** Standard deviation before `sdFloorUsd` was applied. Diagnostic only. */
  readonly rawSd: number;
  readonly z: number;
  /** Probability of YES after tails and the `maxProbability` cap. */
  readonly pUp: number;
  /** Same, uncapped — for logging how hard the cap is biting. */
  readonly pUncapped: number;
  /** `(h - tau) / h` — fraction of the average already banked, in [0, 1]. */
  readonly lockedFraction: number;
  /** Fraction of the realised interval backed by real data, in [0, 1]. */
  readonly coverage: number;
  /** `E[X(T)] - K`, in USD. Positive means Up is the standing outcome. */
  readonly marginUsd: number;
  /**
   * Average level the underlying must *hold* over the remaining `tau` seconds
   * for the outcome to land exactly on the strike, expressed as a move from
   * here. Its sign opposes `marginUsd`; `|flipMoveUsd|` is how far BTC has to
   * travel — and stay — to overturn the standing outcome.
   *
   * `Infinity` at `tau = 0`: nothing can flip it any more.
   */
  readonly flipMoveUsd: number;
}

/**
 * Settlement distribution of `X(T)`, accounting for the part already realised.
 *
 * Both `tau` branches are implemented, and they agree at `tau = h` where the
 * realised interval is empty. Only the `tau < h` branch says anything the
 * existing model does not.
 */
export function lockInEstimate(inputs: LockInInputs): LockInResult {
  const h = Math.max(inputs.twapWindowSec, 1e-9);
  const tau = Math.max(inputs.secondsToExpiry, 0);
  const S = inputs.underlying;
  const K = inputs.strike;

  if (!(S > 0) || !(K > 0)) return degenerate(inputs, h, tau);

  // Seconds of the averaging window already elapsed, and how much of that we
  // actually have data for. Whatever is missing is filled at the current level
  // — the least-informative choice — and reported through `coverage` so the
  // caller can refuse to trade on a guess.
  const elapsed = clamp(h - tau, 0, h);
  const covered = clamp(inputs.realisedTailCoveredSec, 0, elapsed);
  const coverage = elapsed <= 1e-9 ? 1 : covered / elapsed;
  const realised = inputs.realisedTailIntegral + S * (elapsed - covered);

  const expectedSettlement = tau >= h ? S : (realised + S * tau) / h;

  const sigma = Math.max(inputs.sigmaPerSqrtSec, 0);
  // Var[X(T)] = sigma^2 S^2 (tau - h + h/3) for tau >= h, and
  //             sigma^2 S^2 tau^3 / (3 h^2) inside the window. Continuous at h.
  const varianceFactor = tau >= h ? tau - h + h / 3 : (tau * tau * tau) / (3 * h * h);
  const rawSd = S * sigma * Math.sqrt(Math.max(varianceFactor, 0));
  const settlementSd = Math.max(rawSd, inputs.sdFloorUsd, 1e-9);

  const marginUsd = expectedSettlement - K;
  const z = marginUsd / settlementSd;
  const pUncapped = clamp(mixtureCdf(z, inputs.tailWeight, inputs.tailWidth), 1e-6, 1 - 1e-6);

  const cap = clamp(inputs.maxProbability, 0.5, 1 - 1e-6);
  const pUp = clamp(pUncapped, 1 - cap, cap);

  // Solving `(I + A tau) / h = K` for the average level `A` the underlying must
  // hold over the remaining seconds, the move `A - S` collapses to an exact
  // identity — every term cancels except the margin and the time leverage:
  //
  //     flipMove = -margin * h / tau
  //
  // So the same margin is six times harder to overturn at 5 seconds left than
  // at 30, which is the whole reason this trade exists. Outside the averaging
  // window there is no realised part and the requirement is simply reaching K.
  const flipMoveUsd =
    tau >= h ? K - S : tau <= 1e-9 ? Number.POSITIVE_INFINITY : (-marginUsd * h) / tau;

  return {
    expectedSettlement,
    settlementSd,
    rawSd,
    z,
    pUp,
    pUncapped,
    lockedFraction: elapsed / h,
    coverage,
    marginUsd,
    flipMoveUsd,
  };
}

function degenerate(inputs: LockInInputs, h: number, tau: number): LockInResult {
  return {
    expectedSettlement: 0,
    settlementSd: Math.max(inputs.sdFloorUsd, 1e-9),
    rawSd: 0,
    z: 0,
    pUp: 0.5,
    pUncapped: 0.5,
    lockedFraction: clamp(h - tau, 0, h) / h,
    coverage: 0,
    marginUsd: 0,
    flipMoveUsd: 0,
  };
}

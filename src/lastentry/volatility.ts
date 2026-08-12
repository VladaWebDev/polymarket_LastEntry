/**
 * Realised volatility of the settlement underlying.
 *
 * The lock-in model needs exactly one number from the market's behaviour —
 * `sigma` per sqrt-second — and nothing else. The hedge bot computes it inside
 * a 25-signal feature engine because it also needs momentum, order-flow
 * imbalance and regime; this bot needs none of that, so it samples the
 * reconstructed underlying on a fixed grid and keeps an EWMA of squared log
 * returns.
 *
 * A fixed grid rather than per-print returns: realised variance summed over
 * irregular intervals is dominated by whichever second happened to have the
 * most prints, and BTCUSDT's print rate swings by an order of magnitude with
 * activity. Sampling at a constant `sampleMs` makes the estimate a property of
 * the price path instead of a property of the tape's density.
 */

import { clamp, Ewma } from '../core/math.js';

export interface VolatilityOptions {
  readonly halfLifeSec: number;
  readonly sampleMs: number;
  readonly minPerSqrtSec: number;
  readonly maxPerSqrtSec: number;
  readonly safetyMultiplier: number;
}

export class RealisedVolatility {
  /** EWMA of per-sample squared log returns. */
  private readonly variance: Ewma;
  private lastSampleTs = 0;
  private lastSamplePrice = 0;
  private samples = 0;

  constructor(private readonly options: VolatilityOptions) {
    // Half-life is given in seconds; `Ewma` counts in updates, and one update
    // is one `sampleMs` grid step.
    const halfLifeUpdates = Math.max(1, (options.halfLifeSec * 1000) / options.sampleMs);
    this.variance = new Ewma(halfLifeUpdates);
  }

  /**
   * Offer a price. Only the first observation at or after each grid point is
   * used, so the caller can push as often as it likes.
   */
  observe(ts: number, price: number): void {
    if (!Number.isFinite(ts) || !Number.isFinite(price) || price <= 0) return;
    if (this.lastSampleTs === 0) {
      this.lastSampleTs = ts;
      this.lastSamplePrice = price;
      return;
    }
    const elapsed = ts - this.lastSampleTs;
    if (elapsed < this.options.sampleMs) return;

    const ret = Math.log(price / this.lastSamplePrice);
    // Normalise to a per-second variance so a late sample does not read as a
    // larger move than it is.
    const perSecond = (ret * ret) / (elapsed / 1000);
    this.variance.update(perSecond);
    this.samples++;
    this.lastSampleTs = ts;
    this.lastSamplePrice = price;
  }

  /** True once the estimate rests on enough grid points to mean anything. */
  get ready(): boolean {
    return this.samples >= 30;
  }

  get sampleCount(): number {
    return this.samples;
  }

  /**
   * Sigma per sqrt-second, after the safety multiplier and the clamp.
   *
   * Before `ready` this returns the configured maximum rather than a half-formed
   * estimate: an under-estimated sigma inflates `z`, and inflated `z` is what
   * makes a bot trade confidently on nothing. Erring high simply means it does
   * not trade during warm-up.
   */
  perSqrtSec(): number {
    if (!this.ready) return this.options.maxPerSqrtSec;
    const raw = Math.sqrt(Math.max(this.variance.get(), 0));
    return clamp(
      raw * this.options.safetyMultiplier,
      this.options.minPerSqrtSec,
      this.options.maxPerSqrtSec,
    );
  }

  reset(): void {
    this.variance.reset();
    this.lastSampleTs = 0;
    this.lastSamplePrice = 0;
    this.samples = 0;
  }
}

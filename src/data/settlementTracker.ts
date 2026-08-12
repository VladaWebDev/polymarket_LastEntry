/**
 * Reconstruction of the settlement series' *underlying*.
 *
 * The venue publishes `X(t)`, a 30-second TWAP. The lock-in model needs `S`,
 * the thing being averaged, over the final `h` seconds of a window. Chainlink
 * does not publish it, and it cannot be recovered from `X` alone: differencing
 * gives `h * X'(t) = S(t) - S(t-h)`, a recursion that needs `S` over some
 * earlier `h`-length window to start, and telescopes backwards forever.
 *
 * So it is estimated instead, by splitting the two jobs the reference price
 * does — exactly the seam ARCHITECTURE.md §4 identifies:
 *
 * | role | source |
 * |---|---|
 * | **shape** — where the price went, second by second | Binance BTCUSDT prints |
 * | **level** — which series the contract settles on | Chainlink, via the basis |
 *
 * Write `S_cl(u) = B(u) + b(u)` for a slowly-varying basis `b`. Averaging both
 * sides over `[t-h, t]` and using that `b` barely moves across 30 seconds:
 *
 *     X(t) = mean_h(S_cl) ~= mean_h(B) + b(t)     =>     b(t) ~= X(t) - mean_h(B)(t)
 *
 * Every Chainlink report therefore *measures* the basis against a trailing mean
 * we compute ourselves, and the estimate is smoothed because the residual is
 * noisy while the quantity is not. What is left is `S_cl(u) ~= B(u) + b`, at
 * Binance's resolution and on Chainlink's level.
 *
 * This matters because of where the realised integral sits in the model: it
 * enters `E[X(T)]` as a **known constant**, carrying no uncertainty at all.
 * Reconstructed from the wrong series that certainty is fictional, and it is
 * fictional in the expensive direction — a confident number that is wrong.
 * Measured live the raw Binance/Chainlink level gap ran ~$81, which is more
 * than a one-sigma five-minute move; the *drift* of that gap across 30 seconds
 * is what survives here, and {@link SettlementTracker.health} exposes it so the
 * caller can refuse to trade when it stops looking slow-moving.
 *
 * Coverage is tracked, not assumed. An interval with no prints is not credited,
 * so a feed outage shows up as missing data rather than as a flat price.
 */

import { Ewma } from '../core/math.js';
import { TimeWindow } from '../core/ringBuffer.js';

export interface SettlementTrackerOptions {
  /** `h` — the averaging window of the settlement series, in seconds. */
  readonly twapWindowSec: number;
  /**
   * Whether the settlement series is a TWAP of the forecast series.
   *
   * True for live trading (Chainlink 30s TWAP vs Binance spot). False when
   * `referenceSource` is `binance` — sim and backtest — where the "settlement"
   * series is the forecast series itself and the basis is a plain level offset.
   * Getting this backwards subtracts the TWAP's own lag and calls it a basis.
   */
  readonly settlementIsTwap: boolean;
  /** How much forecast history to retain, in ms. Needs to exceed `2h`. */
  readonly historyMs?: number;
  /** Half-life of the basis EWMA, in observations. */
  readonly basisHalfLife?: number;
  /**
   * Longest hold between forecast samples still credited as covered.
   *
   * This only works because the caller feeds the **depth** stream, not just
   * trades. Trade prints alone go quiet for seconds at a time on BTCUSDT — a
   * live session showed a steady ~2.2s hole per window, which is
   * indistinguishable from a dead feed to a coverage test and held coverage at
   * 91% through every entry window. Depth arrives every 100ms whether or not
   * anyone trades, so a gap past this really is silence from the socket rather
   * than silence in the market, and holding the last price across it would
   * invent an integral the data does not support.
   */
  readonly maxSampleGapMs?: number;
}

export interface TailIntegral {
  /** Time integral of the estimated underlying, in price-seconds. */
  readonly integralSec: number;
  /** Seconds of the requested interval actually backed by prints. */
  readonly coveredSec: number;
  /** Seconds requested. */
  readonly requestedSec: number;
}

export interface SettlementHealth {
  /** Current basis estimate, in USD (settlement minus forecast). */
  readonly basisUsd: number;
  /** Mean absolute deviation of recent basis observations, in USD. */
  readonly basisMadUsd: number;
  /** Basis observations accumulated. */
  readonly basisSamples: number;
  /** Age of the newest forecast print, in ms. `Infinity` when none. */
  readonly forecastAgeMs: number;
  /** Age of the newest settlement observation, in ms. `Infinity` when none. */
  readonly settlementAgeMs: number;
  /** True once the basis has enough observations to be usable. */
  readonly ready: boolean;
}

interface Sample {
  readonly ts: number;
  readonly price: number;
}

/**
 * Two `h`-length lookbacks are all that is ever read — the realised tail over
 * `[T-h, t]` and the trailing mean behind each oracle report — so 90s is 1.5x
 * what a 30s window needs. Kept tight because the depth stream pushes ~10 Hz
 * and `TimeWindow` re-slices its backing array on every push.
 */
const DEFAULT_HISTORY_MS = 90_000;
const DEFAULT_BASIS_HALF_LIFE = 20;
const DEFAULT_MAX_GAP_MS = 2_000;
/** Below this the basis is an anecdote, not a measurement. */
const MIN_BASIS_SAMPLES = 5;

export class SettlementTracker {
  private readonly samples: TimeWindow<Sample>;
  private readonly basis: Ewma;
  private readonly basisDeviation: Ewma;
  private basisSamples = 0;
  private lastForecast: Sample | null = null;
  private lastSettlement: Sample | null = null;

  constructor(private readonly options: SettlementTrackerOptions) {
    this.samples = new TimeWindow<Sample>(options.historyMs ?? DEFAULT_HISTORY_MS);
    this.basis = new Ewma(options.basisHalfLife ?? DEFAULT_BASIS_HALF_LIFE);
    this.basisDeviation = new Ewma(options.basisHalfLife ?? DEFAULT_BASIS_HALF_LIFE);
  }

  private get maxGapMs(): number {
    return this.options.maxSampleGapMs ?? DEFAULT_MAX_GAP_MS;
  }

  /** Feed a print from the forecast exchange (Binance). */
  observeForecast(ts: number, price: number): void {
    if (!Number.isFinite(ts) || !Number.isFinite(price) || price <= 0) return;
    // Out-of-order prints would corrupt the piecewise-constant integral, and a
    // websocket reconnect replaying a few messages is enough to produce them.
    if (this.lastForecast !== null && ts < this.lastForecast.ts) return;
    const sample: Sample = { ts, price };
    this.samples.push(sample);
    this.lastForecast = sample;
  }

  /**
   * Feed a value of the series the contract settles on.
   *
   * Each one is also a measurement of the basis, provided we hold enough
   * forecast history to form the comparison it implies.
   */
  observeSettlement(ts: number, value: number): void {
    if (!Number.isFinite(ts) || !Number.isFinite(value) || value <= 0) return;
    this.lastSettlement = { ts, price: value };

    const reference = this.options.settlementIsTwap
      ? this.forecastMean(ts - this.options.twapWindowSec * 1000, ts)
      : this.forecastAt(ts);
    if (reference === null) return;

    const observed = value - reference;
    const previous = this.basisSamples === 0 ? observed : this.basis.get();
    this.basis.update(observed);
    this.basisDeviation.update(Math.abs(observed - previous));
    this.basisSamples++;
  }

  /**
   * Estimated level of the settlement series' underlying, `S_cl(t)`.
   *
   * Null until a forecast print and a usable basis both exist — a level that
   * silently falls back to raw Binance is the $81 error this module exists to
   * remove, and it would not announce itself.
   */
  underlying(now: number): number | null {
    if (this.lastForecast === null) return null;
    if (now - this.lastForecast.ts > this.maxGapMs) return null;
    if (this.basisSamples < MIN_BASIS_SAMPLES) return null;
    return this.lastForecast.price + this.basis.get();
  }

  /**
   * Time integral of the estimated underlying over `[from, to]`.
   *
   * Only intervals actually spanned by prints are credited; the caller decides
   * what an incomplete answer is worth.
   */
  tailIntegral(from: number, to: number): TailIntegral {
    const requestedSec = Math.max(0, to - from) / 1000;
    if (requestedSec <= 0 || this.basisSamples < MIN_BASIS_SAMPLES) {
      return { integralSec: 0, coveredSec: 0, requestedSec };
    }
    const forecast = this.forecastIntegral(from, to);
    return {
      // The basis is a level, so over `coveredSec` seconds it contributes
      // `basis * coveredSec` price-seconds — added only where there is data.
      integralSec: forecast.integralMs / 1000 + this.basis.get() * (forecast.coveredMs / 1000),
      coveredSec: forecast.coveredMs / 1000,
      requestedSec,
    };
  }

  health(now: number): SettlementHealth {
    return {
      basisUsd: this.basisSamples === 0 ? 0 : this.basis.get(),
      basisMadUsd: this.basisSamples === 0 ? Number.POSITIVE_INFINITY : this.basisDeviation.get(),
      basisSamples: this.basisSamples,
      forecastAgeMs: this.lastForecast === null ? Number.POSITIVE_INFINITY : now - this.lastForecast.ts,
      settlementAgeMs: this.lastSettlement === null ? Number.POSITIVE_INFINITY : now - this.lastSettlement.ts,
      ready: this.basisSamples >= MIN_BASIS_SAMPLES && this.lastForecast !== null,
    };
  }

  /** Drop history older than the retention window. Cheap; call on a tick. */
  trim(now: number): void {
    this.samples.trim(now);
  }

  reset(): void {
    this.samples.clear();
    this.basis.reset();
    this.basisDeviation.reset();
    this.basisSamples = 0;
    this.lastForecast = null;
    this.lastSettlement = null;
  }

  // -- internals ------------------------------------------------------------

  /** Time-weighted mean of the forecast series over `[from, to]`, or null. */
  private forecastMean(from: number, to: number): number | null {
    const { integralMs, coveredMs } = this.forecastIntegral(from, to);
    const requested = to - from;
    if (requested <= 0) return null;
    // A mean over a fraction of the window is a mean of a different window.
    if (coveredMs < requested * 0.9) return null;
    return integralMs / coveredMs;
  }

  /** Last forecast price at or before `ts`, when one is recent enough. */
  private forecastAt(ts: number): number | null {
    const values = this.samples.values();
    for (let i = values.length - 1; i >= 0; i--) {
      const s = values[i] as Sample;
      if (s.ts <= ts) return ts - s.ts > this.maxGapMs ? null : s.price;
    }
    return null;
  }

  /**
   * Piecewise-constant integral of the forecast series over `[from, to]`.
   *
   * A print sets the price until the next one, matching how the venue's own
   * TWAP treats a report. Holds longer than `maxSampleGapMs` are a dead feed
   * rather than a quiet market, so they contribute neither area nor coverage.
   */
  private forecastIntegral(from: number, to: number): { integralMs: number; coveredMs: number } {
    const values = this.samples.values();
    let integralMs = 0;
    let coveredMs = 0;
    if (values.length === 0 || to <= from) return { integralMs, coveredMs };

    for (let i = 0; i < values.length; i++) {
      const sample = values[i] as Sample;
      const next = values[i + 1] as Sample | undefined;
      // The final print holds until `to`; earlier ones until their successor.
      const holdEnd = next ? next.ts : to;
      const segStart = Math.max(sample.ts, from);
      const segEnd = Math.min(holdEnd, to);
      if (segEnd <= segStart) continue;
      if (holdEnd - sample.ts > this.maxGapMs) continue;
      integralMs += sample.price * (segEnd - segStart);
      coveredMs += segEnd - segStart;
    }
    return { integralMs, coveredMs };
  }
}

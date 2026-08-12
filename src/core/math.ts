/**
 * Numerical helpers used by the feature engine and the probability model.
 *
 * Everything here is pure and allocation-light: these run on every book tick.
 */

/** Clamp `x` into `[lo, hi]`. */
export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Guard against NaN/Infinity leaking into sizing or pricing decisions. */
export function finiteOr(x: number, fallback: number): number {
  return Number.isFinite(x) ? x : fallback;
}

/** Logistic squashing function. */
export function sigmoid(x: number): number {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

/**
 * Standard normal CDF via Abramowitz & Stegun 7.1.26 on erf.
 * Max absolute error ~1.5e-7 — far below the noise floor of any probability we
 * quote on a 0.001 tick.
 */
export function normalCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/** Standard normal PDF. */
export function normalPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  // The rational approximation leaves ~1e-9 of residue at the origin; pinning
  // it keeps `normalCdf(0)` exactly 0.5, which several invariants rely on.
  if (ax === 0) return 0;
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax);
  return sign * y;
}

/** Mean of a numeric array (0 for empty). */
export function mean(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

/** Population standard deviation. */
export function stdev(xs: readonly number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  let acc = 0;
  for (const x of xs) acc += (x - m) * (x - m);
  return Math.sqrt(acc / xs.length);
}

/** Linear-interpolated quantile of an *unsorted* array (copies internally). */
export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const pos = clamp(q, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const loV = sorted[lo] ?? 0;
  const hiV = sorted[hi] ?? loV;
  return loV + (hiV - loV) * (pos - lo);
}

/** Ordinary least squares slope of y over an implicit x = 0..n-1. */
export function slope(ys: readonly number[]): number {
  const n = ys.length;
  if (n < 2) return 0;
  const xMean = (n - 1) / 2;
  const yMean = mean(ys);
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - xMean;
    num += dx * ((ys[i] as number) - yMean);
    den += dx * dx;
  }
  return den === 0 ? 0 : num / den;
}

/** Z-score of `x` against a sample, with a variance floor to avoid blow-ups. */
export function zscore(x: number, sample: readonly number[], minSd = 1e-9): number {
  const sd = Math.max(stdev(sample), minSd);
  return (x - mean(sample)) / sd;
}

/**
 * Exponentially weighted moving average / variance.
 *
 * `halfLife` is expressed in **updates**, not time, which is the right unit for
 * event-driven data where ticks arrive irregularly.
 */
export class Ewma {
  private value = 0;
  private varianceAcc = 0;
  private initialised = false;
  private readonly alpha: number;

  constructor(halfLife: number) {
    this.alpha = 1 - Math.exp(Math.LN2 / -Math.max(1e-9, halfLife));
  }

  update(x: number): number {
    if (!Number.isFinite(x)) return this.value;
    if (!this.initialised) {
      this.value = x;
      this.initialised = true;
      return this.value;
    }
    const delta = x - this.value;
    this.value += this.alpha * delta;
    this.varianceAcc = (1 - this.alpha) * (this.varianceAcc + this.alpha * delta * delta);
    return this.value;
  }

  get(): number {
    return this.value;
  }

  variance(): number {
    return this.varianceAcc;
  }

  stdev(): number {
    return Math.sqrt(Math.max(0, this.varianceAcc));
  }

  get ready(): boolean {
    return this.initialised;
  }

  reset(): void {
    this.value = 0;
    this.varianceAcc = 0;
    this.initialised = false;
  }
}

/** Round to the nearest multiple of `tick` (used for exchange price grids). */
export function roundToTick(price: number, tick: number, dir: 'nearest' | 'down' | 'up' = 'nearest'): number {
  if (tick <= 0) return price;
  const n = price / tick;
  const rounded = dir === 'down' ? Math.floor(n) : dir === 'up' ? Math.ceil(n) : Math.round(n);
  // Re-round the product: 0.1 * 3 style float error would otherwise leak out.
  return Number((rounded * tick).toFixed(10));
}

/** Sample standard deviation of returns → Sharpe, given a periods-per-year. */
export function sharpe(returns: readonly number[], periodsPerYear: number): number {
  if (returns.length < 2) return 0;
  const sd = stdev(returns);
  if (sd === 0) return 0;
  return (mean(returns) / sd) * Math.sqrt(periodsPerYear);
}

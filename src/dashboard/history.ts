/**
 * Rolling series for the dashboard charts.
 *
 * Samples on a **fixed 1 Hz grid** rather than on every tick. The decision loop
 * runs at 4 Hz and the feeds push far faster than that; charting every event
 * would make the line's density a picture of the tape's activity rather than of
 * the price, and would put a megabyte on the wire every second for no extra
 * information at screen resolution.
 *
 * A fixed grid also lets the payload drop timestamps entirely: `t0` plus a
 * constant step describes every point, so the wire format is four arrays of
 * plain numbers. Gaps are `null`, and the client breaks the line there instead
 * of drawing a straight segment across a period with no data — a feed outage
 * should look like an outage, not like a flat price.
 *
 * What is recorded is chosen to make one mechanism visible: **the TWAP lags
 * spot**. Plotting `btc`, `twap` and `strike` on one axis shows the settlement
 * series still leaning the old way while spot crosses back — which is the entire
 * reason this bot exists.
 */

export interface ChartSample {
  /** The series the **model** integrates as spot. */
  readonly btc: number | null;
  /**
   * Chainlink BTC/USD spot — display only.
   *
   * Drawn because it is the series the settlement TWAP actually averages, so
   * the gap between the two is the lag the strategy trades. The model may be
   * integrating Binance instead, which sits ~$67 away; showing both is what
   * makes that distinction visible rather than something to take on trust.
   */
  readonly clSpot: number | null;
  /** Chainlink 30s-TWAP — the series the contract settles on. */
  readonly twap: number | null;
  /** The current window's strike. Steps at each window boundary. */
  readonly strike: number | null;
  /** Polymarket implied P(Up). */
  readonly book: number | null;
  /** The bot's own P(Up), for the same instant. */
  readonly model: number | null;
}

/** Compact wire format: a time base plus one array per series. */
export interface ChartSeries {
  /** Epoch ms of the first sample. */
  readonly t0: number;
  /** Milliseconds between samples. */
  readonly dt: number;
  readonly btc: readonly (number | null)[];
  readonly clSpot: readonly (number | null)[];
  readonly twap: readonly (number | null)[];
  readonly strike: readonly (number | null)[];
  readonly book: readonly (number | null)[];
  readonly model: readonly (number | null)[];
  /** Epoch ms of each window close inside the window covered, for gridlines. */
  readonly closes: readonly number[];
}

const EMPTY: ChartSeries = {
  t0: 0, dt: 1000, btc: [], clSpot: [], twap: [], strike: [], book: [], model: [], closes: [],
};

export class ChartHistory {
  private readonly samples: (ChartSample | null)[] = [];
  private readonly closes = new Set<number>();
  /**
   * Epoch ms of slot 0, or null before the first sample.
   *
   * `null` rather than 0: a real timestamp of 0 must still latch the guard, and
   * with a sentinel of 0 the very first sample re-armed it on every call —
   * every observation was then accepted as a new slot and the 1 Hz grid
   * silently became "every tick".
   */
  private firstTs: number | null = null;
  private lastSlot = -1;

  constructor(
    private readonly sampleMs = 1_000,
    // 30 minutes at 1 Hz — six five-minute windows, so the operator can page
    // back through the recent past rather than only seeing the live one.
    private readonly capacity = 1_800,
  ) {}

  /**
   * Offer a sample. Only the first observation in each grid slot is kept, and
   * empty slots between them are filled with `null` so the array index stays a
   * faithful clock — otherwise a stalled bot would compress a gap into a
   * continuous line.
   */
  record(now: number, sample: ChartSample): void {
    if (!Number.isFinite(now)) return;
    if (this.firstTs === null) {
      this.firstTs = Math.floor(now / this.sampleMs) * this.sampleMs;
      this.lastSlot = -1;
    }
    const slot = Math.floor((now - this.firstTs) / this.sampleMs);
    if (slot < 0 || slot === this.lastSlot) return;
    // Backfill any slots the bot was too busy (or too stopped) to fill.
    for (let i = this.lastSlot + 1; i < slot; i++) this.samples.push(null);
    this.samples.push(sample);
    this.lastSlot = slot;

    const overflow = this.samples.length - this.capacity;
    if (overflow > 0) {
      this.samples.splice(0, overflow);
      this.firstTs = this.firstTs + overflow * this.sampleMs;
      this.lastSlot -= overflow;
      const cutoff = this.firstTs;
      for (const c of this.closes) if (c < cutoff) this.closes.delete(c);
    }
  }

  /** Note a window boundary, so the chart can draw a gridline at it. */
  noteClose(closeTime: number): void {
    if (Number.isFinite(closeTime)) this.closes.add(closeTime);
  }

  series(): ChartSeries {
    if (this.samples.length === 0 || this.firstTs === null) return EMPTY;
    const pick = (f: (s: ChartSample) => number | null): (number | null)[] =>
      this.samples.map((s) => (s === null ? null : f(s)));
    return {
      t0: this.firstTs,
      dt: this.sampleMs,
      btc: pick((s) => s.btc),
      clSpot: pick((s) => s.clSpot),
      twap: pick((s) => s.twap),
      strike: pick((s) => s.strike),
      book: pick((s) => s.book),
      model: pick((s) => s.model),
      closes: [...this.closes].sort((a, b) => a - b),
    };
  }

  get length(): number {
    return this.samples.length;
  }
}

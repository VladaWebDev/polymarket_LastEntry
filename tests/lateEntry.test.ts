import { describe, expect, it } from 'vitest';
import { DEFAULT_POLYMARKET } from '../src/config/venues.js';
import type { MarketBook } from '../src/core/types.js';
import type { MarketRecord } from '../src/data/marketRegistry.js';
import { SettlementTracker } from '../src/data/settlementTracker.js';
import { Portfolio } from '../src/portfolio/inventory.js';
import { impliedPrices } from '../src/strategy/edge.js';
import { planLateEntry, sizeLateEntry, type LateEntryInputs } from '../src/strategy/lateEntry.js';
import {
  planContestedEntry,
  sizeContested,
  type ContestedEntryInputs,
} from '../src/strategy/contestedEntry.js';
import { DEFAULT_LAST_ENTRY_CONFIG } from '../src/lastentry/config.js';
import { lockInEstimate, type LockInInputs } from '../src/strategy/lockIn.js';

const H = 30;
const S0 = 100_000;
const SIGMA = 2.2e-4;
const CRYPTO_FEES = { takerRate: 0.07, makerRate: 0 };
const SIZING = { bankrollUsd: 10_000, kellyFraction: 0.15, maxOrderShares: 60 };

const lockInputs = (over: Partial<LockInInputs> = {}): LockInInputs => ({
  strike: S0,
  underlying: S0,
  secondsToExpiry: 10,
  twapWindowSec: H,
  sigmaPerSqrtSec: SIGMA,
  realisedTailIntegral: 0,
  realisedTailCoveredSec: 0,
  tailWeight: 0,
  tailWidth: 1,
  sdFloorUsd: 0,
  maxProbability: 1 - 1e-9,
  ...over,
});

/** Deterministic uniform stream, so a Monte Carlo test cannot flake. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box-Muller on a seeded uniform. */
function gaussian(rng: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    const u = Math.max(rng(), 1e-12);
    const v = rng();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
}

describe('lock-in estimate — the settlement average, partly realised', () => {
  it('reduces to the plain forecast outside the averaging window', () => {
    const r = lockInEstimate(lockInputs({ secondsToExpiry: 120 }));
    expect(r.expectedSettlement).toBeCloseTo(S0, 9);
    expect(r.lockedFraction).toBe(0);
    // sd = sigma * S * sqrt(tau - h + h/3), the model's existing branch.
    expect(r.rawSd).toBeCloseTo(SIGMA * S0 * Math.sqrt(120 - H + H / 3), 6);
  });

  it('carries the realised half of the average into the mean', () => {
    // 20 of the 30 seconds already ran at 100,100 while spot is back at 100,000.
    const realisedSec = 20;
    const r = lockInEstimate(
      lockInputs({
        secondsToExpiry: H - realisedSec,
        underlying: S0,
        realisedTailIntegral: 100_100 * realisedSec,
        realisedTailCoveredSec: realisedSec,
      }),
    );
    // E[X(T)] = (100100*20 + 100000*10) / 30
    expect(r.expectedSettlement).toBeCloseTo((100_100 * 20 + S0 * 10) / 30, 6);
    expect(r.lockedFraction).toBeCloseTo(20 / 30, 9);
    // The trailing average is above the strike even though spot sits on it.
    expect(r.marginUsd).toBeGreaterThan(60);
    expect(r.pUp).toBeGreaterThan(0.99);
  });

  it('is continuous where the averaging window opens', () => {
    // The two variance branches are different expressions either side of
    // tau = h, so the test that matters is that they agree in the limit —
    // compared as a ratio, since the quantity itself is ~$70.
    const just = lockInEstimate(lockInputs({ secondsToExpiry: H + 1e-9 }));
    const inside = lockInEstimate(lockInputs({ secondsToExpiry: H - 1e-9 }));
    expect(inside.rawSd / just.rawSd).toBeCloseTo(1, 9);
    expect(inside.rawSd).toBeCloseTo(SIGMA * S0 * Math.sqrt(H / 3), 6);
  });

  it('matches a Monte Carlo of the settlement value', () => {
    // Ground truth: simulate S over the remaining tau, average it into the
    // realised part, and compare the sample moments with the closed form.
    const rng = gaussian(mulberry32(20260811));
    const tau = 8;
    const realisedSec = H - tau;
    const realisedLevel = 100_050;
    const inputs = lockInputs({
      secondsToExpiry: tau,
      underlying: S0,
      realisedTailIntegral: realisedLevel * realisedSec,
      realisedTailCoveredSec: realisedSec,
    });
    const model = lockInEstimate(inputs);

    const paths = 40_000;
    const steps = 400;
    const dt = tau / steps;
    const samples: number[] = [];
    for (let p = 0; p < paths; p++) {
      let s = S0;
      let integral = 0;
      for (let i = 0; i < steps; i++) {
        // Trapezoid on the path integral: the left-point rule biases the
        // variance low enough to matter at this precision.
        const prev = s;
        s *= Math.exp(SIGMA * Math.sqrt(dt) * rng() - 0.5 * SIGMA * SIGMA * dt);
        integral += ((prev + s) / 2) * dt;
      }
      samples.push((realisedLevel * realisedSec + integral) / H);
    }
    const mean = samples.reduce((a, b) => a + b, 0) / paths;
    const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / (paths - 1);

    expect(mean).toBeCloseTo(model.expectedSettlement, 0);
    expect(Math.sqrt(variance) / model.rawSd).toBeGreaterThan(0.97);
    expect(Math.sqrt(variance) / model.rawSd).toBeLessThan(1.03);
  });

  it('reports the flip move as margin times the time leverage', () => {
    for (const tau of [2, 5, 12, 25]) {
      const r = lockInEstimate(
        lockInputs({
          secondsToExpiry: tau,
          underlying: S0 + 40,
          realisedTailIntegral: (S0 + 40) * (H - tau),
          realisedTailCoveredSec: H - tau,
        }),
      );
      expect(r.flipMoveUsd).toBeCloseTo((-r.marginUsd * H) / tau, 6);
      // Up is standing, so flipping it needs the price to fall.
      expect(r.marginUsd).toBeGreaterThan(0);
      expect(r.flipMoveUsd).toBeLessThan(0);
    }
  });

  it('makes the same margin harder to overturn as time runs out', () => {
    const at = (tau: number) =>
      lockInEstimate(
        lockInputs({
          secondsToExpiry: tau,
          underlying: S0 + 20,
          realisedTailIntegral: (S0 + 20) * (H - tau),
          realisedTailCoveredSec: H - tau,
        }),
      );
    expect(Math.abs(at(5).flipMoveUsd)).toBeGreaterThan(Math.abs(at(20).flipMoveUsd));
  });

  it('floors the standard deviation and caps the probability', () => {
    const raw = lockInEstimate(
      lockInputs({ secondsToExpiry: 3, underlying: S0 + 30, realisedTailIntegral: (S0 + 30) * 27, realisedTailCoveredSec: 27 }),
    );
    expect(raw.pUncapped).toBeGreaterThan(0.999);

    const guarded = lockInEstimate(
      lockInputs({
        secondsToExpiry: 3,
        underlying: S0 + 30,
        realisedTailIntegral: (S0 + 30) * 27,
        realisedTailCoveredSec: 27,
        sdFloorUsd: 2.5,
        maxProbability: 0.97,
      }),
    );
    expect(guarded.settlementSd).toBeGreaterThanOrEqual(2.5);
    expect(guarded.pUp).toBeCloseTo(0.97, 9);
    // The uncapped number is retained so the cap's bite is visible.
    expect(guarded.pUncapped).toBeGreaterThan(0.97);
  });

  it('fills an uncovered stretch at the current level and reports the hole', () => {
    const tau = 10;
    const r = lockInEstimate(
      lockInputs({
        secondsToExpiry: tau,
        underlying: S0,
        // Only 5 of the 20 elapsed seconds are backed by prints.
        realisedTailIntegral: 100_200 * 5,
        realisedTailCoveredSec: 5,
      }),
    );
    expect(r.coverage).toBeCloseTo(5 / 20, 9);
    expect(r.expectedSettlement).toBeCloseTo((100_200 * 5 + S0 * 15 + S0 * tau) / H, 6);
  });

  it('refuses to price a missing strike', () => {
    const r = lockInEstimate(lockInputs({ strike: 0 }));
    expect(r.pUp).toBe(0.5);
    expect(r.coverage).toBe(0);
  });
});

describe('settlement tracker — reconstructing the underlying', () => {
  const mk = (over: Partial<ConstructorParameters<typeof SettlementTracker>[0]> = {}) =>
    new SettlementTracker({ twapWindowSec: H, settlementIsTwap: true, ...over });

  /** Feed `seconds` of 10 Hz prints, then the TWAP the venue would publish. */
  function feed(
    tracker: SettlementTracker,
    priceAt: (t: number) => number,
    seconds: number,
    basisUsd: number,
    start = 0,
  ): number {
    let now = start;
    for (let i = 0; i < seconds * 10; i++) {
      now = start + i * 100;
      tracker.observeForecast(now, priceAt(now / 1000));
      // The oracle reports once a second: the trailing 30s mean plus the basis.
      if (i % 10 === 0 && now >= start + H * 1000) {
        let acc = 0;
        const n = 300;
        for (let k = 0; k < n; k++) acc += priceAt(now / 1000 - H + (k * H) / n);
        tracker.observeSettlement(now, acc / n + basisUsd);
      }
    }
    return now;
  }

  it('recovers a constant basis from a trending forecast series', () => {
    const tracker = mk();
    const basis = 45;
    const price = (t: number) => S0 + 2 * t;
    const now = feed(tracker, price, 80, basis);

    const health = tracker.health(now);
    expect(health.ready).toBe(true);
    // The mean of a ramp over [t-30, t] sits 15 seconds behind it, so a naive
    // "settlement minus spot" would read the basis as 45 - 30 = 15. Comparing
    // against the trailing mean is what removes the TWAP's own lag.
    expect(health.basisUsd).toBeCloseTo(basis, 0);
    expect(tracker.underlying(now)).toBeCloseTo(price(now / 1000) + basis, 0);
  });

  it('integrates the reconstructed underlying over the settlement window', () => {
    const tracker = mk();
    const basis = 45;
    const price = (t: number) => S0 + 2 * t;
    const now = feed(tracker, price, 80, basis);

    const from = now - H * 1000;
    const tail = tracker.tailIntegral(from, now);
    expect(tail.coveredSec).toBeCloseTo(H, 1);
    // Exact integral of the ramp plus the basis over the same window.
    const a = from / 1000;
    const b = now / 1000;
    const exact = S0 * (b - a) + (b * b - a * a) + basis * (b - a);
    expect(tail.integralSec / exact).toBeCloseTo(1, 5);
  });

  it('does not credit coverage across a feed outage', () => {
    const tracker = mk({ maxSampleGapMs: 2_000 });
    const price = (t: number) => S0 + t;
    let now = feed(tracker, price, 60, 20);
    // Ten seconds of silence, then the feed returns.
    const resumeAt = now + 10_000;
    tracker.observeForecast(resumeAt, price(resumeAt / 1000));
    now = resumeAt;

    const tail = tracker.tailIntegral(now - H * 1000, now);
    expect(tail.requestedSec).toBeCloseTo(H, 6);
    // Only the pre-outage stretch inside the window counts.
    expect(tail.coveredSec).toBeLessThan(H - 9);
    expect(tail.coveredSec).toBeGreaterThan(0);
  });

  it('treats the settlement series as a level when it is not a TWAP', () => {
    // The sim/backtest wiring: the forecast series *is* the settlement series.
    const tracker = mk({ settlementIsTwap: false });
    for (let i = 0; i < 200; i++) {
      const ts = i * 100;
      tracker.observeForecast(ts, S0 + i);
      tracker.observeSettlement(ts, S0 + i);
    }
    expect(tracker.health(19_900).basisUsd).toBeCloseTo(0, 6);
    expect(tracker.underlying(19_900)).toBeCloseTo(S0 + 199, 6);
  });

  it('withholds a level until the basis has been measured', () => {
    const tracker = mk();
    tracker.observeForecast(0, S0);
    expect(tracker.underlying(0)).toBeNull();
    expect(tracker.health(0).ready).toBe(false);
    expect(tracker.tailIntegral(-30_000, 0).coveredSec).toBe(0);
  });

  it('withholds a level when the forecast feed has gone quiet', () => {
    const tracker = mk();
    const now = feed(tracker, () => S0, 60, 10);
    expect(tracker.underlying(now)).not.toBeNull();
    expect(tracker.underlying(now + 60_000)).toBeNull();
  });

  it('ignores prints that arrive out of order', () => {
    const tracker = mk({ settlementIsTwap: false });
    for (let i = 0; i < 100; i++) {
      tracker.observeForecast(i * 100, S0);
      tracker.observeSettlement(i * 100, S0);
    }
    const before = tracker.tailIntegral(0, 9_900);
    tracker.observeForecast(5_000, 1);
    expect(tracker.tailIntegral(0, 9_900).integralSec).toBeCloseTo(before.integralSec, 6);
  });
});

describe('late entry — the decision', () => {
  const CLOSE = 1_800_000_000_000;

  const mkBook = (yesAsk: number, size = 400): MarketBook => ({
    ts: CLOSE - 8_000,
    marketId: 'm1',
    yes: {
      ts: CLOSE - 8_000,
      bids: [{ price: yesAsk - 0.02, size }],
      asks: [{ price: yesAsk, size }],
    },
    no: {
      ts: CLOSE - 8_000,
      bids: [{ price: 1 - yesAsk - 0.02, size }],
      asks: [{ price: 1 - yesAsk, size }],
    },
  });

  const mkRecord = (over: Partial<MarketRecord> = {}): MarketRecord => ({
    market: {
      id: 'm1',
      slug: 'btc-updown-5m-1',
      question: 'up?',
      yesTokenId: 'y',
      noTokenId: 'n',
      openTime: CLOSE - 300_000,
      closeTime: CLOSE,
      strike: S0,
      tickSize: 0.01,
      minOrderShares: 5,
    },
    book: mkBook(0.88),
    strike: S0,
    strikeSource: 'observed',
    resolved: false,
    winner: null,
    openSpot: null, twapIntegral: 0,
    twapLastTs: 0,
    twapLastPrice: S0,
    closingPrice: null,
    ...over,
  });

  /** A window where Up is banked: 22 of 30 seconds ran $60 above the strike. */
  const lockedUp = (tau = 8, level = S0 + 60) =>
    lockInEstimate(
      lockInputs({
        secondsToExpiry: tau,
        underlying: level,
        realisedTailIntegral: level * (H - tau),
        realisedTailCoveredSec: H - tau,
        tailWeight: DEFAULT_LAST_ENTRY_CONFIG.tailWeight,
        tailWidth: DEFAULT_LAST_ENTRY_CONFIG.tailWidth,
        sdFloorUsd: DEFAULT_LAST_ENTRY_CONFIG.strategy.sdFloorUsd,
        maxProbability: DEFAULT_LAST_ENTRY_CONFIG.strategy.maxProbability,
      }),
    );

  const healthy = {
    basisUsd: 40,
    basisMadUsd: 2,
    basisSamples: 60,
    forecastAgeMs: 120,
    settlementAgeMs: 800,
    ready: true,
  };

  const inputs = (over: Partial<LateEntryInputs> = {}): LateEntryInputs => {
    const record = over.record ?? mkRecord();
    return {
      record,
      secondsToExpiry: 8,
      prices: impliedPrices(record.book as MarketBook),
      lock: lockedUp(),
      health: healthy,
      position: new Portfolio(10_000).position('m1').snapshot(0.5),
      msSinceLastEntry: Number.POSITIVE_INFINITY,
      fees: CRYPTO_FEES,
      config: { ...DEFAULT_LAST_ENTRY_CONFIG.strategy, enabled: true },
      sizing: SIZING,
      tickSize: DEFAULT_POLYMARKET.tickSize,
      ...over,
    };
  };

  it('buys the standing outcome when the book still prices a contest', () => {
    const d = planLateEntry(inputs());
    expect(d.blockedBy).toBeNull();
    expect(d.locked).toBe(true);
    expect(d.outcome).toBe('YES');
    expect(d.intent).not.toBeNull();
    expect(d.intent?.crossing).toBe(true);
    // Urgency 1 is what makes `shouldCross` refuse to demote it to a resting
    // order that would never fill in the seconds available.
    expect(d.intent?.urgency).toBe(1);
    expect(d.intent?.kind).toBe('alpha');
    expect(d.edge).toBeGreaterThan(DEFAULT_LAST_ENTRY_CONFIG.strategy.minEdge);
  });

  it('buys Down when the average is banked below the strike', () => {
    const d = planLateEntry(
      inputs({
        lock: lockedUp(8, S0 - 60),
        record: mkRecord({ book: mkBook(0.12) }),
        prices: impliedPrices(mkBook(0.12)),
      }),
    );
    expect(d.outcome).toBe('NO');
    expect(d.intent?.outcome).toBe('NO');
  });

  it('walks the book only as far as the edge survives', () => {
    const d = planLateEntry(inputs());
    const cfg = DEFAULT_LAST_ENTRY_CONFIG.strategy;
    expect(d.limitPrice).toBeGreaterThanOrEqual(0.88);
    // Worst price paid still leaves the required edge at the touch fee.
    expect(d.pWin - d.limitPrice).toBeGreaterThanOrEqual(cfg.minEdge - 1e-9);
  });

  it('refuses a strike it never observed', () => {
    const d = planLateEntry(inputs({ record: mkRecord({ strikeSource: 'pending' }) }));
    expect(d.intent).toBeNull();
    expect(d.locked).toBe(false);
    expect(d.blockedBy).toMatch(/not trusted/);
  });

  it('refuses when the realised window is full of holes', () => {
    const holed = lockInEstimate(
      lockInputs({
        secondsToExpiry: 8,
        underlying: S0 + 60,
        realisedTailIntegral: (S0 + 60) * 4,
        realisedTailCoveredSec: 4,
        sdFloorUsd: DEFAULT_LAST_ENTRY_CONFIG.strategy.sdFloorUsd,
        maxProbability: DEFAULT_LAST_ENTRY_CONFIG.strategy.maxProbability,
      }),
    );
    const d = planLateEntry(inputs({ lock: holed }));
    expect(d.intent).toBeNull();
    expect(d.locked).toBe(false);
    expect(d.blockedBy).toMatch(/covered/);
  });

  it('refuses a stale settlement feed', () => {
    const d = planLateEntry(inputs({ health: { ...healthy, settlementAgeMs: 9_000 } }));
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/settlement feed/);
  });

  it('refuses when the basis has stopped being slow-moving', () => {
    const d = planLateEntry(inputs({ health: { ...healthy, basisMadUsd: 90 } }));
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/basis moving/);
  });

  it('refuses a margin inside the noise band', () => {
    const d = planLateEntry(inputs({ lock: lockedUp(8, S0 + 1) }));
    expect(d.intent).toBeNull();
    expect(d.locked).toBe(false);
  });

  it('treats an implausible edge as a fault in its own state', () => {
    // A book at 0.05 against a model that says 0.97: no honest reading of the
    // same window produces that gap, so the strike is the thing to doubt.
    const book = mkBook(0.05);
    const d = planLateEntry(inputs({ record: mkRecord({ book }), prices: impliedPrices(book) }));
    expect(d.intent).toBeNull();
    expect(d.suspect).toBe(true);
    expect(d.locked).toBe(false);
    expect(d.blockedBy).toMatch(/believable/);
  });

  it('reports the outcome as locked even when the book offers no edge', () => {
    const book = mkBook(0.97);
    const d = planLateEntry(inputs({ record: mkRecord({ book }), prices: impliedPrices(book) }));
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/below/);
    // This is the signal the hedger reads: no trade, but not a coin flip either.
    expect(d.locked).toBe(true);
  });

  it('will not enter with too little time to fill, or before the window', () => {
    expect(planLateEntry(inputs({ secondsToExpiry: 1 })).blockedBy).toMatch(/too late/);
    expect(planLateEntry(inputs({ secondsToExpiry: 40 })).blockedBy).toMatch(/before the entry window/);
  });

  it('will not re-sweep before a round trip has elapsed', () => {
    // A crossing order is FAK and never tracked as resting, so without this the
    // same sweep goes out on every 250ms tick until a fill comes back.
    const d = planLateEntry(inputs({ msSinceLastEntry: 200 }));
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/cooldown/);
    // Still locked: the cooldown is about order plumbing, not about the outcome.
    expect(d.locked).toBe(true);
    expect(planLateEntry(inputs({ msSinceLastEntry: 2_000 })).intent).not.toBeNull();
  });

  it('treats a market it has never entered as off cooldown', () => {
    // `now - (undefined ?? -Infinity)` is +Infinity, not NaN: the first entry on
    // a market must not be blocked by a cooldown that never started.
    expect(planLateEntry(inputs({ msSinceLastEntry: Number.POSITIVE_INFINITY })).intent).not.toBeNull();
  });

  it('recovers a spread from the complementary leg when its own bid is gone', () => {
    // Live, this was every tick of an entry window: the leg being bought had an
    // ask but no bid, `impliedPrices` called that a spread of 1.00, and the
    // trade was refused. `1 - noAsk` is the same bid by another route.
    const oneSided: MarketBook = {
      ts: CLOSE - 8_000,
      marketId: 'm1',
      yes: { ts: CLOSE - 8_000, bids: [], asks: [{ price: 0.88, size: 400 }] },
      no: { ts: CLOSE - 8_000, bids: [{ price: 0.1, size: 400 }], asks: [{ price: 0.14, size: 400 }] },
    };
    const d = planLateEntry(inputs({ record: mkRecord({ book: oneSided }), prices: impliedPrices(oneSided) }));
    expect(d.blockedBy).toBeNull();
    expect(d.outcome).toBe('YES');
  });

  it('refuses when neither leg quotes a bid at all', () => {
    const dead: MarketBook = {
      ts: CLOSE - 8_000,
      marketId: 'm1',
      yes: { ts: CLOSE - 8_000, bids: [], asks: [{ price: 0.88, size: 400 }] },
      no: { ts: CLOSE - 8_000, bids: [], asks: [] },
    };
    const d = planLateEntry(inputs({ record: mkRecord({ book: dead }), prices: impliedPrices(dead) }));
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/no bid on either leg/);
    expect(d.locked).toBe(true);
  });

  it('judges the spread on the leg it is buying', () => {
    // Down is standing, so the trade is NO — and the YES leg has no bid, which
    // `impliedPrices` reports as a spread of 1.00. Gating on that would reject
    // every trade in the wings, which is where this strategy lives.
    const wingBook: MarketBook = {
      ts: CLOSE - 8_000,
      marketId: 'm1',
      yes: { ts: CLOSE - 8_000, bids: [], asks: [{ price: 0.14, size: 400 }] },
      no: { ts: CLOSE - 8_000, bids: [{ price: 0.84, size: 400 }], asks: [{ price: 0.86, size: 400 }] },
    };
    const d = planLateEntry(
      inputs({
        lock: lockedUp(8, S0 - 60),
        record: mkRecord({ book: wingBook }),
        prices: impliedPrices(wingBook),
      }),
    );
    expect(d.outcome).toBe('NO');
    expect(d.intent).not.toBeNull();
  });

  it('respects the notional cap, the share cap and the book', () => {
    const base = {
      pWin: 0.97,
      price: 0.88,
      feePerShare: 0.007,
      depth: 10_000,
      held: 0,
      spentUsd: 0,
      cfg: { ...DEFAULT_LAST_ENTRY_CONFIG.strategy, enabled: true },
      sizing: SIZING,
    };
    const capped = sizeLateEntry(base);
    expect(capped * 0.88).toBeLessThanOrEqual(DEFAULT_LAST_ENTRY_CONFIG.strategy.maxNotionalUsd);
    expect(capped).toBeLessThanOrEqual(DEFAULT_LAST_ENTRY_CONFIG.strategy.maxSharesPerMarket);

    expect(sizeLateEntry({ ...base, depth: 11 })).toBe(11);
    expect(sizeLateEntry({ ...base, held: DEFAULT_LAST_ENTRY_CONFIG.strategy.maxSharesPerMarket })).toBe(0);
  });

  it('does not size on a negative edge', () => {
    expect(
      sizeLateEntry({
        pWin: 0.8,
        price: 0.9,
        feePerShare: 0.006,
        depth: 1_000,
        held: 0,
        spentUsd: 0,
        cfg: { ...DEFAULT_LAST_ENTRY_CONFIG.strategy, enabled: true },
        sizing: SIZING,
      }),
    ).toBe(0);
  });

  it('is inert while disabled', () => {
    const d = planLateEntry(inputs({ config: { ...DEFAULT_LAST_ENTRY_CONFIG.strategy, enabled: false } }));
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/disabled/);
  });
});

describe('late entry — the strategy owns its own config shape', () => {
  it('carries its own parameters rather than borrowing a host bot’s', () => {
    expect(DEFAULT_LAST_ENTRY_CONFIG.strategy.enabled).toBe(true);
    // The entry window cannot open before the settlement average starts, or
    // there is nothing locked in to measure.
    expect(DEFAULT_LAST_ENTRY_CONFIG.strategy.maxSecondsToExpiry).toBeLessThanOrEqual(
      DEFAULT_LAST_ENTRY_CONFIG.twapWindowSec,
    );
  });
});

describe('contested entry — buying the side the book abandoned', () => {
  const CLOSE = 1_800_000_000_000;

  const mkBook = (yesAsk: number, size = 800): MarketBook => ({
    ts: CLOSE - 12_000,
    marketId: 'm1',
    yes: { ts: CLOSE - 12_000, bids: [{ price: yesAsk - 0.02, size }], asks: [{ price: yesAsk, size }] },
    no: { ts: CLOSE - 12_000, bids: [{ price: 1 - yesAsk - 0.02, size }], asks: [{ price: 1 - yesAsk, size }] },
  });

  const mkRecord = (over: Partial<MarketRecord> = {}): MarketRecord => ({
    market: {
      id: 'm1', slug: 'btc-updown-5m-1', question: 'up?', yesTokenId: 'y', noTokenId: 'n',
      openTime: CLOSE - 300_000, closeTime: CLOSE, strike: S0, tickSize: 0.01, minOrderShares: 5,
    },
    book: mkBook(0.85),
    strike: S0,
    strikeSource: 'observed',
    resolved: false, winner: null, openSpot: null, twapIntegral: 0, twapLastTs: 0, twapLastPrice: S0, closingPrice: null,
    ...over,
  });

  /** A window sitting on its strike: undecided, whatever spot is doing. */
  const tie = (tau = 12, level = S0 + 0.5) =>
    lockInEstimate(
      lockInputs({
        secondsToExpiry: tau,
        underlying: level,
        realisedTailIntegral: level * (H - tau),
        realisedTailCoveredSec: H - tau,
        tailWeight: DEFAULT_LAST_ENTRY_CONFIG.tailWeight,
        tailWidth: DEFAULT_LAST_ENTRY_CONFIG.tailWidth,
        sdFloorUsd: DEFAULT_LAST_ENTRY_CONFIG.contested.sdFloorUsd,
        maxProbability: DEFAULT_LAST_ENTRY_CONFIG.contested.maxProbability,
      }),
    );

  const healthy = {
    basisUsd: 40, basisMadUsd: 1, basisSamples: 60,
    forecastAgeMs: 120, settlementAgeMs: 800, ready: true,
  };

  const inputs = (over: Partial<ContestedEntryInputs> = {}): ContestedEntryInputs => {
    const record = over.record ?? mkRecord();
    return {
      record,
      secondsToExpiry: 12,
      prices: impliedPrices(record.book as MarketBook),
      lock: tie(),
      health: healthy,
      position: new Portfolio(10_000).position('m1').snapshot(0.5),
      msSinceLastEntry: Number.POSITIVE_INFINITY,
      fees: CRYPTO_FEES,
      // The entry band is pinned here rather than inherited: these cases are
      // about which side gets bought and why, and they should not start
      // failing because the band moved. Band behaviour has its own tests.
      config: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, minSecondsToExpiry: 2.5, maxSecondsToExpiry: 90 },
      sizing: SIZING,
      tickSize: 0.01,
      ...over,
    };
  };

  it('buys the cheap side when the book has run away from a coin flip', () => {
    // Model ~0.5, book 0.85 Up ⇒ Down is on offer at 0.15.
    const d = planContestedEntry(inputs());
    expect(d.blockedBy).toBeNull();
    expect(d.contested).toBe(true);
    expect(d.outcome).toBe('NO');
    expect(d.limitPrice).toBeLessThanOrEqual(DEFAULT_LAST_ENTRY_CONFIG.contested.maxEntryPrice);
    expect(d.edge).toBeGreaterThan(0.2);
    expect(d.intent?.crossing).toBe(true);
  });

  it('buys Up instead when the book has run the other way', () => {
    const book = mkBook(0.15);
    const d = planContestedEntry(inputs({ record: mkRecord({ book }), prices: impliedPrices(book) }));
    expect(d.outcome).toBe('YES');
  });

  it('refuses to buy the leg opposite one it already holds', () => {
    // The margin crosses zero constantly in near-ties, so the model flips side
    // mid-window. Acting on that leaves the bot long both legs, and a matched
    // pair redeems for $1 after paying two asks and two fees — a guaranteed
    // loss on the matched portion, which the journal hides by recording only
    // the last fill's outcome.
    const book = mkBook(0.85); // model ~0.5 vs book 0.85 ⇒ it wants NO
    const flat = planContestedEntry(inputs({ record: mkRecord({ book }), prices: impliedPrices(book) }));
    expect(flat.outcome).toBe('NO');

    const holdingYes = new Portfolio(10_000);
    holdingYes.applyFill({
      ts: 0, marketId: 'm1', outcome: 'YES', side: 'BUY', price: 0.2, qty: 100,
      fee: 0, orderClientId: 'x', liquidity: 'TAKER', tag: 't',
    });
    const d = planContestedEntry(
      inputs({
        record: mkRecord({ book }),
        prices: impliedPrices(book),
        position: holdingYes.position('m1').snapshot(0.5),
      }),
    );
    expect(d.intent).toBeNull();
    expect(d.outcome).not.toBe('NO');
  });

  it('still adds to the side it already holds', () => {
    const book = mkBook(0.85);
    const holdingNo = new Portfolio(10_000);
    holdingNo.applyFill({
      ts: 0, marketId: 'm1', outcome: 'NO', side: 'BUY', price: 0.15, qty: 50,
      fee: 0, orderClientId: 'x', liquidity: 'TAKER', tag: 't',
    });
    const d = planContestedEntry(
      inputs({
        record: mkRecord({ book }),
        prices: impliedPrices(book),
        position: holdingNo.position('m1').snapshot(0.5),
      }),
    );
    // Adding is not reversing: the guard must not freeze a position it opened.
    expect(d.outcome).toBe('NO');
    expect(d.blockedBy).toBeNull();
  });

  it('refuses a margin below the floor', () => {
    // With the side inverted the bot buys what the model does *not* favour, so
    // a window the model has no view on is a coin flip bought at the market's
    // price with a fee on top. The floor is what stops that.
    const cfgFloor = {
      ...DEFAULT_LAST_ENTRY_CONFIG.contested,
      minSecondsToExpiry: 2.5, maxSecondsToExpiry: 90,
      minMarginUsd: 2, maxMarginUsd: 0,
    };
    const thin = { ...tie(), marginUsd: 0.4, z: 0.2 };
    const d = planContestedEntry(inputs({ lock: thin, config: cfgFloor }));
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/below the \$2 floor/);

    // Above it, the same window is tradable.
    const solid = { ...tie(), marginUsd: 2.5, z: 0.2 };
    expect(planContestedEntry(inputs({ lock: solid, config: cfgFloor })).blockedBy).toBeNull();
  });

  it('treats a zero z-ceiling as no ceiling, leaving the floor in charge', () => {
    // A dollar floor against a z ceiling leaves only a narrow slot between
    // them; disabling the z gate is what makes "at least $2" mean that.
    const cfg = {
      ...DEFAULT_LAST_ENTRY_CONFIG.contested,
      minSecondsToExpiry: 2.5, maxSecondsToExpiry: 90,
      minMarginUsd: 2, maxMarginUsd: 0, maxLockZ: 0,
    };
    // |z| far above the old 1.2 ceiling, and a margin well past $2.
    const decided = { ...tie(), marginUsd: 12, z: 4.8 };
    const d = planContestedEntry(inputs({ lock: decided, config: cfg }));
    expect(String(d.blockedBy)).not.toMatch(/already decided/);
    // The floor still bites below it.
    const thin = { ...tie(), marginUsd: 0.5, z: 0.2 };
    expect(planContestedEntry(inputs({ lock: thin, config: cfg })).blockedBy).toMatch(/floor/);
  });

  it('treats a zero margin ceiling as no ceiling', () => {
    // A floor and a ceiling are alternatives; requiring both to be set would
    // mean inventing a number for whichever one is not wanted.
    const cfgNoCap = {
      ...DEFAULT_LAST_ENTRY_CONFIG.contested,
      minSecondsToExpiry: 2.5, maxSecondsToExpiry: 90, maxMarginUsd: 0, minMarginUsd: 0,
    };
    const wide = { ...tie(), marginUsd: 40, z: 0.3 };
    // Null is the stronger result — not blocked at all — so the assertion has
    // to tolerate it rather than demand a string to match against.
    expect(String(planContestedEntry(inputs({ lock: wide, config: cfgNoCap })).blockedBy)).not.toMatch(/too settled/);
  });

  it('caps the margin in dollars, not only in units of its own uncertainty', () => {
    // `maxLockZ` scales with the model's sd, so a wide sd lets a large margin
    // through while the z-score still reads "contested". Over recorded tape
    // that leak was the single worst bucket in the run. The dollar cap is the
    // same bound stated where an estimate cannot move it.
    const wide = { ...tie(), marginUsd: 12, z: 0.4 };
    const d = planContestedEntry(inputs({ lock: wide }));
    expect(d.blockedBy).toMatch(/margin \$12/);
    expect(d.intent).toBeNull();

    // Inside the cap, the same window is tradable again. Taken from the config
    // rather than written out, so tightening the cap does not silently turn
    // this into a second copy of the case above.
    const inside = { ...tie(), marginUsd: DEFAULT_LAST_ENTRY_CONFIG.contested.maxMarginUsd / 2, z: 0.4 };
    expect(planContestedEntry(inputs({ lock: inside })).blockedBy).toBeNull();
  });

  it('stands down once the outcome is actually decided', () => {
    // The mirror image of the decided-outcome path: a large |z| disqualifies.
    const decided = lockInEstimate(
      lockInputs({
        secondsToExpiry: 8,
        underlying: S0 + 80,
        realisedTailIntegral: (S0 + 80) * (H - 8),
        realisedTailCoveredSec: H - 8,
        sdFloorUsd: DEFAULT_LAST_ENTRY_CONFIG.contested.sdFloorUsd,
        maxProbability: DEFAULT_LAST_ENTRY_CONFIG.contested.maxProbability,
      }),
    );
    const d = planContestedEntry(inputs({ lock: decided }));
    expect(d.intent).toBeNull();
    expect(d.contested).toBe(false);
    expect(d.blockedBy).toMatch(/already decided|too settled/);
  });

  it('stops applying the price cap when the side is inverted', () => {
    // The cap bounds the leg the model picked. When the caller buys the other
    // one, that leg is never bought — so a 15c cap would only be a window
    // filter meaning "the opposite side must cost at least 85c".
    const book = mkBook(0.55); // cheapest side is 0.45, far above a 15c cap
    const capped = planContestedEntry(
      inputs({
        record: mkRecord({ book }), prices: impliedPrices(book),
        config: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, minSecondsToExpiry: 2.5, maxEntryPrice: 0.15, minEdge: 0.01 },
      }),
    );
    expect(capped.blockedBy).toMatch(/cap/);

    const inverted = planContestedEntry(
      inputs({
        record: mkRecord({ book }), prices: impliedPrices(book),
        config: {
          ...DEFAULT_LAST_ENTRY_CONFIG.contested,
          minSecondsToExpiry: 2.5, maxEntryPrice: 0.15, minEdge: 0.01, invertSide: true,
        },
      }),
    );
    // Past the cap and on to the next gate. Asserted as "not the cap" plus
    // "reached the edge check" rather than "produces an intent": the edge bar
    // is a separate control and this case is not about whether it clears.
    expect(inverted.blockedBy).not.toMatch(/cap/);
    expect(inverted.blockedBy).toMatch(/edge/);
  });

  it('refuses to pay above the price cap even with edge on the table', () => {
    // A book at 0.55/0.45 leaves a real edge against a 0.5 model, but the
    // cheapest side costs 0.45 — above the cap, so the asymmetry is gone.
    const book = mkBook(0.55);
    const d = planContestedEntry(
      inputs({
        record: mkRecord({ book }),
        prices: impliedPrices(book),
        config: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, minSecondsToExpiry: 2.5, maxEntryPrice: 0.4, minEdge: 0.01 },
      }),
    );
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/cap/);
    // Still contested: the state gates passed, only the price stopped it.
    expect(d.contested).toBe(true);
  });

  it('does not trade when the book agrees with the model', () => {
    // A 50/50 book against a 50/50 model. The price cap is lifted here so the
    // *edge* check is the one under test — otherwise the 0.40 cap fires first,
    // which is correct behaviour but a different assertion.
    const book = mkBook(0.5);
    const d = planContestedEntry(
      inputs({
        record: mkRecord({ book }),
        prices: impliedPrices(book),
        config: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, minSecondsToExpiry: 2.5, maxEntryPrice: 0.5 },
      }),
    );
    expect(d.intent).toBeNull();
    expect(d.blockedBy).toMatch(/book agrees/);
  });

  it('refuses a strike it never observed', () => {
    const d = planContestedEntry(inputs({ record: mkRecord({ strikeSource: 'pending' }) }));
    expect(d.intent).toBeNull();
    expect(d.contested).toBe(false);
    expect(d.blockedBy).toMatch(/not trusted/);
  });

  it('applies the same soundness gates as the other mode', () => {
    expect(planContestedEntry(inputs({ health: { ...healthy, settlementAgeMs: 9_000 } })).blockedBy)
      .toMatch(/settlement feed/);
    expect(planContestedEntry(inputs({ health: { ...healthy, basisMadUsd: 90 } })).blockedBy)
      .toMatch(/basis moving/);
  });

  it('sizes in dollars, because a share cap tuned for 0.90 would over-risk at 0.15', () => {
    const cfg = DEFAULT_LAST_ENTRY_CONFIG.contested;
    const shares = sizeContested({
      pWin: 0.5, price: 0.15, feePerShare: 0.0089,
      depth: 100_000, held: 0, spentUsd: 0, cfg, sizing: SIZING,
    });
    expect(shares * 0.15).toBeLessThanOrEqual(cfg.maxNotionalUsd + 0.15);
    // Kelly alone would ask for far more than the notional cap allows.
    expect(shares).toBeGreaterThan(100);
  });

  it('sizes to nothing without edge', () => {
    expect(
      sizeContested({
        pWin: 0.3, price: 0.5, feePerShare: 0.017,
        depth: 1_000, held: 0, spentUsd: 0,
        cfg: DEFAULT_LAST_ENTRY_CONFIG.contested, sizing: SIZING,
      }),
    ).toBe(0);
  });
});

describe('contested entry — the TWAP margin is priced into the decision', () => {
  const CLOSE = 1_800_000_000_000;
  // Band, margin cap and price cap all pinned: this block is about how the
  // margin's *direction* is priced into the decision. Its cases use a $2 lean
  // and a 20c side, so inheriting the live gates would make them fail on
  // "too settled" and "above the cap" — correct behaviour, different tests.
  const cfg = {
    ...DEFAULT_LAST_ENTRY_CONFIG.contested,
    minSecondsToExpiry: 2.5,
    maxSecondsToExpiry: 90,
    maxMarginUsd: 3,
    maxEntryPrice: 0.4,
  };

  const book = (yesAsk: number, size = 800): MarketBook => ({
    ts: CLOSE - 12_000, marketId: 'm1',
    yes: { ts: 0, bids: [{ price: yesAsk - 0.02, size }], asks: [{ price: yesAsk, size }] },
    no: { ts: 0, bids: [{ price: 1 - yesAsk - 0.02, size }], asks: [{ price: 1 - yesAsk, size }] },
  });

  const rec = (b: MarketBook): MarketRecord => ({
    market: {
      id: 'm1', slug: 's', question: '', yesTokenId: 'y', noTokenId: 'n',
      openTime: CLOSE - 300_000, closeTime: CLOSE, strike: S0, tickSize: 0.01, minOrderShares: 5,
    },
    book: b, strike: S0, strikeSource: 'observed', resolved: false, winner: null,
    openSpot: null, twapIntegral: 0, twapLastTs: 0, twapLastPrice: S0, closingPrice: null,
  });

  /** A window leaning `lean` dollars, still inside the contested band. */
  const leaning = (lean: number, tau = 12) =>
    lockInEstimate(
      lockInputs({
        secondsToExpiry: tau, underlying: S0 + lean,
        realisedTailIntegral: (S0 + lean) * (H - tau), realisedTailCoveredSec: H - tau,
        tailWeight: cfg.tailWeight ?? 0.12, tailWidth: 2.2,
        sdFloorUsd: cfg.sdFloorUsd, maxProbability: cfg.maxProbability,
      }),
    );

  const plan = (lean: number, yesAsk: number, over: Partial<ContestedEntryInputs> = {}) => {
    const b = book(yesAsk);
    return planContestedEntry({
      record: rec(b), secondsToExpiry: 12, prices: impliedPrices(b), lock: leaning(lean),
      health: { basisUsd: 0, basisMadUsd: 1, basisSamples: 60, forecastAgeMs: 120, settlementAgeMs: 800, ready: true },
      position: new Portfolio(10_000).position('m1').snapshot(0.5),
      msSinceLastEntry: Number.POSITIVE_INFINITY, fees: CRYPTO_FEES,
      config: cfg, sizing: SIZING, tickSize: 0.01, ...over,
    });
  };

  it('names the margin direction in the order it sends', () => {
    // Margin leans UP; the book has run to Up, so the cheap side is Down —
    // buying it is a bet the remaining average reverses the lean.
    const d = plan(+0.5, 0.85);
    expect(d.outcome).toBe('NO');
    expect(d.intent?.reason).toMatch(/AGAINST it/);
  });

  it('says so when the trade agrees with the lean', () => {
    const d = plan(+0.5, 0.15);
    expect(d.outcome).toBe('YES');
    expect(d.intent?.reason).toMatch(/with it/);
  });

  it('demands more edge to fight the lean than to follow it', () => {
    // Same |lean|, same book distance — only the direction differs, so any
    // difference in what clears is the surcharge doing its job.
    const strict = { ...cfg, minEdge: 0.10, againstMarginExtraEdge: 0.25 };
    const against = plan(+0.5, 0.72, { config: strict });
    const withIt = plan(-0.5, 0.72, { config: strict });
    expect(withIt.outcome).toBe('NO');
    expect(withIt.intent).not.toBeNull();
    expect(against.intent).toBeNull();
    expect(against.blockedBy).toMatch(/against a \$0\.5 margin/);
  });

  it('ranks the two sides by what each has to beat, not by raw edge', () => {
    // With a punitive surcharge the against-margin side can hold the larger raw
    // edge and still lose to the side that actually clears its own bar.
    const d = plan(+0.5, 0.62, { config: { ...cfg, minEdge: 0.02, againstMarginExtraEdge: 0.9 } });
    expect(d.outcome).not.toBe('NO');
  });

  it('leaves the surcharge off by default for the aligned side', () => {
    expect(cfg.againstMarginExtraEdge).toBeGreaterThan(0);
    const d = plan(-2, 0.80);
    // Margin leans DOWN and the cheap side is DOWN: aligned, no surcharge.
    expect(d.outcome).toBe('NO');
    expect(d.intent).not.toBeNull();
  });
});

describe('the notional cap binds across the window, not per order', () => {
  const cfg = { ...DEFAULT_LAST_ENTRY_CONFIG.contested, maxNotionalUsd: 150, maxSharesPerMarket: 5_000 };
  const size = (spentUsd: number) =>
    sizeContested({ pWin: 0.5, price: 0.25, feePerShare: 0.013, depth: 100_000, held: 0, spentUsd, cfg, sizing: SIZING });

  it('shrinks each order by what the window has already spent', () => {
    const first = size(0);
    expect(first * 0.25).toBeLessThanOrEqual(150 + 0.25);
    // After $100 of that budget is gone, only $50 of room is left.
    expect(size(100) * 0.25).toBeLessThanOrEqual(50 + 0.25);
    expect(size(100)).toBeLessThan(first);
  });

  it('refuses to add once the window budget is spent', () => {
    // Measured live before this fix: four orders each under the cap spent
    // $422 in one window — 2.8x — and that window produced the largest loss.
    expect(size(150)).toBe(0);
    expect(size(400)).toBe(0);
  });
});

describe('a missing spend must never disable the cap', () => {
  it('treats a non-finite spend as zero rather than NaN', () => {
    // `Math.min(x, NaN)` is NaN, so an unset spend would *remove* the limit
    // instead of tightening it — the opposite of what a cap is for.
    const cfg = { ...DEFAULT_LAST_ENTRY_CONFIG.contested, maxNotionalUsd: 150 };
    const n = sizeContested({
      pWin: 0.5, price: 0.25, feePerShare: 0.013, depth: 100_000, held: 0,
      spentUsd: undefined as unknown as number, cfg, sizing: SIZING,
    });
    expect(Number.isFinite(n)).toBe(true);
    expect(n * 0.25).toBeLessThanOrEqual(150 + 0.25);
  });
});

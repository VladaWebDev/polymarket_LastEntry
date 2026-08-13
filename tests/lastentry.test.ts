import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/core/clock.js';
import type { BinaryMarket, MarketBook, MarketEvent, OrderBook } from '../src/core/types.js';
import { PaperGateway } from '../src/execution/paperGateway.js';
import { DEFAULT_PAPER_FILL } from '../src/config/venues.js';
import { LastEntryBot } from '../src/lastentry/bot.js';
import {
  DEFAULT_LAST_ENTRY_CONFIG,
  loadLastEntryConfig,
  validateLastEntryConfig,
  type LastEntryBotConfig,
} from '../src/lastentry/config.js';
import { summarise, type JournalEntry } from '../src/lastentry/journal.js';
import { LastEntryRisk } from '../src/lastentry/risk.js';
import { RealisedVolatility } from '../src/lastentry/volatility.js';
import type { DataFeed, FeedHealth } from '../src/data/types.js';

const H = 30;
const S0 = 100_000;

// --------------------------------------------------------------------------

describe('realised volatility', () => {
  const opts = {
    halfLifeSec: 60,
    sampleMs: 1_000,
    minPerSqrtSec: 1e-6,
    maxPerSqrtSec: 1,
    safetyMultiplier: 1,
  };

  it('reports the ceiling until it has enough grid points', () => {
    const v = new RealisedVolatility(opts);
    v.observe(0, S0);
    v.observe(1_000, S0 * 1.0001);
    expect(v.ready).toBe(false);
    // Erring high while cold means "do not trade", not "trade confidently".
    expect(v.perSqrtSec()).toBe(opts.maxPerSqrtSec);
  });

  it('recovers a known constant volatility', () => {
    const v = new RealisedVolatility(opts);
    const sigma = 2e-4;
    let price = S0;
    // Deterministic alternating moves of exactly sigma per second: realised
    // vol of that path is sigma by construction.
    for (let i = 0; i <= 400; i++) {
      v.observe(i * 1_000, price);
      price *= Math.exp(i % 2 === 0 ? sigma : -sigma);
    }
    expect(v.ready).toBe(true);
    expect(v.perSqrtSec()).toBeCloseTo(sigma, 5);
  });

  it('ignores samples inside one grid step', () => {
    const v = new RealisedVolatility(opts);
    for (let i = 0; i <= 100; i++) v.observe(i * 1_000, S0);
    const before = v.sampleCount;
    for (let k = 0; k < 50; k++) v.observe(100_000 + k, S0 * 1.05);
    expect(v.sampleCount).toBe(before);
  });

  it('normalises a late sample by its own elapsed time', () => {
    // The same log return over 4s must read as a smaller per-second variance
    // than over 1s, or a slow tape looks like a violent one.
    const fast = new RealisedVolatility(opts);
    const slow = new RealisedVolatility(opts);
    for (let i = 0; i <= 200; i++) {
      fast.observe(i * 1_000, S0 * Math.exp(i % 2 === 0 ? 2e-4 : 0));
      slow.observe(i * 4_000, S0 * Math.exp(i % 2 === 0 ? 2e-4 : 0));
    }
    expect(slow.perSqrtSec()).toBeLessThan(fast.perSqrtSec());
  });

  it('applies the safety multiplier and the clamp', () => {
    const v = new RealisedVolatility({ ...opts, safetyMultiplier: 2, maxPerSqrtSec: 3e-4 });
    let price = S0;
    for (let i = 0; i <= 200; i++) {
      v.observe(i * 1_000, price);
      price *= Math.exp(i % 2 === 0 ? 2e-4 : -2e-4);
    }
    // 2e-4 doubled would be 4e-4, clamped to the ceiling.
    expect(v.perSqrtSec()).toBeCloseTo(3e-4, 9);
  });
});

// --------------------------------------------------------------------------

describe('risk gate', () => {
  const limits = { maxDailyLossUsd: 100, maxConsecutiveLosses: 3, lossCooldownMs: 60_000 };

  it('allows trading from a standing start', () => {
    expect(new LastEntryRisk(limits, 0).check(0).allowed).toBe(true);
  });

  it('pauses after a run of losses, and the pause expires', () => {
    const r = new LastEntryRisk(limits, 0);
    r.settle(-5, 0);
    r.settle(-5, 1_000);
    expect(r.check(2_000).allowed).toBe(true);
    r.settle(-5, 2_000);
    const blocked = r.check(3_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.allowed === false && blocked.reason).toMatch(/in a row/);
    // A timeout, not a latch — the streak counter can only clear on a win, and
    // a latch would need a restart to release.
    expect(r.check(70_000).allowed).toBe(true);
  });

  it('clears the streak on a win', () => {
    const r = new LastEntryRisk(limits, 0);
    r.settle(-5, 0);
    r.settle(-5, 1);
    r.settle(+9, 2);
    r.settle(-5, 3);
    expect(r.check(4).allowed).toBe(true);
    expect(r.status(4).consecutiveLosses).toBe(1);
  });

  it('stops on the daily loss limit', () => {
    const r = new LastEntryRisk(limits, 0);
    r.settle(-100, 0);
    const v = r.check(1);
    expect(v.allowed).toBe(false);
    expect(v.allowed === false && v.reason).toMatch(/daily loss/);
  });

  it('resets the daily loss at UTC midnight but keeps the streak', () => {
    const r = new LastEntryRisk(limits, 0);
    r.settle(-100, 0);
    const nextDay = 86_400_000 + 1_000;
    expect(r.check(nextDay).allowed).toBe(true);
    expect(r.status(nextDay).realisedUsd).toBe(0);
    // Whatever broke the model does not care what time it is.
    expect(r.status(nextDay).consecutiveLosses).toBe(1);
  });

  it('latches on the kill switch', () => {
    const r = new LastEntryRisk(limits, 0);
    r.kill('operator');
    const v = r.check(10_000_000);
    expect(v.allowed).toBe(false);
    expect(v.allowed === false && v.reason).toMatch(/kill switch/);
  });
});

// --------------------------------------------------------------------------

describe('journal summary', () => {
  const entry = (over: Partial<JournalEntry>): JournalEntry => ({
    closeTime: 0, slug: 's', marketId: 'm', closedAt: '', strike: S0, strikeSource: 'observed',
    decidedAtTau: 8, expectedSettlement: S0, marginUsd: 10, flipMoveUsd: -37, lockedFraction: 0.7,
    coverage: 1, pUp: 0.97, sigmaPerSqrtSec: 2e-4, basisUsd: -65, marketImplied: 0.9,
    traded: false, outcome: null, shares: 0, avgPrice: null, feesUsd: 0, blockedBy: null,
    suspect: false, winner: 'YES', settlementValue: S0, pnlUsd: 0, modelCorrect: null,
    ...over,
  });

  it('scores model accuracy over declined windows too', () => {
    // The windows it passed on are half the calibration: a strategy that never
    // fires is indistinguishable from a broken one without them.
    const s = summarise([
      entry({ modelCorrect: true, traded: false }),
      entry({ modelCorrect: true, traded: false }),
      entry({ modelCorrect: false, traded: false }),
      entry({ modelCorrect: true, traded: true, pnlUsd: 6, feesUsd: 0.4 }),
    ]);
    expect(s.windows).toBe(4);
    expect(s.traded).toBe(1);
    expect(s.lockedWindows).toBe(4);
    expect(s.modelAccuracy).toBeCloseTo(0.75, 9);
  });

  it('excludes windows the model never committed on', () => {
    const s = summarise([entry({ modelCorrect: null }), entry({ modelCorrect: true })]);
    expect(s.lockedWindows).toBe(1);
    expect(s.modelAccuracy).toBe(1);
  });

  it('sums P&L and fees over traded windows only', () => {
    const s = summarise([
      entry({ traded: true, pnlUsd: 10, feesUsd: 1 }),
      entry({ traded: true, pnlUsd: -50, feesUsd: 1 }),
      entry({ traded: false, pnlUsd: 999, feesUsd: 999 }),
    ]);
    expect(s.pnlUsd).toBe(-40);
    expect(s.feesUsd).toBe(2);
    expect(s.wins).toBe(1);
    expect(s.losses).toBe(1);
  });

  it('reports no accuracy rather than 0 when nothing was scored', () => {
    expect(summarise([]).modelAccuracy).toBeNull();
  });
});

// --------------------------------------------------------------------------

describe('configuration', () => {
  const withOracle = (over: Record<string, unknown> = {}) =>
    loadLastEntryConfig(
      { chainlink: { apiKey: 'k', userSecret: 's', settlementStreamId: 'id', spotStreamId: 'spot' }, ...over } as never,
      {},
    );

  it('loads the shipped defaults once an oracle is configured', () => {
    expect(() => withOracle()).not.toThrow();
  });

  it('refuses to run without the settlement oracle', () => {
    // Without it the bot would price the strike off Binance and report the
    // basis as edge.
    expect(() => loadLastEntryConfig({}, {})).toThrow(/settlement series is not optional/);
  });

  it('refuses an entry window that opens before the average does', () => {
    expect(() => withOracle({ strategyMode: 'decided', strategy: { maxSecondsToExpiry: 60 } })).toThrow(
      /twapWindowSec/,
    );
    // Contested may run outside the averaging window — there `E[X(T)] = S(t)`
    // is a forecast, not an absence of information — so its bound is the
    // window length, not the TWAP window.
    expect(() => withOracle({ contested: { maxSecondsToExpiry: 60 } })).not.toThrow();
    expect(() => withOracle({ contested: { maxSecondsToExpiry: 400 } })).toThrow(/window length/);
  });

  it('refuses a share cap below the venue minimum', () => {
    // The per-window caps live with the mode's other parameters; `money` is the
    // session-level stop.
    expect(() => withOracle({ strategyMode: 'decided', strategy: { maxSharesPerMarket: 1 } })).toThrow(
      /minOrderShares/,
    );
    expect(() => withOracle({ contested: { maxSharesPerMarket: 1 } })).toThrow(/minOrderShares/);
  });

  it('requires a journal path', () => {
    expect(() => withOracle({ journalPath: '' })).toThrow(/cannot be scored/);
  });

  it('requires the spot stream when the model integrates chainlink', () => {
    // Without it there is no underlying to integrate. Only checked for that
    // pairing — under the Binance default the oracle spot stream is a chart
    // series, and its absence costs a line on a graph, not the model.
    expect(() =>
      loadLastEntryConfig(
        {
          chainlink: { apiKey: 'k', userSecret: 's', settlementStreamId: 'id' },
          spotSource: 'chainlink',
          contested: { maxForecastAgeMs: 5_000 },
        } as never,
        {},
      ),
    ).toThrow(/spotStreamId/);
  });

  it('defaults the model to Binance, which is 100ms against the oracle 1 Hz', () => {
    expect(DEFAULT_LAST_ENTRY_CONFIG.spotSource).toBe('binance');
  });

  it('requires a signer for live mode', () => {
    expect(() => withOracle({ mode: 'live' })).toThrow(/privateKey/);
  });

  it('ships enabled — the bot is the strategy, not a flag on one', () => {
    expect(DEFAULT_LAST_ENTRY_CONFIG.contested.enabled).toBe(true);
    expect(DEFAULT_LAST_ENTRY_CONFIG.mode).toBe('paper');
  });

  it('defaults to the contested trade', () => {
    expect(DEFAULT_LAST_ENTRY_CONFIG.strategyMode).toBe('contested');
  });

  it('refuses to pay above half for a contested side', () => {
    // Break-even accuracy equals the entry price. Above 0.5 the asymmetry the
    // whole mode rests on inverts.
    expect(() => withOracle({ contested: { maxEntryPrice: 0.6 } })).toThrow(/asymmetry/);
  });

  it('pins the TWAP window to the venue’s 30s stream', () => {
    expect(DEFAULT_LAST_ENTRY_CONFIG.twapWindowSec).toBe(30);
  });

  it('collects every problem rather than failing on the first', () => {
    const errors = validateLastEntryConfig({
      ...DEFAULT_LAST_ENTRY_CONFIG,
      journalPath: '',
      money: { ...DEFAULT_LAST_ENTRY_CONFIG.money, bankrollUsd: -1 },
    } as LastEntryBotConfig);
    expect(errors.length).toBeGreaterThan(2);
  });
});

// --------------------------------------------------------------------------

/** A feed the test drives by hand. */
class ScriptedFeed implements DataFeed {
  readonly name = 'scripted';
  private handler: ((e: MarketEvent) => void) | null = null;
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  onEvent(h: (e: MarketEvent) => void): void {
    this.handler = h;
  }
  emit(e: MarketEvent): void {
    this.handler?.(e);
  }
  health(): FeedHealth {
    return { name: this.name, connected: true, lastMessageAt: 0, reconnects: 0, errors: 0, stale: false };
  }
}

describe('LastEntryBot — end to end on a scripted window', () => {
  const OPEN = 1_800_000_000_000;
  const CLOSE = OPEN + 300_000;

  const market: BinaryMarket = {
    id: '0xabcdef0123', slug: 'btc-updown-5m-test', question: 'up?',
    yesTokenId: 'y', noTokenId: 'n', openTime: OPEN, closeTime: CLOSE,
    strike: null, tickSize: 0.01, minOrderShares: 5,
  };

  const depth = (ts: number, price: number): OrderBook => ({
    ts, bids: [{ price: price - 0.5, size: 10 }], asks: [{ price: price + 0.5, size: 10 }],
  });

  const pmBook = (ts: number, yesAsk: number): MarketBook => ({
    ts, marketId: market.id,
    yes: { ts, bids: [{ price: yesAsk - 0.02, size: 500 }], asks: [{ price: yesAsk, size: 500 }] },
    no: { ts, bids: [{ price: 1 - yesAsk - 0.02, size: 500 }], asks: [{ price: 1 - yesAsk, size: 500 }] },
  });

  function build(over: Partial<LastEntryBotConfig> = {}) {
    // Before the warm-up loop's first sample: the tracker needs ~30s of
    // forecast history before an oracle report can measure the basis at all.
    const clock = new ManualClock(OPEN - 120_000);
    const feed = new ScriptedFeed();
    const dir = mkdtempSync(join(tmpdir(), 'le-'));
    const journalPath = join(dir, 'journal.jsonl');
    const config: LastEntryBotConfig = {
      ...DEFAULT_LAST_ENTRY_CONFIG,
      // These scenarios exercise the decided-outcome trade; the shipped default
      // is now `contested`, which is the opposite bet on the same measurement.
      strategyMode: 'decided',
      journalPath,
      // Must be redirected too, or a test run appends simulated windows to the
      // live archive and the next real start restores them as history.
      trailPath: join(dir, 'trails.jsonl'),
      chainlink: { ...DEFAULT_LAST_ENTRY_CONFIG.chainlink, apiKey: 'k', userSecret: 's', settlementStreamId: 'i' },
      ...over,
    };
    const gateway = new PaperGateway({
      clock,
      execution: { ...DEFAULT_PAPER_FILL, paperLatencyMs: 0 },
      polymarket: config.polymarket,
    });
    const bot = new LastEntryBot({
      config, clock, feed, gateway,
      onBookForGateway: (b) => gateway.onBook(b),
    });
    return { bot, feed, clock, gateway, journalPath, config };
  }

  /**
   * Drive one window. `path` returns the underlying at a given second offset
   * from the open; the oracle publishes its 30s trailing mean.
   */
  async function runWindow(
    h: ReturnType<typeof build>,
    path: (sec: number) => number,
    yesAsk: number,
  ): Promise<void> {
    const { bot, feed, clock } = h;
    feed.emit({ type: 'pmMarket', ts: clock.now(), market });

    // 90s of pre-open history so the basis and the vol estimate are warm.
    for (let t = -90; t < 0; t += 0.1) {
      const ts = OPEN + t * 1000;
      clock.setTime(ts);
      feed.emit({ type: 'book', ts, book: depth(ts, path(t)) });
      if (Number.isInteger(Math.round(t * 10) / 10) && Math.abs(t % 1) < 1e-9) {
        feed.emit({ type: 'reference', ts, price: trailingMean(path, t), source: 'test' });
      }
    }

    for (let t = 0; t <= 300; t += 0.25) {
      const ts = OPEN + t * 1000;
      clock.setTime(ts);
      feed.emit({ type: 'book', ts, book: depth(ts, path(t)) });
      if (Math.abs(t % 1) < 1e-9) {
        feed.emit({ type: 'reference', ts, price: trailingMean(path, t), source: 'test' });
      }
      feed.emit({ type: 'pmBook', ts, book: pmBook(ts, yesAsk) });
      await bot.tick();
    }
    // One tick past the close to settle.
    clock.setTime(CLOSE + 500);
    await bot.tick();
  }

  /** The oracle's value: the 30s trailing mean of the underlying. */
  function trailingMean(path: (sec: number) => number, at: number): number {
    let acc = 0;
    const n = 60;
    for (let k = 0; k < n; k++) acc += path(at - H + (k * H) / n);
    return acc / n;
  }

  it('buys the standing outcome and holds it through settlement', async () => {
    const h = build();
    // Rises to +$120 by t=200 and stays there: Up is banked well before close.
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));
    // Book stuck at 0.80 while the model is at its cap — the disagreement.
    await runWindow(h, path, 0.8);

    const summary = h.bot.summary();
    expect(summary.windows).toBe(1);
    expect(summary.traded).toBe(1);
    expect(summary.modelAccuracy).toBe(1);
    expect(summary.pnlUsd).toBeGreaterThan(0);

    const journal = readFileSync(h.journalPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as JournalEntry);
    expect(journal).toHaveLength(1);
    const e = journal[0] as JournalEntry;
    expect(e.traded).toBe(true);
    expect(e.outcome).toBe('YES');
    expect(e.winner).toBe('YES');
    expect(e.modelCorrect).toBe(true);
    // The position was carried into settlement, not unwound.
    expect(e.shares).toBeGreaterThan(0);
    expect(e.coverage).toBeGreaterThan(0.95);
  });

  it('journals a declined window with the reason, not silence', async () => {
    const h = build();
    // Flat on the strike: nothing is locked in, so it must stand down.
    const path = () => S0;
    await runWindow(h, path, 0.5);

    const journal = readFileSync(h.journalPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as JournalEntry);
    expect(journal).toHaveLength(1);
    const e = journal[0] as JournalEntry;
    expect(e.traded).toBe(false);
    expect(e.blockedBy).toBeTruthy();
    expect(h.bot.summary().traded).toBe(0);
  });

  it('does not trade when the book already agrees', async () => {
    const h = build();
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));
    // Book at 0.99: the lock-in is real but there is no edge left in it.
    await runWindow(h, path, 0.99);
    expect(h.bot.summary().traded).toBe(0);
    const e = JSON.parse(readFileSync(h.journalPath, 'utf8').trim()) as JournalEntry;
    expect(e.blockedBy).toMatch(/edge/);
    // Still scored: the model committed, so this window counts toward accuracy.
    expect(e.modelCorrect).toBe(true);
  });

  it('refuses the whole window when the strike was never observed', async () => {
    const h = build();
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));
    // Feed the market only after its open, so the strike is unobservable.
    h.clock.setTime(OPEN + 120_000);
    h.feed.emit({ type: 'pmMarket', ts: h.clock.now(), market });
    for (let t = 120; t <= 300; t += 0.25) {
      const ts = OPEN + t * 1000;
      h.clock.setTime(ts);
      h.feed.emit({ type: 'book', ts, book: depth(ts, path(t)) });
      if (Math.abs(t % 1) < 1e-9) h.feed.emit({ type: 'reference', ts, price: trailingMean(path, t), source: 'test' });
      h.feed.emit({ type: 'pmBook', ts, book: pmBook(ts, 0.8) });
      await h.bot.tick();
    }
    expect(h.bot.summary().traded).toBe(0);
  });

  it('makes an entry wait until its intent has stood for minStableMs', async () => {
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));

    const quick = build({ minStableMs: 0 });
    await runWindow(quick, path, 0.8);
    const a = JSON.parse(readFileSync(quick.journalPath, 'utf8').trim()) as JournalEntry;

    const settled = build({ minStableMs: 3_000 });
    await runWindow(settled, path, 0.8);
    const b = JSON.parse(readFileSync(settled.journalPath, 'utf8').trim()) as JournalEntry;

    // Both still trade — the settling period delays an entry, it does not
    // cancel one whose view actually holds.
    expect(a.traded).toBe(true);
    expect(b.traded).toBe(true);
    // ...but the settled one enters strictly later in the window.
    expect(b.decidedAtTau as number).toBeLessThan(a.decidedAtTau as number);
    expect((a.decidedAtTau as number) - (b.decidedAtTau as number)).toBeGreaterThanOrEqual(2.9);
  });

  it('never enters on a view that has not been held', async () => {
    // A settling period longer than the entry band can never be satisfied, so
    // nothing may go out — the gate has to be able to refuse, not merely delay.
    const h = build({ minStableMs: 60_000 });
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));
    await runWindow(h, path, 0.8);
    expect(h.bot.summary().traded).toBe(0);
    const e = JSON.parse(readFileSync(h.journalPath, 'utf8').trim()) as JournalEntry;
    expect(e.blockedBy).toMatch(/settling/);
    // Still scored: the model reached a view, it simply never stood long enough.
    expect(e.modelCorrect).toBe(true);
  });

  it('scores a shadow on the same windows without ever trading it', async () => {
    const h = build({
      strategyMode: 'contested',
      // A shadow that can never enter isolates the one property that matters:
      // it must be scored on the same windows, and it must not touch the book.
      shadow: { enabled: true, label: 'never', overrides: { minEdge: 0.99 } },
    });
    // A window sitting on its strike, which is what contested mode trades: a
    // large move would be refused by the margin cap and prove nothing.
    const path = () => S0;
    await runWindow(h, path, 0.8);

    const shadow = h.bot.shadowSummary();
    expect(shadow).not.toBeNull();
    expect(shadow?.label).toBe('never');
    expect(shadow?.windows).toBeGreaterThan(0);
    expect(shadow?.traded).toBe(0);
    expect(shadow?.pnlUsd).toBe(0);
    // The live side is entirely unaffected by the shadow's existence.
    const solo = build({ strategyMode: 'contested', shadow: { enabled: false, label: '', overrides: {} } });
    await runWindow(solo, path, 0.8);
    expect(solo.bot.shadowSummary()).toBeNull();
    expect(h.bot.summary().pnlUsd).toBeCloseTo(solo.bot.summary().pnlUsd, 6);
    expect(h.bot.summary().traded).toBe(solo.bot.summary().traded);
  });

  it('lets the shadow reach a different verdict from the live strategy', async () => {
    // Same windows, one setting apart: the shadow must be able to trade where
    // the live side does not, or it is measuring nothing.
    const h = build({
      strategyMode: 'contested',
      contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, minEdge: 0.99 },
      shadow: { enabled: true, label: 'looser', overrides: { minEdge: 0.01 } },
    });
    const path = () => S0;
    await runWindow(h, path, 0.8);
    expect(h.bot.summary().traded).toBe(0);
    expect(h.bot.shadowSummary()?.traded).toBeGreaterThan(0);
  });

  it('stops opening positions once the risk gate trips', async () => {
    const h = build({
      money: { ...DEFAULT_LAST_ENTRY_CONFIG.money, maxDailyLossUsd: 0.01 },
    });
    h.bot.kill('test');
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));
    await runWindow(h, path, 0.8);
    expect(h.bot.summary().traded).toBe(0);
    // Still journalled: a stop that also blinds you to the strategy's behaviour
    // costs more than it saves.
    const e = JSON.parse(readFileSync(h.journalPath, 'utf8').trim()) as JournalEntry;
    expect(e.blockedBy).toMatch(/kill switch/);
    expect(e.modelCorrect).toBe(true);
  });
});

describe('scoring the contested trade', () => {
  const e = (over: Partial<JournalEntry>): JournalEntry => ({
    closeTime: 0, slug: 's', marketId: 'm', closedAt: '', strike: 64000, strikeSource: 'observed',
    decidedAtTau: 12, expectedSettlement: 64000, marginUsd: 0.5, flipMoveUsd: -1.5, lockedFraction: 0.6,
    coverage: 1, pUp: 0.57, sigmaPerSqrtSec: 2e-5, basisUsd: 0, marketImplied: 0.85,
    traded: false, outcome: null, shares: 0, avgPrice: null, feesUsd: 0, blockedBy: null,
    suspect: false, winner: 'YES', settlementValue: 64000, pnlUsd: 0,
    modelCorrect: null, tradedSideWon: null, ...over,
  });

  it('scores the side bought, not the side the model nominally favoured', () => {
    // The contested case: model leans YES, the bot buys NO because NO is cheap.
    // `modelCorrect` says the model was right; the position still lost.
    const s = summarise([
      e({ traded: true, outcome: 'NO', winner: 'YES', shares: 100, avgPrice: 0.15,
          pnlUsd: -15, modelCorrect: true, tradedSideWon: false }),
    ]);
    expect(s.modelAccuracy).toBe(1);
    expect(s.tradedWinRate).toBe(0);
  });

  it('reports break-even as the share-weighted entry price', () => {
    const s = summarise([
      e({ traded: true, shares: 100, avgPrice: 0.20, pnlUsd: 80, tradedSideWon: true }),
      e({ traded: true, shares: 300, avgPrice: 0.40, pnlUsd: -120, tradedSideWon: false }),
    ]);
    // (100*0.20 + 300*0.40) / 400 = 0.35 — weighted by size, not by window.
    expect(s.breakEvenPrice).toBeCloseTo(0.35, 9);
    expect(s.tradedWinRate).toBeCloseTo(0.5, 9);
  });

  it('is null rather than zero before anything settles', () => {
    expect(summarise([e({})]).tradedWinRate).toBeNull();
    expect(summarise([e({})]).breakEvenPrice).toBeNull();
  });
});

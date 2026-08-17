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
  liveModeBlockers,
  loadLastEntryConfig,
  validateLastEntryConfig,
  type LastEntryBotConfig,
} from '../src/lastentry/config.js';
import { aggregateTraded, summarise, type JournalEntry } from '../src/lastentry/journal.js';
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

describe('live mode refuses to start unless it is meant to', () => {
  const live = (over: Partial<LastEntryBotConfig> = {}): LastEntryBotConfig => ({
    ...DEFAULT_LAST_ENTRY_CONFIG,
    mode: 'live',
    polymarket: {
      ...DEFAULT_LAST_ENTRY_CONFIG.polymarket,
      privateKey: '0x' + 'a'.repeat(64), apiKey: 'k', apiSecret: 's',
      apiPassphrase: 'p', funderAddress: '0x' + 'b'.repeat(40),
    },
    money: { ...DEFAULT_LAST_ENTRY_CONFIG.money, maxLiveNotionalUsd: 25 },
    contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, maxNotionalUsd: 25 },
    liveConfirmed: true,
    ...over,
  });

  const KEY = '0x' + 'a'.repeat(64);

  it('rejects credentials left as the .env.example placeholder', () => {
    // A copied-but-unedited .env satisfies a truthiness check while producing
    // auth failures at the venue — the one thing this gate exists to catch.
    const errs = liveModeBlockers(live({
      polymarket: {
        ...DEFAULT_LAST_ENTRY_CONFIG.polymarket,
        privateKey: KEY, apiKey: '<value>', apiSecret: '<value>',
        apiPassphrase: '<value>', funderAddress: '0x' + 'b'.repeat(40),
      },
    }));
    expect(errs.filter((e) => e.includes('placeholder'))).toHaveLength(3);
  });

  it('rejects a malformed private key rather than failing at the first order', () => {
    const errs = liveModeBlockers(live({
      polymarket: {
        ...DEFAULT_LAST_ENTRY_CONFIG.polymarket,
        privateKey: `${KEY}xyz`, apiKey: 'k', apiSecret: 's',
        apiPassphrase: 'p', funderAddress: '0x' + 'b'.repeat(40),
      },
    }));
    expect(errs.join(' ')).toMatch(/privateKey is malformed/);
    // The length is named, the key never is.
    expect(errs.join(' ')).not.toContain(KEY);
  });

  it('rejects a funder address that is not an address', () => {
    const errs = liveModeBlockers(live({
      polymarket: {
        ...DEFAULT_LAST_ENTRY_CONFIG.polymarket,
        privateKey: KEY, apiKey: 'k', apiSecret: 's', apiPassphrase: 'p', funderAddress: '0xnope',
      },
    }));
    expect(errs.join(' ')).toMatch(/not a 20-byte hex address/);
  });

  it('gives a live session its own record files', () => {
    // Paper and live otherwise share one journal, interleaved with nothing to
    // tell them apart — and the journal is recovered at startup, so a live run
    // would open with paper's P&L as its own balance.
    // Both need the oracle credentials, or validation fails before the paths
    // are even reached.
    const env = {
      PM_PRIVATE_KEY: '0x' + 'a'.repeat(64), PM_API_KEY: 'k', PM_API_SECRET: 's',
      PM_API_PASSPHRASE: 'p', PM_FUNDER_ADDRESS: '0x' + 'b'.repeat(40),
      CHAINLINK_API_KEY: 'k', CHAINLINK_USER_SECRET: 's', CHAINLINK_BTC_TWAP60S_STREAM_ID: 'id',
    } as NodeJS.ProcessEnv;
    const paper = loadLastEntryConfig({ mode: 'paper' } as never, env);
    const liveCfg = loadLastEntryConfig({ mode: 'live', liveConfirmed: true } as never, env);
    for (const k of ['journalPath', 'trailPath', 'shadowPath', 'shadowTrailPath'] as const) {
      expect(liveCfg[k], k).not.toBe(paper[k]);
      expect(liveCfg[k], k).toMatch(/\.live\.jsonl$/);
    }
  });

  it('says nothing about a paper session', () => {
    expect(liveModeBlockers({ ...DEFAULT_LAST_ENTRY_CONFIG, mode: 'paper' })).toEqual([]);
  });

  it('accepts a fully configured, confirmed live run', () => {
    expect(liveModeBlockers(live())).toEqual([]);
  });

  it('demands an explicit confirmation, not just the mode flag', () => {
    // `mode` is settable from a config file; a stale one must not be able to
    // start spending on its own.
    expect(liveModeBlockers(live({ liveConfirmed: false })).join(' ')).toMatch(/confirm-live/);
  });

  it('refuses when the strategy cap exceeds the live ceiling', () => {
    // Tuning the strategy against a backtest must not raise real-money risk
    // as a side effect.
    const cfg = live({ contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, maxNotionalUsd: 150 } });
    expect(liveModeBlockers(cfg).join(' ')).toMatch(/exceeds the live cap/);
  });

  it('refuses a daily stop that can never fire', () => {
    const cfg = live({ money: { ...DEFAULT_LAST_ENTRY_CONFIG.money, maxLiveNotionalUsd: 25, maxDailyLossUsd: 99_999 } });
    expect(liveModeBlockers(cfg).join(' ')).toMatch(/can never fire/);
  });

  it('reports every blocker at once, not one per restart', () => {
    const cfg = live({
      liveConfirmed: false,
      polymarket: { ...DEFAULT_LAST_ENTRY_CONFIG.polymarket, funderAddress: undefined },
      contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, maxNotionalUsd: 150 },
    });
    expect(liveModeBlockers(cfg).length).toBeGreaterThanOrEqual(3);
  });
});

describe('traded aggregate — what the comparison table reports', () => {
  const e = (over: Partial<JournalEntry>): JournalEntry => ({
    closeTime: 0, slug: 's', marketId: 'm', closedAt: '', strike: S0, strikeSource: 'observed',
    decidedAtTau: 8, expectedSettlement: S0, marginUsd: 1, flipMoveUsd: -3, lockedFraction: 0.7,
    coverage: 1, pUp: 0.6, sigmaPerSqrtSec: 2e-4, basisUsd: 0, marketImplied: 0.8,
    traded: true, outcome: 'NO', shares: 100, avgPrice: 0.2, feesUsd: 1, blockedBy: null,
    suspect: false, winner: 'NO', settlementValue: S0, pnlUsd: 80, modelCorrect: null,
    tradedSideWon: true, ...over,
  });

  it('scores the position, not the window', () => {
    // `summarise` calls a window won when its P&L is positive; a *position* is
    // won when the side bought settled. In contested mode they disagree.
    const a = aggregateTraded([
      e({ tradedSideWon: true, pnlUsd: 80, feesUsd: 1 }),
      e({ tradedSideWon: false, pnlUsd: -20, feesUsd: 1 }),
    ]);
    expect(a.trades).toBe(2);
    expect(a.wins).toBe(1);
    expect(a.losses).toBe(1);
    expect(a.netPnlUsd).toBeCloseTo(80 - 1 - 20 - 1, 9);
  });

  it('weights the break-even price by shares, not by trade', () => {
    // A $150 window and a $15 one must not count equally: the figure is what
    // the *stake* had to beat.
    const a = aggregateTraded([
      e({ shares: 900, avgPrice: 0.1 }),
      e({ shares: 100, avgPrice: 0.9 }),
    ]);
    expect(a.avgPrice).toBeCloseTo((900 * 0.1 + 100 * 0.9) / 1000, 9);
  });

  it('ignores windows it never traded', () => {
    const a = aggregateTraded([e({}), e({ traded: false, shares: 0, avgPrice: null, pnlUsd: 999 })]);
    expect(a.trades).toBe(1);
    expect(a.netPnlUsd).toBeCloseTo(79, 9);
  });

  it('reports no rate rather than zero when nothing is scored', () => {
    const a = aggregateTraded([]);
    expect(a.winRate).toBeNull();
    expect(a.avgPrice).toBeNull();
  });
});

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
    expect(() => withOracle({ strategyMode: 'decided', strategy: { maxSecondsToExpiry: 90 } })).toThrow(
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

  it('pins the TWAP window to the venue’s 60s stream', () => {
    // Not a preference: the market description names its resolution source as
    // `btc-usd-twap-60s-streams`. Settling against the 30s stream disagreed
    // with the venue on 5 of 45 recent windows — every one a near-tie, which
    // is the only regime this bot enters.
    expect(DEFAULT_LAST_ENTRY_CONFIG.twapWindowSec).toBe(60);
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
      shadowPath: join(dir, 'shadow.jsonl'),
      shadowTrailPath: join(dir, 'shadow-trails.jsonl'),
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
      shadow: { enabled: true, label: 'never', mode: 'config' as const, overrides: { minEdge: 0.99 } },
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
    const solo = build({ strategyMode: 'contested', shadow: { enabled: false, label: '', mode: 'config' as const, overrides: {} } });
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
      shadow: { enabled: true, label: 'looser', mode: 'config' as const, overrides: { minEdge: 0.01 } },
    });
    const path = () => S0;
    await runWindow(h, path, 0.8);
    expect(h.bot.summary().traded).toBe(0);
    expect(h.bot.shadowSummary()?.traded).toBeGreaterThan(0);
  });

  it('recovers the journal, its P&L and its risk state across a restart', async () => {
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));
    const first = build();
    await runWindow(first, path, 0.8);
    const before = first.bot.summary();
    expect(before.windows).toBe(1);
    const equityBefore = first.bot.equityUsd(CLOSE + 1);

    // A new process against the same files: same journal, same paths.
    const second = build({ journalPath: first.journalPath });
    const after = second.bot.summary();
    expect(after.windows).toBe(before.windows);
    expect(after.traded).toBe(before.traded);
    expect(after.pnlUsd).toBeCloseTo(before.pnlUsd, 6);
    // Equity must carry the recovered loss, or a restart reads as having
    // undone it — the portfolio alone only knows the fills it saw.
    expect(second.bot.equityUsd(CLOSE + 1)).toBeCloseTo(equityBefore, 6);
  });

  it('does not let a restart clear a daily-loss stop', async () => {
    const path = (sec: number) => S0 + 120 * Math.min(1, Math.max(0, sec / 200));
    const first = build();
    await runWindow(first, path, 0.8);
    const journal = JSON.parse(readFileSync(first.journalPath, 'utf8').trim()) as JournalEntry;
    // Only meaningful if that window actually lost money.
    expect(journal.traded).toBe(true);

    // A limit smaller than the loss already taken must still be tripped by a
    // fresh process, or the stop is defeated by bouncing the bot.
    const second = build({
      journalPath: first.journalPath,
      money: { ...DEFAULT_LAST_ENTRY_CONFIG.money, maxDailyLossUsd: Math.abs(journal.pnlUsd) / 2 },
    });
    const status = second.bot.riskStatus(journal.closeTime + 1_000);
    // Net of fees: the fee was paid and belongs in the day's realised loss.
    expect(status.realisedUsd).toBeCloseTo(journal.pnlUsd - journal.feesUsd, 6);
  });

  it('starts clean when there is no history to recover', () => {
    const h = build({ journalPath: join(mkdtempSync(join(tmpdir(), 'le-')), 'absent.jsonl') });
    expect(h.bot.summary().windows).toBe(0);
    expect(h.bot.equityUsd(0)).toBeCloseTo(DEFAULT_LAST_ENTRY_CONFIG.money.bankrollUsd, 6);
  });

  it('mirrors the live entry onto the opposite side', async () => {
    const h = build({
      strategyMode: 'contested',
      shadow: { enabled: true, label: 'reverse', mode: 'mirror' as const, overrides: {} },
    });
    const path = () => S0;
    await runWindow(h, path, 0.8);

    const live = JSON.parse(readFileSync(h.journalPath, 'utf8').trim()) as JournalEntry;
    const sh = h.bot.shadowSummary();
    expect(live.traded).toBe(true);
    expect(sh?.traded).toBe(1);
    // Opposite side of whatever the live bot bought, and scored the other way.
    const mirrored = h.bot.shadowWindows(10)[0];
    expect(mirrored?.outcome).not.toBe(live.outcome);
    expect(mirrored?.won).toBe(!live.tradedSideWon);
    // Same notional cap, not the same share count: the other leg costs about
    // `1 - price`, so matching shares would stake several times the money.
    const staked = (mirrored?.avgPrice ?? 0) * (mirrored?.shares ?? 0);
    expect(staked).toBeLessThanOrEqual(DEFAULT_LAST_ENTRY_CONFIG.contested.maxNotionalUsd + 0.01);
  });

  it('does not mirror a window the live bot stayed out of', async () => {
    const h = build({
      strategyMode: 'contested',
      contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, minEdge: 0.99 },
      shadow: { enabled: true, label: 'reverse', mode: 'mirror' as const, overrides: {} },
    });
    await runWindow(h, () => S0, 0.8);
    expect(h.bot.summary().traded).toBe(0);
    expect(h.bot.shadowSummary()?.traded).toBe(0);
    expect(h.bot.shadowWindows(10)[0]?.blockedBy).toMatch(/live did not want a side/);
  });

  it('mirrors without waiting out the settling period', async () => {
    // A settling period longer than the whole band stops the live side from
    // ever sending. The mirror acts on the model's view rather than on that
    // order, so it must still enter — which is the only way to show it is not
    // inheriting the delay.
    const h = build({
      strategyMode: 'contested',
      // Longer than the whole 2.5-90s band, so the live side can never satisfy
      // it. A 60s period would now be satisfiable inside a 90s band.
      minStableMs: 200_000,
      shadow: { enabled: true, label: 'reverse', mode: 'mirror' as const, overrides: {} },
    });
    await runWindow(h, () => S0, 0.8);
    expect(h.bot.summary().traded).toBe(0);
    expect(h.bot.shadowSummary()?.traded).toBe(1);
  });

  it('does not move the shadow P&L while a position is merely open', async () => {
    // The live side is scored from its journal, which gains a row only at
    // settlement. If the shadow books its entry fee immediately the two are on
    // different bases mid-window and the comparison drifts against it.
    const h = build({
      strategyMode: 'contested',
      shadow: { enabled: true, label: 'reverse', mode: 'mirror' as const, overrides: {} },
    });
    const { bot, feed, clock } = h;
    feed.emit({ type: 'pmMarket', ts: clock.now(), market });
    for (let t = -90; t < 0; t += 0.1) {
      const ts = OPEN + t * 1000;
      clock.setTime(ts);
      feed.emit({ type: 'book', ts, book: depth(ts, S0) });
      if (Math.abs(t % 1) < 1e-9) feed.emit({ type: 'reference', ts, price: S0, source: 'test' });
    }
    // Run to just before the close, so a position is open but nothing settled.
    for (let t = 0; t <= 296; t += 0.25) {
      const ts = OPEN + t * 1000;
      clock.setTime(ts);
      feed.emit({ type: 'book', ts, book: depth(ts, S0) });
      if (Math.abs(t % 1) < 1e-9) feed.emit({ type: 'reference', ts, price: S0, source: 'test' });
      feed.emit({ type: 'pmBook', ts, book: pmBook(ts, 0.8) });
      await bot.tick();
    }
    const open = bot.shadowSummary();
    expect(open?.traded).toBeGreaterThan(0);
    expect(open?.feesUsd).toBeGreaterThan(0);
    // Fees paid, position held, nothing resolved — P&L must still read zero.
    expect(open?.pnlUsd).toBe(0);
  });

  it('buys the opposite leg when invertSide is on', async () => {
    const base = {
      strategyMode: 'contested' as const,
      // A mirror shadow beside an inverted live side is circular, so the two
      // are not allowed together; this run has no shadow.
      shadow: { enabled: false, label: '', mode: 'config' as const, overrides: {} },
    };
    const plain = build(base);
    await runWindow(plain, () => S0, 0.8);
    const a = JSON.parse(readFileSync(plain.journalPath, 'utf8').trim()) as JournalEntry;

    const flipped = build({
      ...base,
      contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, invertSide: true },
    });
    await runWindow(flipped, () => S0, 0.8);
    const b = JSON.parse(readFileSync(flipped.journalPath, 'utf8').trim()) as JournalEntry;

    expect(a.traded).toBe(true);
    expect(b.traded).toBe(true);
    expect(b.outcome).not.toBe(a.outcome);
    // The opposite leg costs about `1 - price`, so the same notional buys far
    // fewer shares. Carrying the original size across would stake several
    // times the money.
    expect(b.avgPrice as number).toBeGreaterThan(a.avgPrice as number);
    expect(b.shares).toBeLessThan(a.shares);
    const staked = (b.avgPrice as number) * b.shares;
    expect(staked).toBeLessThanOrEqual(DEFAULT_LAST_ENTRY_CONFIG.contested.maxNotionalUsd + 0.01);
  });

  it('refuses an inverted live side beside a mirror shadow', () => {
    // The shadow would mirror an already-inverted side, which is the original
    // strategy again — two names for one position, and a meaningless compare.
    const errs = validateLastEntryConfig({
      ...DEFAULT_LAST_ENTRY_CONFIG,
      contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, invertSide: true },
      shadow: { enabled: true, label: 'reverse', mode: 'mirror', overrides: {} },
    } as LastEntryBotConfig);
    expect(errs.join(' ')).toMatch(/circular/);
  });

  it('keeps the shadow fixed when the live gates are retuned', async () => {
    // A baseline that moves whenever live is adjusted measures nothing, so
    // `inheritLive: false` has to hold the shadow still.
    const pinned = {
      enabled: true,
      label: 'baseline',
      mode: 'config' as const,
      inheritLive: false,
      overrides: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, maxEntryPrice: 0.4, minSecondsToExpiry: 2.5 },
    };
    const loose = build({ strategyMode: 'contested', shadow: pinned });
    await runWindow(loose, () => S0, 0.8);
    const a = loose.bot.shadowSummary();

    // Same shadow, but the *live* side is retuned to something that cannot
    // trade at all. The shadow must be unmoved.
    const tightLive = build({
      strategyMode: 'contested',
      contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, maxEntryPrice: 0.02, minEdge: 0.99 },
      shadow: pinned,
    });
    await runWindow(tightLive, () => S0, 0.8);
    const b = tightLive.bot.shadowSummary();

    expect(tightLive.bot.summary().traded).toBe(0);
    expect(loose.bot.summary().traded).toBeGreaterThan(0);
    expect(b?.traded).toBe(a?.traded);
    expect(b?.stakedUsd).toBeCloseTo(a?.stakedUsd ?? 0, 6);
  });

  it('moves the shadow with live when it is meant to inherit', async () => {
    // The other half of the switch: a shadow that is a *variant* of live
    // should track it, or the one field under test is not the only difference.
    const inheriting = {
      enabled: true, label: 'variant', mode: 'config' as const,
      inheritLive: true, overrides: {},
    };
    const h = build({
      strategyMode: 'contested',
      contested: { ...DEFAULT_LAST_ENTRY_CONFIG.contested, minEdge: 0.99 },
      shadow: inheriting,
    });
    await runWindow(h, () => S0, 0.8);
    // Live cannot trade, and the shadow inherited the same impossible edge.
    expect(h.bot.summary().traded).toBe(0);
    expect(h.bot.shadowSummary()?.traded).toBe(0);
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

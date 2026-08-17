/**
 * The last-entry bot.
 *
 * One job: in the final seconds of a BTC 5-minute Up/Down window, work out
 * which side the 30-second settlement TWAP has already committed to, and buy it
 * if the book has not caught up.
 *
 * ```
 *   feeds ──▶ strike (write-once) ──▶ settlement underlying ──▶ lock-in ──▶ buy ──▶ hold
 * ```
 *
 * **What this bot does not have, and why.** It is not a smaller version of the
 * hedge bot; it is a different program that happens to trade the same venue:
 *
 * | absent | because |
 * |---|---|
 * | feature engine | the model is arithmetic over prices that already printed — momentum, order flow and regime say nothing about an average that is 80% fixed |
 * | hedging | the position is *meant* to be directional and carried into settlement; hedging it converts a near-certain \$1 into a certain \$1 and pays two taker fees to do it |
 * | resting orders / ladders | there is no time to be filled passively, and a resting order captures only the wrong half of an informational edge |
 * | market blend | the whole trade is a disagreement with the book; shrinking toward it erases the position being taken |
 * | mid-window entries | before the averaging window opens, nothing is locked in and this bot has no opinion |
 *
 * What it does have is a journal. See `journal.ts`.
 */

import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { nullLogger } from '../core/logger.js';
import type { Fill, MarketBook, MarketEvent, OrderBook, OrderRequest, Outcome } from '../core/types.js';
import { MarketRegistry, type MarketRecord } from '../data/marketRegistry.js';
import { SettlementTracker } from '../data/settlementTracker.js';
import type { DataFeed } from '../data/types.js';
import { StrikeBackfiller, type StrikeResolver } from '../data/strikeBackfiller.js';
import { ChartHistory, type ChartSeries } from '../dashboard/history.js';
import type { ExchangeGateway } from '../execution/types.js';
import { Portfolio } from '../portfolio/inventory.js';
import { impliedPrices, type FeeModel } from '../strategy/edge.js';
import { planContestedEntry, type ContestedEntryDecision } from '../strategy/contestedEntry.js';
import { planLateEntry, type LateEntryDecision } from '../strategy/lateEntry.js';
import { lockInEstimate, type LockInResult } from '../strategy/lockIn.js';
import { DEFAULT_LAST_ENTRY_CONFIG, type LastEntryBotConfig } from './config.js';
import { aggregateTraded, Journal, JOURNAL_VIEW_ROWS, loadJournal, readJournalPage, summarise, type JournalEntry, type JournalSummary } from './journal.js';
import { LastEntryRisk } from './risk.js';
import { TrailArchive, TrailStore, TRAIL_WINDOWS, type WindowTrail } from './trail.js';
import { appendShadow, loadShadow, ShadowRun, walkAsksWithin, type ShadowSummary, type ShadowWindow } from './shadow.js';
import { RealisedVolatility } from './volatility.js';

export interface LastEntryBotDeps {
  readonly config: LastEntryBotConfig;
  readonly clock: Clock;
  readonly feed: DataFeed;
  readonly gateway: ExchangeGateway;
  readonly logger?: Logger;
  /**
   * Resolves the settlement series at a past instant, so a process that starts
   * mid-window can recover that window's strike instead of sitting it out.
   *
   * Passed as a function rather than a built backfiller because the registry it
   * needs is owned by this class — handing in the collaborator would mean
   * constructing it against a registry that does not exist yet.
   */
  readonly resolveStrikeAt?: StrikeResolver;
  /** Paper gateways need books pushed to them to run their fill model. */
  readonly onBookForGateway?: (book: MarketBook) => void;
}

/**
 * The two modes' decisions, reduced to what everything downstream needs.
 *
 * `locked` means different things in each — "the outcome is decided" for the
 * decided mode, "the outcome is genuinely open" for the contested one — but in
 * both it answers the same operational question: did the model reach a view it
 * was willing to act on. The hedge exemption and the journal both key off that.
 */
export interface EntryDecision {
  readonly intent: LateEntryDecision['intent'];
  readonly blockedBy: string | null;
  readonly locked: boolean;
  readonly suspect: boolean;
  readonly outcome: Outcome | null;
  readonly pWin: number;
  readonly edge: number;
  readonly shares: number;
}

const fromLate = (d: LateEntryDecision): EntryDecision => ({
  intent: d.intent,
  blockedBy: d.blockedBy,
  locked: d.locked,
  suspect: d.suspect,
  outcome: d.outcome,
  pWin: d.pWin,
  edge: d.edge,
  shares: d.shares,
});

const fromContested = (d: ContestedEntryDecision): EntryDecision => ({
  intent: d.intent,
  blockedBy: d.blockedBy,
  // "Contested" is the contested mode's equivalent of a settled view: the model
  // has established the window is open, which is the thing it acts on.
  locked: d.contested,
  suspect: false,
  outcome: d.outcome,
  pWin: d.pWin,
  edge: d.edge,
  shares: d.shares,
});

/** What the bot concluded about one market on one tick, for display. */
export interface WindowView {
  readonly slug: string;
  /** The venue's own name for this market, verbatim. */
  readonly question: string;
  readonly openTime: number;
  readonly closeTime: number;
  readonly secondsToExpiry: number;
  readonly strike: number | null;
  readonly lock: LockInResult | null;
  readonly decision: EntryDecision | null;
  readonly marketImplied: number | null;
  /**
   * `S(t) - S(0)` on the **Chainlink** spot series — how far spot has moved
   * since this window opened.
   *
   * Both ends come from the oracle's spot stream, never the model's Binance
   * input: same-series differencing is what cancels the ~$66 venue basis, and
   * it is why this is safe to read as a move. Null until the opening spot is
   * known — see {@link MarketRecord.openSpot}.
   */
  readonly spotMarginUsd: number | null;
  /**
   * `X(t) - X(0)` on the **Chainlink 30s-TWAP** series — the margin as it
   * stands right now, on the exact quantity that settles the contract.
   *
   * Distinct from the model's `lock.marginUsd`, which is `E[X(T)] - X(0)`: a
   * *forecast* of where the average lands at the close. This one is measured,
   * carries no reconstruction error, and answers "which way does this settle if
   * it closes this instant?" — so the two are shown side by side rather than
   * one standing in for the other.
   */
  readonly twapMarginUsd: number | null;
  readonly heldShares: number;
  readonly heldOutcome: Outcome | null;
}

/** The best decision seen during a window, kept so the journal can record it. */
interface WindowMemory {
  tau: number;
  /** The tick fell inside the entry window, so the decision was a real one. */
  actionable: boolean;
  /**
   * This reading is the one an order was sent on.
   *
   * Pinned once set. `lockedFraction` climbs monotonically through a window, so
   * without this the last tick always won and the journal recorded the state at
   * the *close* — a contested entry taken at `model 0.55` was filed as
   * `model 0.97`, which reads as the bot having traded nonsense.
   */
  traded: boolean;
  lock: LockInResult;
  marketImplied: number | null;
  sigma: number;
  basisUsd: number;
  blockedBy: string | null;
  suspect: boolean;
}

export class LastEntryBot {
  /**
   * Public because a live gateway resolves outcome tokens against it, and that
   * gateway has to be constructed before this bot exists.
   */
  readonly registry: MarketRegistry;
  private readonly strikeBackfiller: StrikeBackfiller | undefined;
  private readonly tracker: SettlementTracker;
  private readonly volatility: RealisedVolatility;
  private readonly portfolio: Portfolio;
  private readonly risk: LastEntryRisk;
  private readonly journal: Journal;
  private readonly history = new ChartHistory();
  private readonly trail = new TrailStore();
  private readonly trailArchive: TrailArchive;
  private readonly fees: FeeModel;

  /** Best (most locked-in) reading seen per market, for the journal. */
  private readonly memory = new Map<string, WindowMemory>();
  private readonly lastEntryAt = new Map<string, number>();
  /**
   * When the current intent first stood, per market, and for which side.
   *
   * Cleared the moment the bot stops wanting to enter, so the duration is
   * always an *unbroken* run rather than a total across the window.
   */
  private readonly intentSince = new Map<string, { since: number; outcome: Outcome }>();
  /**
   * The side this window is committed to, from the moment an order is *sent*.
   *
   * The planner already refuses to buy opposite a held position, but a fill
   * takes ~120ms to come back and the loop runs at 4 Hz, so between sending and
   * filling the position still reads flat and the opposite leg passes the
   * check. That race is how the bot ended up long both legs in 3 of 23 windows
   * on tape. Committing on the send, not on the fill, closes it.
   */
  private readonly committedSide = new Map<string, Outcome>();
  /** The alternative configuration, scored alongside but never traded. */
  private readonly shadow: ShadowRun | null;
  /** The shadow's own trail, kept and persisted the same way the live one is. */
  private readonly shadowTrail = new TrailStore();
  private readonly shadowTrailArchive: TrailArchive;
  /**
   * Realised P&L from windows that settled before this process started.
   *
   * Carried separately because the portfolio only knows about fills it saw:
   * equity would otherwise report a full bankroll on a session that is down,
   * and a restart would read as having undone the losses.
   */
  private recoveredPnlUsd = 0;
  /**
   * The live side's totals over **every** window on file.
   *
   * Cached and recomputed on settlement: the comparison table needs the same
   * denominator the shadow reports itself on, and reading the journal on each
   * 4 Hz frame to get it would be hundreds of file reads for a number that
   * changes once per window.
   */
  private liveAggregate = aggregateTraded([]);
  /**
   * The session panel's figures, over every window on file.
   *
   * `summarise(this.entries)` covers only what this process recovered at
   * startup plus what it has seen since — so the Session panel counted a
   * different set of windows than the comparison table beside it, and the two
   * disagreed on the same session.
   */
  private fullSummary: JournalSummary | null = null;
  private readonly fillsByMarket = new Map<string, { shares: number; cost: number; fees: number; outcome: Outcome }>();
  private readonly entries: JournalEntry[] = [];

  private loopTimer: number | null = null;
  private ticking = false;
  private running = false;
  private lastReferencePrice = 0;
  /** Newest value of the series the model integrates. */
  private lastForecastMid = 0;
  /** Newest Chainlink spot, for the chart only — never fed to the model. */
  private lastChainlinkSpot = 0;
  private views: WindowView[] = [];
  private orderSeq = 0;

  constructor(private readonly deps: LastEntryBotDeps) {
    const cfg = deps.config;
    this.registry = new MarketRegistry(this.log.child('registry'), {
      // A window whose averaging period has already begun cannot be joined:
      // part of the settlement average happened at prices we never saw, and no
      // amount of care recovers them.
      minJoinSec: cfg.twapWindowSec + 15,
      maxBookAgeMs: cfg.polymarket.maxBookAgeMs,
    });
    this.tracker = new SettlementTracker({
      twapWindowSec: cfg.twapWindowSec,
      settlementIsTwap: true,
    });
    this.volatility = new RealisedVolatility(cfg.volatility);
    this.portfolio = new Portfolio(cfg.money.bankrollUsd);
    this.risk = new LastEntryRisk(cfg.money, deps.clock.now());
    this.journal = new Journal(cfg.journalPath, this.log.child('journal'));
    this.trailArchive = new TrailArchive(cfg.trailPath, this.log.child('trail'));
    this.shadowTrailArchive = new TrailArchive(cfg.shadowTrailPath, this.log.child('shadow-trail'));
    for (const t of this.shadowTrailArchive.load(TRAIL_WINDOWS)) this.shadowTrail.restore(t);
    // History, not a fresh start. The windows resolved and the money moved;
    // only the process memory went away, so it is read back rather than zeroed.
    const past = loadJournal(cfg.journalPath, JOURNAL_VIEW_ROWS);
    for (const e of past) {
      this.entries.push(e);
      if (e.traded) this.recoveredPnlUsd += e.pnlUsd - e.feesUsd;
      // Replayed with their real timestamps, so the daily-loss total and the
      // consecutive-loss streak survive a restart — resetting them would let a
      // stop be cleared by bouncing the process — while any cooldown is judged
      // against elapsed wall-clock and has usually already expired.
      if (e.traded) this.risk.settle(e.pnlUsd - e.feesUsd, e.closeTime);
    }
    this.refreshTotals(cfg.journalPath);
    if (past.length > 0) {
      this.log.info('journal recovered', {
        windows: past.length,
        pnl: round2(this.recoveredPnlUsd),
        path: cfg.journalPath,
      });
    }

    this.shadow = cfg.shadow.enabled
      ? new ShadowRun(
          cfg.shadow.label,
          // A shadow that inherits the live gates cannot serve as a baseline:
          // retuning live moves both sides and the comparison measures nothing.
          {
            ...(cfg.shadow.inheritLive ? cfg.contested : DEFAULT_LAST_ENTRY_CONFIG.contested),
            ...cfg.shadow.overrides,
          },
          cfg.money.bankrollUsd,
          cfg.minStableMs,
          cfg.money,
          deps.clock.now(),
          cfg.shadow.mode,
          this.shadowTrail,
        )
      : null;
    if (this.shadow) {
      const rows = loadShadow(cfg.shadowPath, JOURNAL_VIEW_ROWS);
      if (rows.length > 0) {
        this.shadow.hydrate(rows);
        this.log.info('shadow recovered', { windows: rows.length, path: cfg.shadowPath });
      }
    }
    // Restored before the first window so a restart mid-session does not blank
    // the popup for every window that came before it.
    const restored = this.trailArchive.load(TRAIL_WINDOWS);
    for (const t of restored) this.trail.restore(t);
    if (restored.length > 0) {
      this.log.info('decision trails restored', { windows: restored.length, path: cfg.trailPath });
    }
    this.fees = {
      takerRate: cfg.polymarket.takerFeeRate,
      makerRate: cfg.polymarket.makerFeeRate,
      makerRebateRate: cfg.polymarket.makerRebateRate,
    };

    this.strikeBackfiller = deps.resolveStrikeAt
      ? new StrikeBackfiller({
          registry: this.registry,
          resolveStrikeAt: deps.resolveStrikeAt,
          clock: deps.clock,
          logger: this.log.child('strike-backfill'),
        })
      : undefined;

    deps.gateway.onFill((fill) => this.onFill(fill));
    deps.feed.onEvent((event) => this.onEvent(event));
  }

  private get log(): Logger {
    return this.deps.logger ?? nullLogger;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.deps.feed.start();
    this.loopTimer = this.deps.clock.setInterval(() => void this.tick(), this.deps.config.loopIntervalMs);
    this.log.info('last-entry bot started', {
      mode: this.deps.config.mode,
      window: `${this.deps.config.strategy.minSecondsToExpiry}-${this.deps.config.strategy.maxSecondsToExpiry}s`,
      journal: this.deps.config.journalPath,
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.loopTimer !== null) this.deps.clock.clearTimer(this.loopTimer);
    this.loopTimer = null;
    await this.deps.gateway.cancelAll();
    await this.deps.feed.stop();
    this.log.info('last-entry bot stopped');
  }

  /**
   * One observation of the underlying the settlement TWAP averages.
   *
   * Whichever series supplies it, this is the single place that feeds the
   * realised integral, the volatility estimate and the chart — so the three can
   * never end up on different series.
   */
  private observeSpot(ts: number, price: number): void {
    this.tracker.observeForecast(ts, price);
    this.volatility.observe(ts, price);
    this.lastForecastMid = price;
  }

  /** Route one inbound event. Public so a test can drive it directly. */
  onEvent(event: MarketEvent): void {
    try {
      switch (event.type) {
        case 'trade':
          // Binance prints. Deliberately *not* fed to the tracker: trades and
          // depth mids are different statistics of the same book, and mixing
          // them into one integral adds bid-ask bounce for no extra resolution.
          break;
        case 'book':
          // Binance depth — the model's spot under the default wiring.
          {
            const mid = midOf(event.book);
            if (mid !== null && cfgSpotSource(this.deps.config) === 'binance') {
              this.observeSpot(event.ts, mid);
            }
          }
          break;
        case 'reference':
          // Two Chainlink streams arrive on this channel and mean different
          // things: the 30s TWAP *is* the contract's settlement value, while
          // spot is the underlying it averages. Routing them by label rather
          // than by arrival order is what keeps the strike and the realised
          // integral on the series each belongs to.
          if (event.source === SPOT_SOURCE) {
            // Always charted; fed to the model only when it is the chosen
            // series. Under the Binance default this is display data, and
            // mixing it into the integral would corrupt the level by the basis.
            this.lastChainlinkSpot = event.price;
            // Latches each window's opening spot, which is the reference the
            // reported spot margin is measured from.
            this.registry.observeSpotPrice(event.ts, event.price);
            if (cfgSpotSource(this.deps.config) === 'chainlink') this.observeSpot(event.ts, event.price);
          } else {
            this.registry.observeReferencePrice(event.ts, event.price);
            this.tracker.observeSettlement(event.ts, event.price);
            this.lastReferencePrice = event.price;
          }
          break;
        case 'pmMarket':
          this.registry.upsert(event.market);
          this.history.noteClose(event.market.closeTime);
          this.trail.note(event.market.id, event.market.slug, event.market.openTime, event.market.closeTime);
          this.shadowTrail.note(event.market.id, event.market.slug, event.market.openTime, event.market.closeTime);
          break;
        case 'pmBook':
          this.registry.updateBook(event.book);
          this.deps.onBookForGateway?.(event.book);
          break;
        case 'resolution':
          this.settle(event.marketId, event.winner, event.ts);
          break;
        default:
          break;
      }
    } catch (err) {
      this.log.error('event handling failed', { type: event.type, error: String(err) });
    }
  }

  /** One decision cycle. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.deps.clock.now();
      this.settleExpired(now);
      this.registry.prune(now);
      this.tracker.trim(now);
      void this.strikeBackfiller?.run();

      const verdict = this.risk.check(now);
      const views: WindowView[] = [];

      for (const record of this.registry.tradable(now)) {
        const view = await this.assess(record, now, verdict.allowed ? null : verdict.reason);
        views.push(view);
      }
      this.views = views;
      this.recordChartSample(now, views);
    } catch (err) {
      this.log.error('tick failed', { error: String(err) });
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Add one point to the chart history.
   *
   * Driven from the tick rather than from the feeds so every series is sampled
   * at the *same* instant: `btc` and `twap` are read off different sockets
   * arriving at different rates, and charting them on their own arrival times
   * would put a spurious lead or lag between them — which is exactly the
   * quantity these charts exist to show.
   */
  private recordChartSample(now: number, views: readonly WindowView[]): void {
    const live = [...views].sort((a, b) => a.secondsToExpiry - b.secondsToExpiry)[0];
    this.history.record(now, {
      btc: this.lastForecastMid > 0 ? this.lastForecastMid : null,
      clSpot: this.lastChainlinkSpot > 0 ? this.lastChainlinkSpot : null,
      twap: this.lastReferencePrice > 0 ? this.lastReferencePrice : null,
      strike: live?.strike ?? null,
      book: live?.marketImplied ?? null,
      model: live?.lock?.pUp ?? null,
    });
  }

  /** Rolling series behind the dashboard charts. */
  chartSeries(): ChartSeries {
    return this.history.series();
  }

  /**
   * Decision trail for one window, identified the way the dashboard does.
   *
   * In memory only and bounded — the journal is the record, this is the story.
   */
  windowTrail(closeTime: number): WindowTrail | null {
    return this.trail.byCloseTime(closeTime);
  }

  /**
   * Swap an entry onto the opposite leg.
   *
   * The planner sized and priced for the side it chose; the other side costs
   * roughly `1 - price`, so carrying either number across would stake several
   * times the money at a limit the book will never meet. Both are re-derived
   * against the notional cap, walking that leg's ladder — the same arithmetic
   * the mirror shadow uses, sharing one implementation so the thing that trades
   * and the thing that measured it cannot drift apart.
   */
  private invert(record: MarketRecord, decision: EntryDecision): EntryDecision {
    const intent = decision.intent;
    if (!intent) return decision;
    const cfg = this.deps.config.contested;
    const other: Outcome = intent.outcome === 'YES' ? 'NO' : 'YES';
    const leg = other === 'YES' ? record.book?.yes : record.book?.no;
    const asks = leg?.asks ?? [];
    if (asks.length === 0) return { ...decision, intent: null, blockedBy: `no ${other} offer to invert into` };

    const spent = this.fillsByMarket.get(record.market.id)?.cost ?? 0;
    const room = Math.max(0, cfg.maxNotionalUsd - spent);
    if (room <= 0) return { ...decision, intent: null, blockedBy: 'window notional already spent' };

    const want = Math.min(cfg.maxSharesPerMarket, Math.floor(room / Math.max(asks[0]?.price ?? 1, 0.01)));
    // 0.99 rather than `maxEntryPrice`: that cap bounds how much the *chosen*
    // side may cost, and paying up for the opposite side is the whole point
    // here. The ceiling only stops a leg with no real offer booking a
    // near-certain dollar for a cent.
    const filled = walkAsksWithin(asks, want, room, 0.99);
    if (filled.qty < record.market.minOrderShares) {
      return { ...decision, intent: null, blockedBy: `inverted size ${filled.qty} below venue minimum` };
    }
    const limit = filled.cost / filled.qty;
    return {
      ...decision,
      outcome: other,
      intent: { ...intent, outcome: other, price: limit, qty: filled.qty, reason: `${intent.reason} (inverted)` },
    };
  }

  /**
   * Refuse an entry whose intent has not stood for `minStableMs` yet.
   *
   * Returns the reason to block with, or null once the view has held long
   * enough — and updates the run as a side effect, so it must be called on
   * every tick rather than only when an order is contemplated.
   *
   * The run is keyed on the intended **side**, not merely on wanting to trade.
   * A window that flips UP → DOWN → UP has not held a view for three seconds;
   * it has produced three views, and the last one is no better founded than
   * the first. Treating that as a continuous run would let exactly the
   * indecision this guards against through.
   */
  private settlingBlock(marketId: string, decision: EntryDecision, now: number): string | null {
    const wanted = decision.intent?.outcome ?? null;
    if (wanted === null) {
      // Nothing wants to go out. Whatever gate refused already explains why, so
      // this adds no reason of its own — but the run is over.
      this.intentSince.delete(marketId);
      return null;
    }

    const minMs = this.deps.config.minStableMs;
    const run = this.intentSince.get(marketId);
    if (!run || run.outcome !== wanted) {
      this.intentSince.set(marketId, { since: now, outcome: wanted });
      return minMs > 0 ? `settling ${wanted} (0.0s of ${(minMs / 1000).toFixed(1)}s)` : null;
    }

    const heldMs = now - run.since;
    if (heldMs < minMs) {
      return `settling ${wanted} (${(heldMs / 1000).toFixed(1)}s of ${(minMs / 1000).toFixed(1)}s)`;
    }
    return null;
  }

  /** Price one market, and act if the window has committed. */
  private async assess(record: MarketRecord, now: number, riskBlock: string | null): Promise<WindowView> {
    const cfg = this.deps.config;
    const secondsToExpiry = (record.market.closeTime - now) / 1000;
    const position = this.portfolio.position(record.market.id);
    const held = position.yes.qty > 0 ? position.yes.qty : position.no.qty;
    const heldOutcome: Outcome | null =
      position.yes.qty > 0 ? 'YES' : position.no.qty > 0 ? 'NO' : null;

    const base: WindowView = {
      slug: record.market.slug,
      question: record.market.question,
      openTime: record.market.openTime,
      closeTime: record.market.closeTime,
      secondsToExpiry,
      strike: record.strike,
      lock: null,
      decision: null,
      marketImplied: null,
      spotMarginUsd:
        this.lastChainlinkSpot > 0 && record.openSpot !== null
          ? this.lastChainlinkSpot - record.openSpot
          : null,
      twapMarginUsd:
        this.lastReferencePrice > 0 && record.strike !== null
          ? this.lastReferencePrice - record.strike
          : null,
      heldShares: held,
      heldOutcome,
    };

    // Sampled before the strike and tracker checks below, so the chart covers
    // the whole window — including windows the model never got a reading for,
    // where the book is still the only record of what the market was doing.
    if (record.book) {
      const q = impliedPrices(record.book);
      this.trail.price(record.market.id, now, [q.yesBid, q.yesAsk, q.noBid, q.noAsk]);
    }

    if (!record.book || record.strike === null) return base;
    const prices = impliedPrices(record.book);

    const underlying = this.tracker.underlying(now);
    if (underlying === null) return { ...base, marketImplied: prices.implied };

    const sigma = this.volatility.perSqrtSec();
    // Whichever mode is running supplies the model's floors and its entry band.
    const gates = cfg.strategyMode === 'contested' ? cfg.contested : cfg.strategy;
    const closeTime = record.market.closeTime;
    const tail = this.tracker.tailIntegral(closeTime - cfg.twapWindowSec * 1000, Math.min(now, closeTime));

    const lock = lockInEstimate({
      strike: record.strike,
      underlying,
      secondsToExpiry,
      twapWindowSec: cfg.twapWindowSec,
      sigmaPerSqrtSec: sigma,
      realisedTailIntegral: tail.integralSec,
      realisedTailCoveredSec: tail.coveredSec,
      tailWeight: cfg.tailWeight,
      tailWidth: cfg.tailWidth,
      sdFloorUsd: gates.sdFloorUsd,
      maxProbability: gates.maxProbability,
    });

    const health = this.tracker.health(now);
    const common = {
      record,
      secondsToExpiry,
      prices,
      lock,
      health,
      position: position.snapshot(prices.implied ?? 0.5),
      msSinceLastEntry: now - (this.lastEntryAt.get(record.market.id) ?? Number.NEGATIVE_INFINITY),
      fees: this.fees,
      tickSize: cfg.polymarket.tickSize,
    };
    // Per-window caps live on the mode's own block; `money` is the coarser
    // session-level stop applied by `LastEntryRisk` above.
    const decision =
      cfg.strategyMode === 'contested'
        ? fromContested(
            planContestedEntry({
              ...common,
              config: cfg.contested,
              sizing: {
                bankrollUsd: cfg.money.bankrollUsd,
                kellyFraction: cfg.money.kellyFraction,
                maxOrderShares: cfg.contested.maxSharesPerMarket,
              },
              spentUsd: this.fillsByMarket.get(record.market.id)?.cost ?? 0,
            }),
          )
        : fromLate(
            planLateEntry({
              ...common,
              config: cfg.strategy,
              sizing: {
                bankrollUsd: cfg.money.bankrollUsd,
                kellyFraction: cfg.money.kellyFraction,
                maxOrderShares: cfg.strategy.maxSharesPerMarket,
              },
              spentUsd: this.fillsByMarket.get(record.market.id)?.cost ?? 0,
            }),
          );

    // The session-level stop is applied *after* the model has run, so a paused
    // bot still journals what it would have done. A stop that also blinds you
    // to the strategy's behaviour costs more than it saves.
    //
    // It is folded into the decision *before* it is remembered, because the
    // journal has to record what actually prevented the trade. Remembering the
    // strategy's own verdict here would store `blockedBy: null` — "nothing
    // stopped me" — on a window where the risk gate did, and the reason would
    // be gone by the time the window resolved.
    // Settling period, applied the same way and for the same reason: fold it in
    // before the decision is remembered, so the journal records that the view
    // had not stood long enough rather than `blockedBy: null`.
    const unsettled = this.settlingBlock(record.market.id, decision, now);

    const effective: EntryDecision =
      riskBlock !== null
        ? { ...decision, intent: null, blockedBy: riskBlock }
        : unsettled !== null
          ? { ...decision, intent: null, blockedBy: unsettled }
          : decision;

    this.trail.look(record.market.id, {
      ts: now,
      tau: secondsToExpiry,
      kind: 'look',
      marginUsd: lock.marginUsd,
      flipMoveUsd: Number.isFinite(lock.flipMoveUsd) ? lock.flipMoveUsd : null,
      pUp: lock.pUp,
      book: prices.implied,
      upBid: prices.yesBid,
      upAsk: prices.yesAsk,
      downBid: prices.noBid,
      downAsk: prices.noAsk,
      qualified: effective.locked,
      blockedBy: effective.blockedBy,
    });

    this.remember(record, secondsToExpiry, lock, prices.implied, sigma, health.basisUsd, effective);

    // `effective`, never the raw decision. The two differ exactly when a gate
    // outside the strategy refused, and sending on the raw one would trade a
    // window the journal simultaneously recorded as blocked — the record and
    // the position disagreeing about whether a trade happened. The risk gate
    // used to be safe here only because it returned early a few lines above;
    // anything added beside it inherited the bug rather than the guard.
    // Evaluated after the live decision and on the same inputs: a `config`
    // shadow reaches its own view from an identical view of the window, and a
    // `mirror` shadow needs to know what actually went out — including whether
    // the risk gate or the settling period stopped it.
    this.shadow?.observe(
      {
        ...common,
        config: cfg.contested,
        sizing: {
          bankrollUsd: cfg.money.bankrollUsd,
          kellyFraction: cfg.money.kellyFraction,
          maxOrderShares: cfg.contested.maxSharesPerMarket,
        },
        spentUsd: 0,
      },
      record.market.id,
      now,
      // The **raw** decision, not `effective`: a mirror is meant to act on the
      // signal, and `effective` has already been held back by the settling
      // period and the risk gate. Passing that would make the mirror inherit a
      // delay it is not subject to — it applies its own risk gate, and its
      // whole point is to enter the moment the model wants the other side.
      decision.intent
        ? { outcome: decision.intent.outcome, qty: decision.intent.qty, price: decision.intent.price }
        : null,
    );

    // Inverted before the commitment check, so the side that gets recorded is
    // the one actually bought.
    const outgoing = cfg.contested.invertSide ? this.invert(record, effective) : effective;

    if (outgoing.intent) {
      const committed = this.committedSide.get(record.market.id);
      if (committed !== undefined && committed !== outgoing.intent.outcome) {
        // A matched pair redeems for $1 having paid two asks and two fees, so
        // reversing mid-window is a guaranteed loss on the matched portion.
        return {
          ...base,
          lock,
          decision: { ...outgoing, intent: null, blockedBy: `already committed ${committed} this window` },
          marketImplied: prices.implied,
        };
      }
      this.committedSide.set(record.market.id, outgoing.intent.outcome);
      this.lastEntryAt.set(record.market.id, now);
      await this.send(record, outgoing, now);
    }
    return { ...base, lock, decision: outgoing, marketImplied: prices.implied };
  }

  /**
   * Keep the most committed reading of each window.
   *
   * Not the last one: the final tick before close is often past
   * `minSecondsToExpiry` and reports "too late to fill", which says nothing
   * about what the model believed when it mattered. The reading with the
   * highest locked fraction *that the model actually acted or could have acted
   * on* is the one worth scoring.
   */
  private remember(
    record: MarketRecord,
    tau: number,
    lock: LockInResult,
    marketImplied: number | null,
    sigma: number,
    basisUsd: number,
    decision: EntryDecision,
  ): void {
    const cfg = this.deps.config;
    const s = cfg.strategyMode === 'contested' ? cfg.contested : cfg.strategy;
    // Was this tick one the bot could actually have acted on? Ticks outside the
    // entry window are kept only as a fallback — the last tick of a window
    // always has the highest locked fraction *and* always reports "too late to
    // fill", so ranking on locked fraction alone would overwrite the real
    // decision with a timing artefact and make every declined window in the
    // journal read the same.
    const actionable = tau >= s.minSecondsToExpiry && tau <= s.maxSecondsToExpiry;
    const previous = this.memory.get(record.market.id);
    const traded = decision.intent !== null;

    // Once a reading has money behind it, only another order may replace it.
    if (previous?.traded && !traded) return;

    const better =
      previous === undefined ||
      // An actionable reading always beats a non-actionable one...
      (actionable && !previous.actionable) ||
      // ...and within the same class, the more committed reading wins.
      (actionable === previous.actionable && lock.lockedFraction > previous.lock.lockedFraction);

    if (!better && !traded) return;
    this.memory.set(record.market.id, {
      tau,
      actionable,
      traded,
      lock,
      marketImplied,
      sigma,
      basisUsd,
      blockedBy: decision.blockedBy,
      suspect: decision.suspect,
    });
  }

  /** Send one take-or-skip order. */
  private async send(record: MarketRecord, decision: EntryDecision, now: number): Promise<void> {
    const intent = decision.intent;
    if (!intent) return;
    const request: OrderRequest = {
      clientId: `le-${record.market.id.slice(2, 10)}-${this.orderSeq++}`,
      marketId: record.market.id,
      outcome: intent.outcome,
      side: 'BUY',
      price: intent.price,
      qty: intent.qty,
      crossing: true,
      tag: 'last-entry',
    };
    this.log.info('entering', {
      slug: record.market.slug,
      tau: round2(decision.intent.qty > 0 ? (record.market.closeTime - now) / 1000 : 0),
      reason: intent.reason,
      shares: intent.qty,
      limit: intent.price,
    });
    this.trail.action(record.market.id, {
      ts: now,
      tau: (record.market.closeTime - now) / 1000,
      kind: 'order',
      outcome: intent.outcome,
      price: intent.price,
      shares: intent.qty,
      reason: intent.reason,
    });
    const result = await this.deps.gateway.place(request);
    if (!result.ok) {
      this.log.warn('entry rejected', { slug: record.market.slug, error: result.error });
    }
  }

  private onFill(fill: Fill): void {
    this.portfolio.applyFill(fill);
    const acc = this.fillsByMarket.get(fill.marketId) ?? {
      shares: 0,
      cost: 0,
      fees: 0,
      outcome: fill.outcome,
    };
    acc.shares += fill.qty;
    acc.cost += fill.qty * fill.price;
    acc.fees += fill.fee;
    acc.outcome = fill.outcome;
    this.fillsByMarket.set(fill.marketId, acc);
    const record = this.registry.get(fill.marketId);
    this.trail.action(fill.marketId, {
      ts: fill.ts,
      tau: record ? (record.market.closeTime - fill.ts) / 1000 : 0,
      kind: 'fill',
      outcome: fill.outcome,
      price: fill.price,
      shares: fill.qty,
      feeUsd: fill.fee,
    });
    this.log.info('filled', {
      market: fill.marketId.slice(0, 10),
      outcome: fill.outcome,
      qty: fill.qty,
      price: fill.price,
      fee: round2(fill.fee),
    });
  }

  /**
   * Resolve any window whose close has passed.
   *
   * The venue's rule is the 30s-TWAP stream read at the close against its value
   * at the open, ties to Up. In live mode a `resolution` event from the venue
   * arrives first and simply wins.
   */
  private settleExpired(now: number): void {
    for (const record of this.registry.all()) {
      if (record.resolved || record.strike === null) continue;
      if (now < record.market.closeTime) continue;
      const closing = record.closingPrice ?? this.lastReferencePrice;
      if (!(closing > 0)) continue;
      this.settle(record.market.id, closing >= record.strike ? 'YES' : 'NO', now, closing);
    }
  }

  private settle(marketId: string, winner: Outcome, ts: number, settlementValue?: number): void {
    const record = this.registry.get(marketId);
    if (!record || record.resolved) return;
    this.registry.markResolved(marketId, winner);
    const pnl = this.portfolio.resolve(marketId, winner, ts);
    const shadowRow = this.shadow?.settle(marketId, winner, ts) ?? null;
    if (shadowRow) appendShadow(this.deps.config.shadowPath, shadowRow, this.log);
    this.risk.settle(pnl, ts);
    void this.deps.gateway.cancelAll(marketId);

    const memory = this.memory.get(marketId);
    const fills = this.fillsByMarket.get(marketId);
    const modelSide: Outcome | null =
      memory === undefined ? null : memory.lock.pUp >= 0.5 ? 'YES' : 'NO';
    // Only score windows the model actually committed on. A window it never got
    // a reading for says nothing about the model's accuracy, and folding those
    // in as coin flips would flatter or damn it at random.
    const committed = memory !== undefined && Math.abs(memory.lock.pUp - 0.5) > 0.05;

    const entry: JournalEntry = {
      closeTime: record.market.closeTime,
      slug: record.market.slug,
      marketId,
      closedAt: new Date(record.market.closeTime).toISOString(),
      strike: record.strike,
      strikeSource: record.strikeSource,
      decidedAtTau: memory?.tau ?? null,
      expectedSettlement: memory?.lock.expectedSettlement ?? null,
      marginUsd: memory?.lock.marginUsd ?? null,
      flipMoveUsd: memory?.lock.flipMoveUsd ?? null,
      lockedFraction: memory?.lock.lockedFraction ?? null,
      coverage: memory?.lock.coverage ?? null,
      pUp: memory?.lock.pUp ?? null,
      sigmaPerSqrtSec: memory?.sigma ?? null,
      basisUsd: memory?.basisUsd ?? null,
      marketImplied: memory?.marketImplied ?? null,
      traded: fills !== undefined && fills.shares > 0,
      outcome: fills?.outcome ?? null,
      shares: fills?.shares ?? 0,
      avgPrice: fills && fills.shares > 0 ? fills.cost / fills.shares : null,
      feesUsd: fills?.fees ?? 0,
      blockedBy: fills ? null : (memory?.blockedBy ?? 'no reading'),
      suspect: memory?.suspect ?? false,
      winner,
      settlementValue: settlementValue ?? record.closingPrice ?? null,
      pnlUsd: pnl,
      modelCorrect: committed && modelSide !== null ? modelSide === winner : null,
      // What the *position* did, which in contested mode is a different
      // question from what the model called.
      tradedSideWon: fills && fills.shares > 0 ? fills.outcome === winner : null,
    };
    this.trail.action(marketId, {
      ts,
      tau: 0,
      kind: 'settle',
      winner,
      pnlUsd: pnl,
      price: entry.settlementValue ?? undefined,
    });
    // Written after the settle event, so the persisted trail ends with the
    // outcome rather than stopping at the last look before it.
    const finished = this.trail.get(marketId);
    if (finished) this.trailArchive.append(finished);
    const finishedShadow = this.shadowTrail.get(marketId);
    if (finishedShadow) this.shadowTrailArchive.append(finishedShadow);
    this.journal.append(entry);
    this.entries.push(entry);
    this.refreshTotals(this.deps.config.journalPath);

    this.log.info('window resolved', {
      slug: record.market.slug,
      winner,
      model: modelSide ?? 'none',
      correct: entry.modelCorrect,
      traded: entry.traded,
      pnl: round2(pnl),
    });

    this.memory.delete(marketId);
    this.fillsByMarket.delete(marketId);
    this.committedSide.delete(marketId);
  }

  // -- accessors for the console ---------------------------------------------

  currentViews(): readonly WindowView[] {
    return this.views;
  }

  /**
   * The session figures, over every window on file rather than this process's
   * memory — so the Session panel and the comparison table agree.
   */
  summary(): JournalSummary {
    if (this.fullSummary) return this.fullSummary;
    return summarise(this.entries);
  }

  /** Resolved windows this session, oldest first. Read-only view. */
  /** The shadow's running score, or null when none is configured. */
  shadowSummary(): ShadowSummary | null {
    return this.shadow?.summary() ?? null;
  }

  /** The shadow's decision trail for one window, keyed as the dashboard is. */
  shadowWindowTrail(closeTime: number): WindowTrail | null {
    return this.shadowTrail.byCloseTime(closeTime);
  }

  /** The shadow's fills in one window, so the chart can mark them. */
  shadowFills(closeTime: number): readonly { ts: number; outcome: Outcome; shares: number; price: number }[] {
    return this.shadow?.fillsFor(closeTime) ?? [];
  }

  /** What the shadow did window by window, newest first. */
  shadowWindows(limit: number): readonly ShadowWindow[] {
    return this.shadow?.windows(limit) ?? [];
  }

  /**
   * Re-read the journal and recompute both whole-history figures.
   *
   * Called at startup and on each settlement — never on the 4 Hz frame, which
   * would be hundreds of file reads for numbers that change once per window.
   */
  private refreshTotals(path: string): void {
    const rows = readJournalPage(path, 0, Number.MAX_SAFE_INTEGER).rows;
    this.liveAggregate = aggregateTraded(rows);
    this.fullSummary = summarise(rows);
  }

  /** The live side's totals over every window on file. */
  liveTotals(): ReturnType<typeof aggregateTraded> {
    return this.liveAggregate;
  }

  /** One page of every window ever resolved, newest first. @see readJournalPage */
  journalPage(offset: number, limit: number): { rows: readonly JournalEntry[]; total: number } {
    return readJournalPage(this.deps.config.journalPath, offset, limit);
  }

  journalEntries(): readonly JournalEntry[] {
    return this.entries;
  }

  riskStatus(now: number): ReturnType<LastEntryRisk['status']> {
    return this.risk.status(now);
  }

  trackerHealth(now: number): ReturnType<SettlementTracker['health']> {
    return this.tracker.health(now);
  }

  volatilityReady(): boolean {
    return this.volatility.ready;
  }

  equityUsd(now: number): number {
    return this.portfolio.snapshot(now).equity + this.recoveredPnlUsd;
  }

  /** Stop opening positions. Existing ones still settle. */
  kill(reason: string): void {
    this.risk.kill(reason);
  }
}

function midOf(book: OrderBook): number | null {
  const bid = book.bids[0]?.price;
  const ask = book.asks[0]?.price;
  if (bid === undefined || ask === undefined) return null;
  const mid = (bid + ask) / 2;
  return mid > 0 ? mid : null;
}

/** `source` label carried by the Chainlink **spot** stream's events. */
export const SPOT_SOURCE = 'chainlink-spot';

const cfgSpotSource = (c: LastEntryBotConfig): 'chainlink' | 'binance' => c.spotSource;

const round2 = (x: number): number => Math.round(x * 100) / 100;

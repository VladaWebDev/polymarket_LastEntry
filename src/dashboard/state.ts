/**
 * What the dashboard shows.
 *
 * A pure projection of the bot's state into a serialisable snapshot. Kept
 * separate from the server so the payload can be asserted in a test without
 * binding a port, and separate from the bot so a UI change cannot reach into
 * trading state.
 *
 * The shape follows the three questions an operator of *this* bot actually has,
 * in the order they matter:
 *
 *  1. **What is about to happen?** One window is live at a time and the decision
 *     lands inside a ~17-second band. That is the hero panel.
 *  2. **Can I trust the reading?** Every gate depends on coverage, feed age and
 *     basis stability, so those are shown next to the number they qualify —
 *     a lock-in of 97% means nothing if coverage is 60%.
 *  3. **Is it working?** Model accuracy over resolved windows, which is a
 *     different question from P&L and is answered by the journal.
 */

import type { ChartSeries } from './history.js';
import type { LastEntryBot } from '../lastentry/bot.js';
import { JOURNAL_VIEW_ROWS, type JournalEntry } from '../lastentry/journal.js';
import { TRAIL_RECORD_WITHIN_SEC } from '../lastentry/trail.js';
import type { ShadowSummary, ShadowWindow } from '../lastentry/shadow.js';

/** The live window, or null when none is being priced. */
export interface WindowPanel {
  readonly slug: string;
  /**
   * The venue's own name — `Bitcoin Up or Down - August 11, 12:55PM-1:00PM ET`.
   *
   * Carried verbatim rather than reconstructed so the page names a market the
   * same way the site does; a locally-invented label is one more thing that can
   * disagree with the venue about which window you are looking at.
   */
  readonly question: string;
  /**
   * The window's own bounds.
   *
   * The chart draws exactly this interval, so it comes from the market rather
   * than being reconstructed from `secondsToExpiry` and a bucket length — a
   * derived boundary drifts by a tick and puts the close marker in the wrong
   * place.
   */
  readonly openTime: number;
  readonly closeTime: number;
  readonly secondsToExpiry: number;
  readonly strike: number | null;
  /** Fraction of the settlement average already banked, in [0, 1]. */
  readonly lockedFraction: number | null;
  readonly coverage: number | null;
  readonly expectedSettlement: number | null;
  /** `E[X(T)] - X(0)` — the margin that actually settles the contract. */
  readonly marginUsd: number | null;
  /**
   * `S(t) - S(0)` on the Chainlink spot series — how far spot has moved since
   * the open, which is not what settles the contract.
   *
   * Shown beside `twapMarginUsd` because their **difference is the TWAP's
   * lag**, and a disagreement in *sign* between them is the exact condition
   * this strategy trades: spot says one thing, the settlement average says the
   * other. Both ends are read from the oracle's own spot stream — differencing
   * within one series is what keeps the ~$66 venue basis out of the number.
   */
  readonly spotMarginUsd: number | null;
  /**
   * `X(t) - X(0)` on the Chainlink 30s-TWAP series — the settling margin as it
   * stands now, measured rather than forecast.
   *
   * The counterpart to `marginUsd`: this is where the contract sits if it
   * closes this instant, while `marginUsd` predicts where the average finishes.
   * They converge as the window runs out.
   */
  readonly twapMarginUsd: number | null;
  /**
   * Average move that would overturn the standing outcome, in USD.
   *
   * Null covers two different situations and the UI must not conflate them —
   * see `hasReading`. Either the model has no measurement at all, or the window
   * is at its close where nothing can flip it and the quantity is infinite.
   */
  readonly flipMoveUsd: number | null;
  /**
   * Whether the model produced a reading for this window at all.
   *
   * False while the settlement underlying cannot be reconstructed — a cold
   * tracker, a stale feed, an unrecovered strike. Every other field on this
   * panel is then meaningless, and rendering them as "—" and "∞" reads as
   * *certainty* rather than as *ignorance*, which is the wrong way round.
   */
  readonly hasReading: boolean;
  readonly pUp: number | null;
  readonly marketImplied: number | null;
  /** 'UP' | 'DOWN' | null — the side the settlement average is standing on. */
  readonly standing: 'UP' | 'DOWN' | null;
  /** True once every state gate has passed, whatever the book then offered. */
  readonly locked: boolean;
  /** Why no trade. Null when an order went out. */
  readonly blockedBy: string | null;
  /** Set when the trade was refused as implausible — a warning, not a skip. */
  readonly suspect: boolean;
  readonly heldShares: number;
  readonly heldOutcome: 'YES' | 'NO' | null;
  /** True while inside the entry band. */
  readonly inEntryWindow: boolean;
}

export interface HealthPanel {
  readonly basisUsd: number;
  readonly basisMadUsd: number;
  readonly forecastAgeMs: number;
  readonly settlementAgeMs: number;
  readonly trackerReady: boolean;
  readonly volatilityReady: boolean;
}

export interface SessionPanel {
  readonly windows: number;
  readonly traded: number;
  readonly wins: number;
  readonly losses: number;
  readonly pnlUsd: number;
  readonly feesUsd: number;
  readonly modelAccuracy: number | null;
  readonly lockedWindows: number;
  readonly equityUsd: number;
  readonly realisedUsd: number;
  readonly consecutiveLosses: number;
  readonly pausedMs: number;
  readonly killed: string | null;
}

export interface DashboardPayload {
  readonly ts: number;
  readonly mode: string;
  readonly entryWindow: { readonly minSec: number; readonly maxSec: number };
  /** Length of one market window, in seconds. Lets the client segment by window. */
  readonly bucketSeconds: number;
  /** Averaging window of the settlement series, in seconds. */
  readonly twapWindowSec: number;
  /**
   * Seconds before the close that the decision trail records.
   *
   * Published so the popup chart can scale its axis to what actually exists:
   * drawing a full 5-minute window when only the last minute is recorded would
   * leave four fifths of the chart blank and read as a dead feed.
   */
  readonly trailWindowSec: number;
  readonly window: WindowPanel | null;
  readonly health: HealthPanel;
  readonly session: SessionPanel;
  /** Most recent resolved windows, newest first. */
  readonly journal: readonly JournalEntry[];
  /**
   * A second configuration scored on the same windows, or null when none runs.
   *
   * Shown beside the live figures rather than in place of them: the comparison
   * is the point, and a shadow reported on its own invites reading it as what
   * the bot did.
   */
  readonly shadow: ShadowSummary | null;
  /**
   * What the trading side is actually doing, for the comparison table.
   *
   * "live" only says which one spends money; once the strategy can be
   * inverted, that is not enough to tell the two rows apart.
   */
  readonly liveLabel: string;
  /**
   * The live side's totals over every resolved window on file.
   *
   * The comparison table used the snapshot's journal, which is capped at
   * `JOURNAL_VIEW_ROWS` — so the live row was computed over the most recent 60
   * windows while the shadow reported its whole history. Two different
   * denominators in one table, read as though they were the same.
   */
  readonly liveTotals: ReturnType<LastEntryBot['liveTotals']>;
  /**
   * The shadow's result per window, aligned with `journal` by close time.
   *
   * Sent alongside rather than merged into the journal rows: the journal is the
   * record of what the bot actually did with money, and folding a hypothetical
   * into it would make the two indistinguishable to anything reading it later.
   */
  readonly shadowWindows: readonly ShadowWindow[];
  /**
   * Chart history. Omitted from most frames: it changes at 1 Hz while the rest
   * of the payload changes at 4 Hz, so re-sending it every frame would be four
   * times the bytes for the same picture. The client keeps the last one it saw.
   */
  readonly series?: ChartSeries;
}

export interface DashboardStateDeps {
  readonly bot: LastEntryBot;
  /** How many resolved windows to keep in the payload. */
  readonly journalLimit?: number;
  readonly entryWindow: { readonly minSec: number; readonly maxSec: number };
  readonly bucketSeconds: number;
  readonly twapWindowSec: number;
  readonly mode: string;
  /** @see DashboardPayload.liveLabel */
  readonly liveLabel?: string;
}

export class DashboardState {
  constructor(private readonly deps: DashboardStateDeps) {}

  payload(now: number, withSeries = true): DashboardPayload {
    const bot = this.deps.bot;
    const views = bot.currentViews();
    // One window is priced at a time in practice, but the registry can hold the
    // next one too; the nearest close is always the one being decided.
    const soonest = [...views].sort((a, b) => a.secondsToExpiry - b.secondsToExpiry)[0];

    const summary = bot.summary();
    const risk = bot.riskStatus(now);
    const health = bot.trackerHealth(now);
    const limit = this.deps.journalLimit ?? JOURNAL_VIEW_ROWS;
    const journal = bot.journalEntries();

    return {
      ts: now,
      mode: this.deps.mode,
      entryWindow: this.deps.entryWindow,
      bucketSeconds: this.deps.bucketSeconds,
      twapWindowSec: this.deps.twapWindowSec,
      trailWindowSec: TRAIL_RECORD_WITHIN_SEC,
      window: soonest ? this.windowPanel(soonest, now) : null,
      health: {
        basisUsd: health.basisUsd,
        // Infinity does not survive JSON, and a UI that renders `null` as "—"
        // is more honest than one that renders it as 0.
        basisMadUsd: Number.isFinite(health.basisMadUsd) ? health.basisMadUsd : -1,
        forecastAgeMs: Number.isFinite(health.forecastAgeMs) ? health.forecastAgeMs : -1,
        settlementAgeMs: Number.isFinite(health.settlementAgeMs) ? health.settlementAgeMs : -1,
        trackerReady: health.ready,
        volatilityReady: bot.volatilityReady(),
      },
      session: {
        windows: summary.windows,
        traded: summary.traded,
        wins: summary.wins,
        losses: summary.losses,
        pnlUsd: summary.netPnlUsd,
        feesUsd: summary.feesUsd,
        modelAccuracy: summary.modelAccuracy,
        lockedWindows: summary.lockedWindows,
        equityUsd: bot.equityUsd(now),
        realisedUsd: risk.realisedUsd,
        consecutiveLosses: risk.consecutiveLosses,
        pausedMs: risk.pausedMs,
        killed: risk.killed,
      },
      journal: journal.slice(-limit).reverse(),
      liveLabel: this.deps.liveLabel ?? 'live',
      liveTotals: bot.liveTotals(),
      shadow: bot.shadowSummary(),
      shadowWindows: bot.shadowWindows(limit),
      ...(withSeries ? { series: bot.chartSeries() } : {}),
    };
  }

  private windowPanel(view: ReturnType<LastEntryBot['currentViews']>[number], _now: number): WindowPanel {
    const lock = view.lock;
    const decision = view.decision;
    const { minSec, maxSec } = this.deps.entryWindow;
    return {
      slug: view.slug,
      question: view.question,
      openTime: view.openTime,
      closeTime: view.closeTime,
      secondsToExpiry: view.secondsToExpiry,
      strike: view.strike,
      lockedFraction: lock?.lockedFraction ?? null,
      coverage: lock?.coverage ?? null,
      expectedSettlement: lock?.expectedSettlement ?? null,
      marginUsd: lock?.marginUsd ?? null,
      // `Infinity` at tau = 0 is meaningful ("nothing can flip it") but is not
      // JSON, so it is sent as null and rendered as ∞.
      flipMoveUsd: lock && Number.isFinite(lock.flipMoveUsd) ? lock.flipMoveUsd : null,
      pUp: lock?.pUp ?? null,
      marketImplied: view.marketImplied,
      spotMarginUsd: view.spotMarginUsd,
      twapMarginUsd: view.twapMarginUsd,
      standing: lock === null ? null : lock.pUp >= 0.5 ? 'UP' : 'DOWN',
      hasReading: lock !== null,
      locked: decision?.locked ?? false,
      blockedBy: decision?.blockedBy ?? null,
      suspect: decision?.suspect ?? false,
      heldShares: view.heldShares,
      heldOutcome: view.heldOutcome,
      inEntryWindow: view.secondsToExpiry >= minSec && view.secondsToExpiry <= maxSec,
    };
  }
}

/**
 * Per-window journal.
 *
 * This is the most important file the bot writes, and it is not telemetry.
 *
 * A Polymarket market's order book is **deleted at resolution** — `/book`,
 * `/midpoint` and `/spread` all return "No orderbook exists for the requested
 * token id" — and no endpoint serves historical depth. The decision itself
 * happens in a two-second span against a book that no longer exists minutes
 * later. So there is exactly one moment when the evidence for "was this trade
 * right?" is available, and that is as it happens.
 *
 * Every window the bot *looks* at is recorded, not only the ones it trades. The
 * windows it declined are half the calibration: a strategy that never fires is
 * indistinguishable from a broken one unless you can see what it saw and why it
 * said no. `blockedBy` carries that.
 *
 * One JSON object per line, appended and flushed per window — a crash must not
 * cost the record of the position it was holding.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '../core/logger.js';
import { nullLogger } from '../core/logger.js';

export interface JournalEntry {
  /** Epoch ms the window closed. */
  readonly closeTime: number;
  readonly slug: string;
  readonly marketId: string;
  /** ISO timestamp, so the file is readable without post-processing. */
  readonly closedAt: string;

  // --- what the model saw at the moment of decision ----------------------
  readonly strike: number | null;
  readonly strikeSource: string;
  /** Seconds to expiry when the decision below was taken. */
  readonly decidedAtTau: number | null;
  readonly expectedSettlement: number | null;
  readonly marginUsd: number | null;
  readonly flipMoveUsd: number | null;
  readonly lockedFraction: number | null;
  readonly coverage: number | null;
  readonly pUp: number | null;
  readonly sigmaPerSqrtSec: number | null;
  readonly basisUsd: number | null;
  /** Venue's implied P(Up) at the same instant. */
  readonly marketImplied: number | null;

  // --- what it did --------------------------------------------------------
  readonly traded: boolean;
  readonly outcome: 'YES' | 'NO' | null;
  readonly shares: number;
  readonly avgPrice: number | null;
  readonly feesUsd: number;
  /** Why no trade, when there was none. Null when it traded. */
  readonly blockedBy: string | null;
  /** Set when the trade was refused because the edge was implausible. */
  readonly suspect: boolean;

  // --- what actually happened --------------------------------------------
  readonly winner: 'YES' | 'NO' | null;
  readonly settlementValue: number | null;
  readonly pnlUsd: number;
  /**
   * True when the model's *directional call* (`pUp >= 0.5`) matched the
   * resolution.
   *
   * Meaningful for the decided-outcome trade, where the bot buys the side the
   * model favours. **Not** a performance measure for the contested trade: there
   * the bot buys whichever side is cheap relative to the model, which is
   * routinely the side the model nominally disfavours. A contested window can
   * have `modelCorrect: true` and a losing position.
   */
  readonly modelCorrect: boolean | null;
  /**
   * True when the side actually bought settled true. Null when nothing traded.
   *
   * This is the performance number for the contested trade, and it is scored
   * against the entry price rather than against 50%: break-even accuracy *is*
   * the price paid.
   */
  readonly tradedSideWon: boolean | null;
}

/**
 * Journal rows the dashboard sends, and therefore renders as clickable.
 *
 * Exported because the decision trail must retain **at least** this many
 * windows: every row on the page opens a popup that asks the trail for that
 * window, so a trail shorter than this list turns most of the rows into a
 * "nothing retained" message. The two limits are one decision, not two.
 */
export const JOURNAL_VIEW_ROWS = 60;

export class Journal {
  private opened = false;

  constructor(
    private readonly path: string,
    private readonly logger: Logger = nullLogger,
  ) {}

  append(entry: JournalEntry): void {
    try {
      if (!this.opened) {
        mkdirSync(dirname(this.path), { recursive: true });
        this.opened = true;
      }
      appendFileSync(this.path, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (err) {
      // A journal failure must never take the bot down mid-window, but it must
      // be loud: from here on the session is unscoreable.
      this.logger.error('journal write failed — this session can no longer be scored', {
        path: this.path,
        error: String(err),
      });
    }
  }
}

/** Running tally over journal entries, for the console summary. */
export interface JournalSummary {
  readonly windows: number;
  readonly traded: number;
  readonly wins: number;
  readonly losses: number;
  readonly pnlUsd: number;
  readonly feesUsd: number;
  /** Directional accuracy over *locked* windows, traded or not. */
  readonly modelAccuracy: number | null;
  readonly lockedWindows: number;
  /** Fraction of traded positions that settled true, or null with no fills. */
  readonly tradedWinRate: number | null;
  /**
   * Share-weighted average entry price — the accuracy the trades must beat.
   *
   * A position bought at `c` returns \$1 with probability `p` and costs `c`, so
   * it breaks even at `p = c`. Reporting a win rate without it is meaningless:
   * 40% is excellent at 0.20 and ruinous at 0.85.
   */
  readonly breakEvenPrice: number | null;
}

export function summarise(entries: readonly JournalEntry[]): JournalSummary {
  let traded = 0;
  let wins = 0;
  let losses = 0;
  let pnlUsd = 0;
  let feesUsd = 0;
  let correct = 0;
  let scored = 0;
  let tradedWon = 0;
  let tradedScored = 0;
  let costUsd = 0;
  let shares = 0;

  for (const e of entries) {
    if (e.traded) {
      traded++;
      pnlUsd += e.pnlUsd;
      feesUsd += e.feesUsd;
      if (e.pnlUsd > 0) wins++;
      else if (e.pnlUsd < 0) losses++;
      if (e.tradedSideWon !== null) {
        tradedScored++;
        if (e.tradedSideWon) tradedWon++;
      }
      if (e.avgPrice !== null) {
        costUsd += e.avgPrice * e.shares;
        shares += e.shares;
      }
    }
    // Scored on every window where the model committed to a side and the
    // venue resolved — including the ones it declined to trade. That is the
    // number that says whether the *model* works, separate from whether the
    // book ever offered a price worth taking.
    if (e.modelCorrect !== null) {
      scored++;
      if (e.modelCorrect) correct++;
    }
  }

  return {
    windows: entries.length,
    traded,
    wins,
    losses,
    pnlUsd,
    feesUsd,
    modelAccuracy: scored === 0 ? null : correct / scored,
    lockedWindows: scored,
    tradedWinRate: tradedScored === 0 ? null : tradedWon / tradedScored,
    breakEvenPrice: shares === 0 ? null : costUsd / shares,
  };
}

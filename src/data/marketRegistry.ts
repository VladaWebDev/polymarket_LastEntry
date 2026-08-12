/**
 * Registry of live 5-minute markets and their strikes.
 *
 * A BTC 5-minute Up/Down market resolves against the reference price at the
 * candle open. Polymarket rarely publishes that number up front, so the bot
 * establishes it itself: the first reference-exchange print at or after
 * `openTime` becomes the strike, and it is then frozen for the life of the
 * market. Getting this wrong flips the sign of every probability, so the strike
 * is treated as write-once and logged when set.
 */

import type { Logger } from '../core/logger.js';
import { nullLogger } from '../core/logger.js';
import type { BinaryMarket, MarketBook } from '../core/types.js';

export interface MarketRegistryOptions {
  /**
   * Minimum seconds that must remain for a mid-window join to be allowed.
   * Must exceed the settlement averaging window; defaults to 45s for a 30s TWAP.
   */
  readonly minJoinSec?: number;
  /**
   * Age at which a book stops counting as a price. Beyond this the market is
   * not tradable: a stale book is not a missing one, it is a *plausible* one,
   * and the venue's pre-open placeholder reads as a confident 50/50. Trading
   * against it means trading against a quote nobody is standing behind.
   */
  readonly maxBookAgeMs?: number;
}

export interface MarketRecord {
  market: BinaryMarket;
  book: MarketBook | null;
  /** Established reference price, or null while unknown. */
  strike: number | null;
  /**
   * How the strike was obtained — useful when auditing a bad session.
   *
   * `pending` means the window was already open when this process started, so
   * the strike cannot be observed, but it is recoverable from the settlement
   * stream's history and a backfiller has been asked for it. `late` means it is
   * not worth recovering — see {@link MarketRegistry.recoverable}.
   */
  strikeSource: 'venue' | 'observed' | 'historical' | 'unknown' | 'pending' | 'late';
  resolved: boolean;
  winner: 'YES' | 'NO' | null;
  /**
   * Running time integral of the reference price since `openTime`, in
   * price-seconds. The market settles on a TWAP, so the part of the average
   * already realised is locked in and must be carried by the model.
   */
  twapIntegral: number;
  /** Timestamp the integral is accurate up to. */
  twapLastTs: number;
  /** Price held from `twapLastTs` onward (left-Riemann accumulation). */
  twapLastPrice: number;
  /**
   * Last settlement-series value observed at or before `closeTime`.
   *
   * This **is** the settlement value: the venue compares the 30s-TWAP stream at
   * the window close against its value at the open. Tracked separately from
   * `twapLastPrice`, which keeps advancing past the close.
   */
  closingPrice: number | null;
  /**
   * Spot value of the settlement series' underlying at the window **open**.
   *
   * The reference point for the spot margin the dashboard reports, so that the
   * quantity reads `S(t) - S(0)` — a move measured against where spot itself
   * started — rather than spot measured against the *TWAP's* open, which mixes
   * two series and reports the TWAP's own lag as if it were part of the move.
   *
   * Null when this process started mid-window, for the same reason `strike` is:
   * that instant was never witnessed, and substituting the current spot would
   * report a fabricated $0 move on a window that has already travelled. Unlike
   * the strike this is display-only, so it is left null rather than backfilled.
   */
  openSpot: number | null;
}

/**
 * Time-weighted average price observed so far, and the integral including the
 * tail from the last observation to `now`.
 *
 * Returns null before the window opens or before any price has been seen.
 */
export function twapSoFar(
  record: MarketRecord,
  now: number,
): { integralSec: number; elapsedSec: number; twap: number } | null {
  if (record.twapLastTs === 0 || record.twapLastPrice <= 0) return null;
  const openTime = record.market.openTime;
  if (now <= openTime) return null;
  const tailMs = Math.max(0, Math.min(now, record.market.closeTime) - record.twapLastTs);
  const integralMs = record.twapIntegral + record.twapLastPrice * tailMs;
  const elapsedMs = Math.max(1, Math.min(now, record.market.closeTime) - openTime);
  return {
    integralSec: integralMs / 1000,
    elapsedSec: elapsedMs / 1000,
    twap: integralMs / elapsedMs,
  };
}

export class MarketRegistry {
  private readonly records = new Map<string, MarketRecord>();
  /**
   * Timestamp of the first reference price this process ever saw.
   * `null` rather than 0: a real timestamp of 0 must still latch the guard.
   */
  private firstObservationTs: number | null = null;
  /** Same guard as {@link firstObservationTs}, for the spot stream. */
  private firstSpotTs: number | null = null;

  constructor(
    private readonly logger: Logger = nullLogger,
    private readonly options: MarketRegistryOptions = {},
  ) {}

  private get minJoinSec(): number {
    return this.options.minJoinSec ?? 45;
  }

  private get maxBookAgeMs(): number {
    return this.options.maxBookAgeMs ?? 10_000;
  }

  /** Whether this market's book is recent enough to price against. */
  bookFresh(record: MarketRecord, now: number): boolean {
    return record.book !== null && now - record.book.ts <= this.maxBookAgeMs;
  }

  /**
   * Whether a market whose open we missed is still worth joining.
   *
   * The contract settles on the average over the *final* `twapWindowSec`, so
   * the realised path before that window has no bearing on the price: strike
   * plus current price is enough. That stops being true once the averaging
   * window has started, since part of the average is then already fixed at
   * values we never saw. Joining is therefore allowed until shortly before it
   * opens, and refused after.
   */
  recoverable(record: MarketRecord, now: number): boolean {
    return record.market.closeTime - now > this.minJoinSec * 1000;
  }

  /** Markets awaiting a historical strike, oldest close first. */
  pendingStrike(now: number): MarketRecord[] {
    return this.all()
      .filter((r) => !r.resolved && r.strike === null && r.strikeSource === 'pending' && this.recoverable(r, now))
      .sort((a, b) => a.market.closeTime - b.market.closeTime);
  }

  /**
   * Adopt a strike recovered from the settlement stream's history.
   *
   * Write-once like every other path: a strike already established by
   * observation always wins, so a slow backfill can never clobber the truth.
   */
  adoptHistoricalStrike(marketId: string, strike: number, now: number): boolean {
    const record = this.records.get(marketId);
    if (!record || record.resolved || record.strike !== null) return false;
    if (!Number.isFinite(strike) || strike <= 0) return false;
    if (!this.recoverable(record, now)) {
      record.strikeSource = 'late';
      return false;
    }
    record.strike = strike;
    record.strikeSource = 'historical';
    this.logger.info('strike recovered from stream history', {
      id: marketId,
      slug: record.market.slug,
      strike,
    });
    return true;
  }

  /** Insert or update a market definition without ever clobbering a strike. */
  upsert(market: BinaryMarket): MarketRecord {
    const existing = this.records.get(market.id);
    if (existing) {
      existing.market = market;
      if (existing.strike === null && market.strike !== null) {
        existing.strike = market.strike;
        existing.strikeSource = 'venue';
      }
      return existing;
    }
    const record: MarketRecord = {
      market,
      book: null,
      strike: market.strike,
      strikeSource: market.strike !== null ? 'venue' : 'unknown',
      resolved: false,
      winner: null,
      openSpot: null,
      twapIntegral: 0,
      twapLastTs: 0,
      twapLastPrice: 0,
      closingPrice: null,
    };
    this.records.set(market.id, record);
    this.logger.info('market registered', {
      id: market.id,
      slug: market.slug,
      closeIn: Math.round((market.closeTime - Date.now()) / 1000),
    });
    return record;
  }

  updateBook(book: MarketBook): MarketRecord | undefined {
    const record = this.records.get(book.marketId);
    if (record) record.book = book;
    return record;
  }

  /**
   * Feed the latest reference price. Any market whose candle has opened and
   * whose strike is still unknown adopts this price, once.
   */
  /**
   * Feed a print from the settlement series' **spot** stream.
   *
   * Only ever latches each window's opening spot; the current value is held by
   * the caller. Kept here rather than in the bot so the snapshot is evicted
   * with the record it belongs to, and so the "did we witness the open?" guard
   * sits beside the identical one protecting the strike.
   */
  observeSpotPrice(ts: number, price: number): void {
    if (!Number.isFinite(price) || price <= 0) return;
    if (this.firstSpotTs === null) this.firstSpotTs = ts;
    for (const record of this.records.values()) {
      if (record.resolved || record.openSpot !== null) continue;
      const { openTime } = record.market;
      if (ts < openTime) continue;
      // The open predates this process — the same trap as the strike, where
      // adopting the current value would report a $0 move on a window that has
      // already run. Display-only, so it stays null instead of being recovered.
      if (openTime < this.firstSpotTs) continue;
      record.openSpot = price;
    }
  }

  observeReferencePrice(ts: number, price: number): void {
    if (!Number.isFinite(price) || price <= 0) return;
    if (this.firstObservationTs === null) this.firstObservationTs = ts;
    for (const record of this.records.values()) {
      if (record.resolved) continue;
      const { openTime, closeTime } = record.market;
      if (ts < openTime) continue;

      if (record.strike === null) {
        // The strike is the settlement series' value at the window *open*. A
        // process that starts mid-window never saw that instant, and adopting
        // the *current* price instead silently reports a huge fake edge
        // (observed live at ~20c against a correctly priced book). So the
        // current price is never a substitute — but the real value is not lost
        // either: it is a past value of a published stream, and a backfiller
        // fetches it. Until then the market simply has no strike.
        if (this.firstObservationTs !== null && openTime < this.firstObservationTs) {
          const next = this.recoverable(record, ts) ? 'pending' : 'late';
          if (record.strikeSource !== next) {
            record.strikeSource = next;
            this.logger.info(
              next === 'pending'
                ? 'window already open at startup: recovering strike from stream history'
                : 'skipping market: too little time left to join safely',
              {
                id: record.market.id,
                slug: record.market.slug,
                missedSec: Math.round(((this.firstObservationTs ?? 0) - openTime) / 1000),
              },
            );
          }
          continue;
        }
        record.strike = price;
        record.strikeSource = 'observed';
        this.logger.info('strike established', { id: record.market.id, strike: price, ts });
      }

      // Accumulate the TWAP integral, holding the previous price until now.
      // Clamped to the window so a late print cannot extend the average.
      const capped = Math.min(ts, closeTime);
      if (record.twapLastTs === 0) {
        // Anchor at the window open, not at the first print we happened to see.
        // Anchoring late leaves the opening slice out of the integral while
        // `elapsed` still counts it, biasing every average slightly downward —
        // enough to flip a market that settles within a hair of the strike.
        record.twapLastTs = openTime;
      } else if (capped > record.twapLastTs) {
        record.twapIntegral += record.twapLastPrice * (capped - record.twapLastTs);
        record.twapLastTs = capped;
      }
      record.twapLastPrice = price;
      // Freeze the settlement value at the close; later ticks must not move it.
      if (ts <= closeTime) record.closingPrice = price;
    }
  }

  markResolved(marketId: string, winner: 'YES' | 'NO'): void {
    const record = this.records.get(marketId);
    if (!record) return;
    record.resolved = true;
    record.winner = winner;
  }

  get(marketId: string): MarketRecord | undefined {
    return this.records.get(marketId);
  }

  all(): MarketRecord[] {
    return [...this.records.values()];
  }

  /**
   * Markets that are open, have a known strike and a two-sided book, ordered by
   * time remaining. This is the set the strategy is allowed to look at.
   */
  tradable(now: number): MarketRecord[] {
    return this.all()
      .filter(
        (r) =>
          !r.resolved && r.strike !== null && this.bookFresh(r, now) && r.market.closeTime > now,
      )
      .sort((a, b) => a.market.closeTime - b.market.closeTime);
  }

  /** Drop markets that closed more than `graceMs` ago. */
  prune(now: number, graceMs = 120_000): void {
    for (const [id, record] of this.records) {
      if (record.market.closeTime < now - graceMs) this.records.delete(id);
    }
  }
}

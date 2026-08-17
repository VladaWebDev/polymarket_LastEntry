/**
 * Per-window decision trail.
 *
 * The journal keeps **one row per window** — the reading the bot acted on and
 * how it resolved. That is the right shape for scoring the strategy across
 * hundreds of windows, and the wrong shape for the question "what happened in
 * *this* window?".
 *
 * Answering that needs the sequence: how the margin moved as the average filled
 * in, what the book was doing, which gate was refusing at each moment, when an
 * order went out and at what price. None of it survives anywhere else — the
 * venue deletes the book at resolution, and the dashboard's chart carries
 * prices but not decisions.
 *
 * So each window keeps a short trail, held in memory and written to disk when
 * the window settles. It remains an inspection aid rather than a measurement —
 * the journal is what scores the strategy — but it is kept across restarts,
 * because the window worth examining is usually one that has just resolved
 * badly, and a restart in between would erase exactly that one.
 *
 * Two rules shape what lands in it:
 *
 *  - **Only the last {@link TRAIL_RECORD_WITHIN_SEC} seconds.** The bot cannot
 *    act before the entry band opens, so earlier ticks record a price drifting
 *    with nothing deciding about it.
 *  - **Looks are throttled, actions are not.** The decision loop runs at 4 Hz
 *    and mostly repeats itself, so routine observations are sampled once a
 *    second; orders, fills and the settlement are recorded whenever they occur,
 *    because each happened exactly once and losing it would leave a gap.
 */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { JOURNAL_VIEW_ROWS } from './journal.js';
import { nullLogger, type Logger } from '../core/logger.js';

/**
 * Seconds before the close that routine observations are kept for.
 *
 * The bot can only act inside the entry band, so the minutes before it are a
 * price drifting with nothing deciding about it — 300 samples per window to
 * record the four that mattered. Trimming to the band cuts the trail by ~3x,
 * which is what makes keeping it on disk cheap.
 *
 * It must cover the whole of `contested.maxSecondsToExpiry`: an entry taken at
 * the top of the band would otherwise leave no record of the ticks that led to
 * it, which is the one thing the trail exists to answer.
 *
 * Actions are exempt: an order, a fill or a settlement is recorded whenever it
 * happens. Each occurred exactly once and no sampling rule may drop it.
 */
export const TRAIL_RECORD_WITHIN_SEC = 90;

/**
 * Windows retained, in memory and when reloading from disk.
 *
 * Sized from {@link JOURNAL_VIEW_ROWS}, because every journal row on the
 * dashboard is clickable and asks for that window's trail: a shorter buffer
 * does not degrade gracefully, it turns most of the page's rows into "nothing
 * retained". The extra slots cover the live window and any upcoming ones the
 * venue has already published, which hold a slot each from the moment they are
 * seen.
 */
export const TRAIL_WINDOWS = JOURNAL_VIEW_ROWS + 4;

export type TrailKind = 'look' | 'order' | 'fill' | 'settle';

export interface TrailEvent {
  readonly ts: number;
  /** Seconds to expiry when this happened. */
  readonly tau: number;
  readonly kind: TrailKind;

  // --- what the model saw (kind: 'look') ---------------------------------
  readonly marginUsd?: number;
  readonly flipMoveUsd?: number | null;
  readonly pUp?: number;
  readonly book?: number | null;
  /**
   * The two legs as the venue actually quoted them.
   *
   * `book` above is one blended implied probability, so a chart drawn from it
   * can only show UP and `1 - UP` — two views of a single number, where the
   * mirror hides that the legs are quoted separately and do not sum to one.
   * These are the real quotes: the gap between a side's bid and ask is the
   * spread the bot has to cross, and the gap between `upAsk` and `1 - downBid`
   * is the venue's own two-sided pricing.
   *
   * Absent on trails written before this was recorded, so a reader must fall
   * back to `book` rather than assume them present.
   */
  readonly upBid?: number | null;
  readonly upAsk?: number | null;
  readonly downBid?: number | null;
  readonly downAsk?: number | null;
  /** True when the window cleared every state gate. */
  readonly qualified?: boolean;
  /** Why no order went out. Null on the ticks where one did. */
  readonly blockedBy?: string | null;

  // --- what it did (kind: 'order' | 'fill') ------------------------------
  readonly outcome?: 'YES' | 'NO';
  readonly price?: number;
  readonly shares?: number;
  readonly feeUsd?: number;
  readonly reason?: string;

  // --- how it ended (kind: 'settle') -------------------------------------
  readonly winner?: 'YES' | 'NO';
  readonly pnlUsd?: number;
}

/**
 * One book sample: `[ts, upBid, upAsk, downBid, downAsk]`.
 *
 * A tuple rather than an object because there are ~300 of these per window and
 * they are written to disk: the field names would be two thirds of the bytes,
 * repeated on every sample, for no information.
 */
export type PriceSample = readonly [
  ts: number,
  upBid: number | null,
  upAsk: number | null,
  downBid: number | null,
  downAsk: number | null,
];

/** The four quotes of one book sample: `[upBid, upAsk, downBid, downAsk]`. */
export type BookQuotes = readonly [
  upBid: number | null,
  upAsk: number | null,
  downBid: number | null,
  downAsk: number | null,
];

export interface WindowTrail {
  readonly marketId: string;
  readonly slug: string;
  readonly openTime: number;
  readonly closeTime: number;
  readonly events: readonly TrailEvent[];
  /**
   * The book across the **whole** window, unlike `events`.
   *
   * The two answer different questions and so are kept for different spans.
   * `events` explains a decision, and decisions only happen in the entry band,
   * so keeping five minutes of them is 240 samples of a price nothing was
   * deciding about. The chart asks what the market did all window, which needs
   * every minute — but only the quotes, not the model state that makes an
   * event heavy.
   */
  readonly prices: readonly PriceSample[];
}

export class TrailStore {
  private readonly byMarket = new Map<string, TrailEvent[]>();
  private readonly pricesByMarket = new Map<string, PriceSample[]>();
  private readonly meta = new Map<string, { slug: string; openTime: number; closeTime: number }>();
  private readonly lastLookAt = new Map<string, number>();
  private readonly lastPriceAt = new Map<string, number>();

  constructor(
    /** @see TRAIL_WINDOWS */
    private readonly maxWindows = TRAIL_WINDOWS,
    /** Events kept per window; the recorded band yields ~90 looks at 1 Hz. */
    private readonly maxEvents = 120,
    private readonly lookIntervalMs = 1_000,
    /** @see TRAIL_RECORD_WITHIN_SEC */
    private readonly recordWithinSec = TRAIL_RECORD_WITHIN_SEC,
    /** Book samples kept per window: a 5-minute window at 1 Hz, plus slack. */
    private readonly maxPrices = 320,
  ) {}

  /** The span this store records, so the UI can scale its axis to match. */
  get recordWindowSec(): number {
    return this.recordWithinSec;
  }

  /** Register a window so the trail can be found by close time later. */
  note(marketId: string, slug: string, openTime: number, closeTime: number): void {
    if (!this.meta.has(marketId)) this.meta.set(marketId, { slug, openTime, closeTime });
    this.evict();
  }

  /**
   * Record the book, at most once per `lookIntervalMs`, for the whole window.
   *
   * Kept separate from `look` on purpose. This runs from the moment a book
   * exists — before the strike is known and before the tracker is warm — so
   * the chart covers windows the model never got a reading for, which `look`
   * by construction cannot.
   */
  price(marketId: string, ts: number, quotes: BookQuotes): boolean {
    const last = this.lastPriceAt.get(marketId) ?? Number.NEGATIVE_INFINITY;
    if (ts - last < this.lookIntervalMs) return false;
    this.lastPriceAt.set(marketId, ts);
    let list = this.pricesByMarket.get(marketId);
    if (!list) {
      list = [];
      this.pricesByMarket.set(marketId, list);
    }
    list.push([ts, quotes[0], quotes[1], quotes[2], quotes[3]]);
    if (list.length > this.maxPrices) list.splice(0, list.length - this.maxPrices);
    return true;
  }

  /**
   * Record a routine observation, at most once per `lookIntervalMs`.
   *
   * Returns false when the sample was dropped, so a caller doing expensive
   * formatting can skip it.
   */
  look(marketId: string, event: TrailEvent): boolean {
    // Outside the recorded span there is nothing to decide, so nothing to
    // explain. Checked before the throttle so a dropped look does not consume
    // the 1 Hz slot that the first in-band sample should get.
    if (event.tau > this.recordWithinSec) return false;
    const last = this.lastLookAt.get(marketId) ?? Number.NEGATIVE_INFINITY;
    if (event.ts - last < this.lookIntervalMs) return false;
    this.lastLookAt.set(marketId, event.ts);
    this.push(marketId, event);
    return true;
  }

  /** Record something that happened once and must not be sampled away. */
  action(marketId: string, event: TrailEvent): void {
    this.push(marketId, event);
  }

  get(marketId: string): WindowTrail | null {
    const meta = this.meta.get(marketId);
    if (!meta) return null;
    // A registered window with nothing recorded yet — the next one, or one the
    // bot has not assessed — is an *empty* trail, not an unknown one. Returning
    // null would have the UI report "no trail retained" for a window that is
    // simply still ahead of us.
    return {
      marketId,
      slug: meta.slug,
      openTime: meta.openTime,
      closeTime: meta.closeTime,
      events: this.byMarket.get(marketId) ?? [],
      prices: this.pricesByMarket.get(marketId) ?? [],
    };
  }

  /** Look a trail up the way the dashboard identifies a window. */
  byCloseTime(closeTime: number): WindowTrail | null {
    for (const [marketId, meta] of this.meta) {
      if (meta.closeTime === closeTime) return this.get(marketId);
    }
    return null;
  }

  /**
   * Reinstate a trail read back from disk.
   *
   * Deliberately not `note` + replay: the events are already sampled and
   * trimmed, and pushing them back through `look` would re-apply the 1 Hz
   * throttle to timestamps that have already been through it, thinning a
   * restored window a second time on every restart.
   */
  restore(trail: WindowTrail): void {
    if (!trail.marketId || !Array.isArray(trail.events)) return;
    this.meta.set(trail.marketId, {
      slug: trail.slug,
      // Trails written before the open was recorded still have to place their
      // chart somewhere, and a 5-minute window is the venue's fixed bucket.
      openTime: trail.openTime ?? trail.closeTime - 300_000,
      closeTime: trail.closeTime,
    });
    this.byMarket.set(trail.marketId, [...trail.events]);
    if (Array.isArray(trail.prices)) this.pricesByMarket.set(trail.marketId, [...trail.prices]);
    const last = trail.events[trail.events.length - 1];
    if (last) this.lastLookAt.set(trail.marketId, last.ts);
    const lastPrice = trail.prices?.[trail.prices.length - 1];
    if (lastPrice) this.lastPriceAt.set(trail.marketId, lastPrice[0]);
    this.evict();
  }

  private push(marketId: string, event: TrailEvent): void {
    let list = this.byMarket.get(marketId);
    if (!list) {
      list = [];
      this.byMarket.set(marketId, list);
    }
    list.push(event);
    // Drop from the front: the end of a window is where the decisions are, so
    // the oldest observations are the ones worth losing.
    if (list.length > this.maxEvents) list.splice(0, list.length - this.maxEvents);
  }

  /** Keep the newest `maxWindows` by close time. */
  private evict(): void {
    if (this.meta.size <= this.maxWindows) return;
    const oldest = [...this.meta.entries()]
      .sort((a, b) => a[1].closeTime - b[1].closeTime)
      .slice(0, this.meta.size - this.maxWindows);
    for (const [marketId] of oldest) {
      this.meta.delete(marketId);
      this.byMarket.delete(marketId);
      this.pricesByMarket.delete(marketId);
      this.lastLookAt.delete(marketId);
      this.lastPriceAt.delete(marketId);
    }
  }
}

/**
 * The trail's on-disk record.
 *
 * The trail is written for the same reason the journal is: a window's story is
 * only interesting *after* it resolves badly, and a restart between the trade
 * and the question would erase exactly the window worth looking at. One JSONL
 * line per window, appended when it settles.
 *
 * Kept separate from the journal rather than folded into it. The journal is one
 * row per window and is read by scoring tools that would have to skip a nested
 * event array; the trail is bulky, is only ever read back whole, and is
 * expendable — losing it costs an explanation, not a measurement.
 */
export class TrailArchive {
  private opened = false;

  constructor(
    private readonly path: string,
    private readonly logger: Logger = nullLogger,
  ) {}

  append(trail: WindowTrail): void {
    // Events *or* prices: a window the model never got a reading for has no
    // events at all, and skipping it would drop the only record of what its
    // book did — the case the price series exists to cover.
    if (trail.events.length === 0 && trail.prices.length === 0) return;
    try {
      if (!this.opened) {
        mkdirSync(dirname(this.path), { recursive: true });
        this.opened = true;
      }
      appendFileSync(this.path, `${JSON.stringify(trail)}\n`, 'utf8');
    } catch (err) {
      // Not fatal and not loud: unlike the journal, a lost trail costs an
      // explanation rather than a measurement, and the session stays scoreable.
      this.logger.warn('trail write failed', { path: this.path, error: String(err) });
    }
  }

  /** The newest `limit` windows on disk, oldest first so `restore` evicts right. */
  load(limit: number): WindowTrail[] {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch {
      return []; // no file yet is the normal first run, not an error
    }
    const lines = text.split('\n').filter((l) => l.length > 0);
    const out: WindowTrail[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        const parsed = JSON.parse(line) as WindowTrail;
        if (parsed && typeof parsed.marketId === 'string' && Array.isArray(parsed.events)) out.push(parsed);
      } catch {
        // A half-written final line is expected after a hard kill. Skip it.
      }
    }
    out.sort((a, b) => a.closeTime - b.closeTime);
    return out;
  }
}

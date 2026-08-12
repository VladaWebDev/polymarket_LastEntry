/**
 * Recovers strikes for markets whose window opened before the bot started.
 *
 * The strike is the settlement series' value at the window open. A process that
 * starts mid-window never observed that instant, and substituting the current
 * price fabricates a large edge, so such markets used to be skipped outright —
 * costing up to a full window of dead time on every restart (measured live at
 * 2m30s).
 *
 * That skip was over-conservative. The strike is not unknowable, merely
 * unobserved: it is a past value of a *published* stream, and Chainlink Data
 * Streams serves reports by timestamp. This service fetches it. Verified
 * against windows whose strikes the bot had already established live — the
 * recovered price matched bit-for-bit.
 *
 * The resolver is injected, so the whole path is testable without a network.
 *
 * ```mermaid
 * flowchart LR
 *   R[MarketRegistry] -- pendingStrike(now) --> B[StrikeBackfiller]
 *   B -- resolveStrikeAt(openTime) --> C[Chainlink history]
 *   C -- price --> B
 *   B -- adoptHistoricalStrike --> R
 *   R -- tradable --> E[TradingEngine]
 * ```
 */

import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { nullLogger } from '../core/logger.js';
import type { MarketRegistry } from './marketRegistry.js';

/** Resolves the settlement series' value at an instant, or null if unavailable. */
export type StrikeResolver = (tsMs: number) => Promise<number | null>;

export interface StrikeBackfillerDeps {
  readonly registry: MarketRegistry;
  readonly resolveStrikeAt: StrikeResolver;
  readonly clock: Clock;
  readonly logger?: Logger;
  /** Give up on a market after this many failed attempts. Default 3. */
  readonly maxAttempts?: number;
}

export class StrikeBackfiller {
  /** Markets with a fetch in flight — one request per market at a time. */
  private readonly inFlight = new Set<string>();
  private readonly attempts = new Map<string, number>();

  constructor(private readonly deps: StrikeBackfillerDeps) {}

  private get log(): Logger {
    return this.deps.logger ?? nullLogger;
  }

  private get maxAttempts(): number {
    return this.deps.maxAttempts ?? 3;
  }

  /**
   * Kick off recovery for every market still waiting on a strike.
   *
   * Safe to call on every tick: in-flight and exhausted markets are skipped, so
   * a market costs at most `maxAttempts` requests for its lifetime. Returns
   * once all requests started by *this* call have settled.
   */
  async run(): Promise<void> {
    const now = this.deps.clock.now();
    const pending = this.deps.registry
      .pendingStrike(now)
      .filter((r) => !this.inFlight.has(r.market.id))
      .filter((r) => (this.attempts.get(r.market.id) ?? 0) < this.maxAttempts);
    if (pending.length === 0) return;

    await Promise.all(
      pending.map(async (record) => {
        const id = record.market.id;
        this.inFlight.add(id);
        this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1);
        try {
          const strike = await this.deps.resolveStrikeAt(record.market.openTime);
          if (strike === null) return;
          // Re-check the clock: the fetch may have outlived the join window.
          this.deps.registry.adoptHistoricalStrike(id, strike, this.deps.clock.now());
        } catch (err) {
          this.log.warn('strike backfill failed', { id, error: String(err) });
        } finally {
          this.inFlight.delete(id);
        }
      }),
    );
  }

  /** Drop bookkeeping for markets the registry no longer holds. */
  prune(): void {
    const live = new Set(this.deps.registry.all().map((r) => r.market.id));
    for (const id of [...this.attempts.keys()]) if (!live.has(id)) this.attempts.delete(id);
  }
}

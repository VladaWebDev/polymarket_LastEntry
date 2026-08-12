/**
 * Data-source contracts.
 *
 * Every feed — live websocket, recorded tape, synthetic simulator — implements
 * {@link DataFeed}. The rest of the bot is written against this interface only,
 * which is what makes `sim`, `backtest`, `paper` and `live` the same code path.
 */

import type { BinaryMarket, MarketEvent } from '../core/types.js';

export interface FeedHealth {
  readonly name: string;
  readonly connected: boolean;
  /** Epoch ms of the last message of any kind. */
  readonly lastMessageAt: number;
  readonly reconnects: number;
  readonly errors: number;
  readonly stale: boolean;
}

export interface DataFeed {
  readonly name: string;
  /** Open connections / start timers. Resolves once the first snapshot lands. */
  start(): Promise<void>;
  /** Close everything. Must be idempotent. */
  stop(): Promise<void>;
  /** Register the sink for events produced by this feed. */
  onEvent(handler: (event: MarketEvent) => void): void;
  health(): FeedHealth;
}

/** Discovery of the rolling 5-minute markets. */
export interface MarketDiscovery {
  /** Markets currently open for trading, soonest close first. */
  activeMarkets(): Promise<BinaryMarket[]>;
}

/** Exponential backoff with full jitter, shared by all reconnect loops. */
export class Backoff {
  private attempt = 0;

  constructor(
    private readonly minMs: number,
    private readonly maxMs: number,
    private readonly rng: () => number = Math.random,
  ) {}

  next(): number {
    const exp = Math.min(this.maxMs, this.minMs * 2 ** this.attempt);
    this.attempt++;
    return this.minMs + this.rng() * (exp - this.minMs);
  }

  reset(): void {
    this.attempt = 0;
  }

  get attempts(): number {
    return this.attempt;
  }
}

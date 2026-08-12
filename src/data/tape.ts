/**
 * Event tapes: record live events to JSONL, replay them deterministically.
 *
 * A tape is the unit of reproducibility. The exact byte stream that produced a
 * live session can be replayed through the identical pipeline in the
 * backtester, which is the only honest way to debug "why did it do that".
 */

import { appendFileSync, createReadStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { nullLogger } from '../core/logger.js';
import type { MarketEvent } from '../core/types.js';
import type { DataFeed, FeedHealth } from './types.js';

/** Buffered JSONL writer. Flushes on a size threshold and on {@link close}. */
export class TapeRecorder {
  private buffer: string[] = [];
  private written = 0;

  constructor(
    private readonly path: string,
    private readonly flushEvery = 200,
    private readonly logger: Logger = nullLogger,
  ) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
  }

  record(event: MarketEvent): void {
    this.buffer.push(JSON.stringify(event));
    if (this.buffer.length >= this.flushEvery) this.flush();
  }

  flush(): void {
    if (this.buffer.length === 0) return;
    appendFileSync(this.path, `${this.buffer.join('\n')}\n`);
    this.written += this.buffer.length;
    this.buffer = [];
  }

  close(): void {
    this.flush();
    this.logger.info('tape closed', { path: this.path, events: this.written });
  }

  get count(): number {
    return this.written + this.buffer.length;
  }
}

/** Stream a JSONL tape back as domain events, in file order. */
export async function* readTape(path: string): AsyncGenerator<MarketEvent> {
  if (!existsSync(path)) throw new Error(`tape not found: ${path}`);
  const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      yield JSON.parse(trimmed) as MarketEvent;
    } catch {
      // A truncated final line is normal when a session was killed.
    }
  }
}

/** Load a whole tape into memory (fine for a few hours of 5-minute markets). */
export async function loadTape(path: string): Promise<MarketEvent[]> {
  const out: MarketEvent[] = [];
  for await (const event of readTape(path)) out.push(event);
  return out;
}

/**
 * A {@link DataFeed} that replays an in-memory event array, advancing a
 * {@link Clock} to each event's timestamp. Used by the backtester and by
 * end-to-end tests.
 */
export class ReplayFeed implements DataFeed {
  readonly name = 'replay';
  private handler: ((event: MarketEvent) => void) | null = null;
  private index = 0;
  private lastMessageAt = 0;

  constructor(
    private readonly events: readonly MarketEvent[],
    private readonly clock: { setTime(ts: number): void; now(): number },
  ) {}

  onEvent(handler: (event: MarketEvent) => void): void {
    this.handler = handler;
  }

  async start(): Promise<void> {
    /* replay is pulled, not pushed — see run() */
  }

  async stop(): Promise<void> {
    this.index = this.events.length;
  }

  health(): FeedHealth {
    return {
      name: this.name,
      connected: this.index < this.events.length,
      lastMessageAt: this.lastMessageAt,
      reconnects: 0,
      errors: 0,
      stale: false,
    };
  }

  get remaining(): number {
    return this.events.length - this.index;
  }

  /**
   * Emit the next event, advancing the clock. Returns false at end of tape.
   *
   * The clock moves **monotonically**: it never rewinds for an event stamped
   * earlier than one already replayed. This is not defensive padding — a real
   * recording is genuinely not sorted by `ts`, because the feeds do not share a
   * clock. `pmBook` and `book` are stamped with the local `clock.now()` at
   * receipt, while `trade` carries Binance's own exchange timestamp and
   * `reference` carries Chainlink's `observationsTimestamp`; both of those are
   * necessarily older than the moment the bytes arrived. Measured on a live
   * recording: **15.0% of events arrive stamped before their predecessor**, by
   * up to 4,079 ms.
   *
   * `ManualClock.setTime` rejects going backwards, so replaying a recorded tape
   * used to abort outright — which silently broke the one workflow that gives
   * an honest backtest ("record a tape, then replay it").
   *
   * Clamping rather than sorting is the faithful choice: the live bot processed
   * these events in *arrival* order against a monotonic wall clock, and that is
   * exactly what this reproduces. Sorting by `ts` would replay an ordering the
   * bot never actually saw.
   */
  step(): boolean {
    const event = this.events[this.index];
    if (!event) return false;
    this.index++;
    const ts = Math.max(this.clock.now(), event.ts);
    this.clock.setTime(ts);
    this.lastMessageAt = ts;
    this.handler?.(event);
    return true;
  }

  /** Drain the whole tape. `onProgress` fires every `progressEvery` events. */
  run(onProgress?: (done: number, total: number) => void, progressEvery = 5_000): void {
    while (this.step()) {
      if (onProgress && this.index % progressEvery === 0) onProgress(this.index, this.events.length);
    }
    onProgress?.(this.index, this.events.length);
  }
}

/** Wrap any feed so every event it produces is also written to a tape. */
export function teeToTape(feed: DataFeed, recorder: TapeRecorder): DataFeed {
  const original = feed.onEvent.bind(feed);
  return {
    name: feed.name,
    start: () => feed.start(),
    stop: async () => {
      await feed.stop();
      recorder.flush();
    },
    health: () => feed.health(),
    onEvent: (handler: (event: MarketEvent) => void) => {
      original((event) => {
        recorder.record(event);
        handler(event);
      });
    },
  };
}

/** Merge several feeds behind one {@link DataFeed} facade. */
export class CompositeFeed implements DataFeed {
  readonly name = 'composite';
  private handler: ((event: MarketEvent) => void) | null = null;

  constructor(
    private readonly feeds: readonly DataFeed[],
    private readonly clock?: Clock,
  ) {}

  onEvent(handler: (event: MarketEvent) => void): void {
    this.handler = handler;
    for (const feed of this.feeds) feed.onEvent((event) => this.handler?.(event));
  }

  async start(): Promise<void> {
    await Promise.all(this.feeds.map((f) => f.start()));
  }

  async stop(): Promise<void> {
    await Promise.all(this.feeds.map((f) => f.stop()));
  }

  health(): FeedHealth {
    const parts = this.feeds.map((f) => f.health());
    return {
      name: this.name,
      connected: parts.every((p) => p.connected),
      lastMessageAt: Math.max(0, ...parts.map((p) => p.lastMessageAt)),
      reconnects: parts.reduce((a, p) => a + p.reconnects, 0),
      errors: parts.reduce((a, p) => a + p.errors, 0),
      stale: parts.some((p) => p.stale),
    };
  }

  /** Per-feed health, for the dashboard. */
  parts(): FeedHealth[] {
    return this.feeds.map((f) => f.health());
  }

  now(): number {
    return this.clock?.now() ?? Date.now();
  }
}

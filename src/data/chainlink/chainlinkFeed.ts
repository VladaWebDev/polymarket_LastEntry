/**
 * Chainlink Data Streams reference feed.
 *
 * This is the series the venue actually settles on. Polymarket's BTC 5-minute
 * markets resolve against `btc-usd-twap-30s-streams`, so the strike and the
 * realised TWAP integral must come from here — not from Binance, which is a
 * different series (measured live: Chainlink spot and Binance mid differed by
 * ~$45, and Binance spot vs its own 30s TWAP disagrees on which side of the
 * strike the price sits ~10% of the time).
 *
 * Binance stays in the system, but for a different job: drift, volatility and
 * microstructure. See `docs/ARCHITECTURE.md` §4.
 *
 * Two things are worth knowing about the wire format:
 *
 *  - **Auth is HMAC-SHA256** over `"<METHOD> <path> <sha256(body)> <key> <ts>"`,
 *    with the timestamp in **milliseconds**.
 *  - **Reports are ABI-encoded blobs**, not JSON numbers. The outer envelope is
 *    `(bytes32[3] context, bytes reportBlob, bytes32[] rs, bytes32[] ss,
 *    bytes32 rawVs)`; the price lives inside `reportBlob` at a word offset that
 *    depends on the schema version encoded in the feed id's first two bytes.
 *    Decoded here directly rather than pulling in a full ABI library.
 */

import { createHmac, createHash } from 'node:crypto';
import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/logger.js';
import { nullLogger } from '../../core/logger.js';
import type { MarketEvent } from '../../core/types.js';
import type { ChainlinkConfig } from '../../config/venues.js';
import type { FetchLike } from '../binance/binanceFeed.js';
import { Backoff, type DataFeed, type FeedHealth } from '../types.js';

/** One decoded Data Streams report. */
export interface StreamReport {
  readonly feedId: string;
  /** Price in human units (the wire value is scaled by 1e18). */
  readonly price: number;
  /** Seconds since epoch the observation was made. */
  readonly observationsTimestamp: number;
  readonly validFromTimestamp: number;
  /** Present only on v3 (crypto) schema feeds. */
  readonly bid?: number;
  readonly ask?: number;
}

const WORD = 32;
const SCALE = 1e18;

/** Report schema version, encoded in the first two bytes of the feed id. */
export function schemaVersion(feedId: string): number {
  const hex = feedId.startsWith('0x') ? feedId.slice(2) : feedId;
  return parseInt(hex.slice(0, 4), 16);
}

function word(buf: Buffer, index: number): Buffer {
  return buf.subarray(index * WORD, (index + 1) * WORD);
}

/** Big-endian unsigned integer from a 32-byte word. */
function toUint(w: Buffer): bigint {
  return BigInt(`0x${w.toString('hex')}`);
}

/** Two's-complement signed integer from a 32-byte word. */
function toInt(w: Buffer): bigint {
  const v = toUint(w);
  return v >= 1n << 255n ? v - (1n << 256n) : v;
}

/** Scale an 18-decimal fixed-point integer to a JS number. */
function fromWei(v: bigint): number {
  return Number(v) / SCALE;
}

/**
 * Decode a `fullReport` hex blob.
 *
 * Envelope head is 7 words: `context[3]`, then offsets for `reportBlob`, `rs`
 * and `ss`, then `rawVs`. The blob itself is a flat tuple of static fields, so
 * the price is simply word 6 (v2: no bid/ask) or word 6 with bid/ask at 7 and 8
 * (v3).
 */
export function decodeFullReport(fullReportHex: string, feedIdHint?: string): StreamReport {
  const hex = fullReportHex.startsWith('0x') ? fullReportHex.slice(2) : fullReportHex;
  const raw = Buffer.from(hex, 'hex');
  if (raw.length < 7 * WORD) throw new Error('fullReport too short to contain an envelope');

  const blobOffset = Number(toUint(word(raw, 3)));
  if (blobOffset + WORD > raw.length) throw new Error('reportBlob offset out of range');
  const blobLength = Number(toUint(raw.subarray(blobOffset, blobOffset + WORD)));
  const blob = raw.subarray(blobOffset + WORD, blobOffset + WORD + blobLength);
  if (blob.length < 7 * WORD) throw new Error('reportBlob too short');

  const feedId = `0x${word(blob, 0).toString('hex')}`;
  const version = schemaVersion(feedIdHint ?? feedId);
  const report: StreamReport = {
    feedId,
    validFromTimestamp: Number(toUint(word(blob, 1))),
    observationsTimestamp: Number(toUint(word(blob, 2))),
    price: fromWei(toInt(word(blob, 6))),
    ...(version >= 3 && blob.length >= 9 * WORD
      ? { bid: fromWei(toInt(word(blob, 7))), ask: fromWei(toInt(word(blob, 8))) }
      : {}),
  };
  if (!Number.isFinite(report.price) || report.price <= 0) throw new Error('decoded a non-positive price');
  return report;
}

/**
 * Build the three auth headers Data Streams requires.
 *
 * `path` must include the query string, and the timestamp is milliseconds.
 * Exported so the signing can be unit-tested against a known vector.
 */
export function authHeaders(
  method: string,
  path: string,
  apiKey: string,
  userSecret: string,
  timestampMs: number,
  body = '',
): Record<string, string> {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const message = `${method} ${path} ${bodyHash} ${apiKey} ${timestampMs}`;
  const signature = createHmac('sha256', userSecret).update(message).digest('hex');
  return {
    Authorization: apiKey,
    'X-Authorization-Timestamp': String(timestampMs),
    'X-Authorization-Signature-SHA256': signature,
    // Data Streams sits behind a WAF that rejects default library user-agents
    // with a Cloudflare 1010 that looks exactly like an auth failure.
    'User-Agent': 'polymarket-btc5m-hedge-bot/1.0',
  };
}

export interface ChainlinkFeedDeps {
  /**
   * Value written into each event's `source`.
   *
   * Two instances of this feed can run at once — the 30s-TWAP stream the
   * contract settles on, and the BTC/USD spot stream it averages — and the
   * consumer has to tell their events apart. Defaults to `chainlink`, which is
   * what a single-stream wiring has always emitted.
   */
  readonly sourceLabel?: string;
  readonly config: ChainlinkConfig;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly fetchFn?: FetchLike;
}

/**
 * Polls the `latest` report for the configured settlement stream and emits it
 * as a `reference` event.
 *
 * REST polling rather than the websocket: the settlement series is a 30-second
 * average, so sub-second delivery buys nothing, and one authenticated GET is
 * far less to get wrong than a signed socket upgrade. The websocket remains the
 * upgrade path if the strike ever needs finer resolution.
 */
export class ChainlinkFeed implements DataFeed {
  readonly name = 'chainlink';

  private handler: ((event: MarketEvent) => void) | null = null;
  private timer: number | null = null;
  private running = false;
  private lastMessageAt = 0;
  private errors = 0;
  private reconnects = 0;
  private readonly backoff: Backoff;
  private lastObservation = 0;

  constructor(private readonly deps: ChainlinkFeedDeps) {
    this.backoff = new Backoff(500, 15_000);
  }

  private get log(): Logger {
    return this.deps.logger ?? nullLogger;
  }

  onEvent(handler: (event: MarketEvent) => void): void {
    this.handler = handler;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.poll();
    this.timer = this.deps.clock.setInterval(() => {
      void this.poll();
    }, this.deps.config.pollMs);
    this.log.info('chainlink feed started', {
      stream: this.deps.config.settlementStreamId.slice(0, 12),
      pollMs: this.deps.config.pollMs,
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== null) this.deps.clock.clearTimer(this.timer);
    this.timer = null;
  }

  health(): FeedHealth {
    const age = this.deps.clock.now() - this.lastMessageAt;
    return {
      name: this.name,
      connected: this.lastMessageAt > 0 && age <= this.deps.config.stalenessMs,
      lastMessageAt: this.lastMessageAt,
      reconnects: this.reconnects,
      errors: this.errors,
      stale: this.lastMessageAt === 0 || age > this.deps.config.stalenessMs,
    };
  }

  /**
   * Fetch the report the stream carried at a past instant, without emitting it.
   *
   * The venue's strike is this stream's value at the window open, so a process
   * that starts mid-window can recover the strike exactly rather than skip the
   * market. Verified against three windows whose strikes this bot had already
   * established live: the returned price matched bit-for-bit.
   *
   * The endpoint returns the first report at or after `tsSec`; a request for an
   * instant the stream has not reached yet is an error, not a wait.
   */
  async reportAt(tsSec: number): Promise<StreamReport | null> {
    const fetchFn = this.deps.fetchFn ?? (globalThis.fetch as unknown as FetchLike | undefined);
    if (!fetchFn) return null;
    const { restUrl, apiKey, userSecret, settlementStreamId } = this.deps.config;
    const path = `/api/v1/reports?feedID=${settlementStreamId}&timestamp=${Math.floor(tsSec)}`;
    try {
      const res = await fetchFn(`${restUrl}${path}`, {
        method: 'GET',
        headers: authHeaders('GET', path, apiKey, userSecret, this.deps.clock.now()),
      });
      if (!res.ok) throw new Error(`chainlink ${res.status}`);
      const payload = JSON.parse(await res.text()) as { report?: { fullReport?: string } };
      const fullReport = payload.report?.fullReport;
      if (!fullReport) throw new Error('no fullReport in response');
      return decodeFullReport(fullReport, settlementStreamId);
    } catch (err) {
      this.log.warn('chainlink historical report failed', { tsSec, error: String(err) });
      return null;
    }
  }

  /** Fetch and emit one report. Exposed so tests can drive it directly. */
  async poll(): Promise<StreamReport | null> {
    const fetchFn = this.deps.fetchFn ?? (globalThis.fetch as unknown as FetchLike | undefined);
    if (!fetchFn) return null;
    const { restUrl, apiKey, userSecret, settlementStreamId } = this.deps.config;
    const path = `/api/v1/reports/latest?feedID=${settlementStreamId}`;
    try {
      const res = await fetchFn(`${restUrl}${path}`, {
        method: 'GET',
        headers: authHeaders('GET', path, apiKey, userSecret, this.deps.clock.now()),
      });
      if (!res.ok) throw new Error(`chainlink ${res.status}`);
      const payload = JSON.parse(await res.text()) as { report?: { fullReport?: string } };
      const fullReport = payload.report?.fullReport;
      if (!fullReport) throw new Error('no fullReport in response');

      const report = decodeFullReport(fullReport, settlementStreamId);
      this.backoff.reset();
      this.lastMessageAt = this.deps.clock.now();

      // The stream republishes the same observation between updates; only emit
      // when the observation actually advanced, so the TWAP integral is not
      // fed duplicate samples that would distort its time weighting.
      if (report.observationsTimestamp <= this.lastObservation) return report;
      this.lastObservation = report.observationsTimestamp;

      this.handler?.({
        type: 'reference',
        ts: report.observationsTimestamp * 1000,
        price: report.price,
        source: this.deps.sourceLabel ?? 'chainlink',
      });
      return report;
    } catch (err) {
      this.errors++;
      this.reconnects++;
      this.log.warn('chainlink poll failed', { error: String(err), attempt: this.backoff.attempts });
      return null;
    }
  }
}

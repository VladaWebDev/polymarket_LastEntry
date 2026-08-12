/**
 * Polymarket CLOB feed.
 *
 * Responsibilities:
 *  - discover the rolling BTC 5-minute Up/Down markets (Gamma REST)
 *  - stream both outcome books over the market websocket
 *  - fall back to REST book polling whenever the socket is down, so the bot
 *    degrades to slower quotes instead of going blind
 *
 * Sockets and fetch are injected; nothing here touches the network in tests.
 */

import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/logger.js';
import { nullLogger } from '../../core/logger.js';
import type { BinaryMarket, BookLevel, MarketBook, MarketEvent, OrderBook } from '../../core/types.js';
import type { PolymarketConfig } from '../../config/venues.js';
import { Backoff, type DataFeed, type FeedHealth, type MarketDiscovery } from '../types.js';
import type { FetchLike, MinimalSocket, WebSocketFactory } from '../binance/binanceFeed.js';

export interface PolymarketFeedDeps {
  readonly config: PolymarketConfig;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly socketFactory: WebSocketFactory;
  readonly fetchFn?: FetchLike;
  readonly discovery: MarketDiscovery;
  /** How often to re-run discovery, in ms. */
  readonly discoveryIntervalMs?: number;
}

interface RawBookMsg {
  event_type?: string;
  asset_id?: string;
  market?: string;
  bids?: { price: string; size: string }[];
  asks?: { price: string; size: string }[];
  buys?: { price: string; size: string }[];
  sells?: { price: string; size: string }[];
  timestamp?: string | number;
}

/**
 * Gamma-API backed discovery of the 5-minute BTC series.
 *
 * The Gamma payload shape is defensive-parsed: Polymarket adds fields over
 * time, and a schema surprise must degrade to "no markets" rather than crash
 * the trading loop.
 */
export class GammaMarketDiscovery implements MarketDiscovery {
  constructor(
    private readonly config: PolymarketConfig,
    private readonly clock: Clock,
    private readonly fetchFn: FetchLike,
    private readonly logger: Logger = nullLogger,
  ) {}

  /**
   * Slug for the market whose window starts at `epochSec`.
   * The venue names these `btc-updown-5m-<windowStartEpochSeconds>`.
   */
  slugForBucket(epochSec: number): string {
    return `${this.config.seriesSlug}-${epochSec}`;
  }

  /** Window-start epochs for the current bucket and the configured lookahead. */
  private buckets(now: number): number[] {
    const size = Math.max(1, this.config.bucketSeconds);
    const current = Math.floor(now / 1000 / size) * size;
    const out: number[] = [];
    for (let i = 0; i <= Math.max(0, this.config.lookaheadBuckets); i++) out.push(current + i * size);
    return out;
  }

  /**
   * Find the markets that are trading *now*.
   *
   * Addressed by exact slug rather than searched, for two reasons found the
   * hard way against the live API:
   *
   *  1. `/markets?slug_contains=...` **silently ignores the filter** and returns
   *     an arbitrary page of unrelated markets (Gaza, elections, …). The parser
   *     rejected them all and the bot sat there with nothing to trade, looking
   *     perfectly healthy. The whole live data path was dead this way.
   *  2. `/events?slug_contains=...` honours the filter but, ordered by recency,
   *     returns the *newest-created* events — and the venue pre-creates these
   *     markets around 24h ahead. Discovery came back with windows a day out
   *     instead of the one open right now.
   *
   * The slug encodes the window-start epoch, so the current bucket is
   * computable. One batched request, no paging, no ordering assumptions.
   */
  async activeMarkets(): Promise<BinaryMarket[]> {
    const now = this.clock.now();
    const query = this.buckets(now)
      .map((epoch) => `slug=${encodeURIComponent(this.slugForBucket(epoch))}`)
      .join('&');
    const url = `${this.config.gammaBase}/events?${query}`;
    try {
      const res = await this.fetchFn(url, { method: 'GET' });
      if (!res.ok) throw new Error(`gamma ${res.status}`);
      const rows = JSON.parse(await res.text()) as unknown;
      if (!Array.isArray(rows)) return [];
      const out: BinaryMarket[] = [];
      for (const raw of rows) {
        const event = raw as Record<string, unknown>;
        if (!String(event['slug'] ?? '').startsWith(this.config.seriesSlug)) continue;
        const markets = Array.isArray(event['markets']) ? (event['markets'] as unknown[]) : [];
        for (const row of markets) {
          const market = this.parseMarket(row as Record<string, unknown>);
          if (!market || market.closeTime <= now) continue;
          // A 5-minute market whose window is not ~5 minutes long means the
          // date fields are not what we think; refuse rather than trade a
          // horizon the model would get badly wrong.
          const windowSec = (market.closeTime - market.openTime) / 1000;
          const expected = this.config.bucketSeconds;
          if (Math.abs(windowSec - expected) > expected * 0.2) {
            this.logger.warn('rejecting market with unexpected window length', {
              slug: market.slug,
              windowSec,
              expected,
            });
            continue;
          }
          out.push(market);
        }
      }
      return out.sort((a, b) => a.closeTime - b.closeTime);
    } catch (err) {
      this.logger.warn('market discovery failed', { error: String(err) });
      return [];
    }
  }

  /** Map one Gamma row to a {@link BinaryMarket}; null when unusable. */
  parseMarket(row: Record<string, unknown>): BinaryMarket | null {
    const tokenIds = parseTokenIds(row['clobTokenIds']);
    if (tokenIds.length < 2) return null;
    // `eventStartTime` is the start of the 5-minute settlement window.
    // `startDate` is the market's *creation* date — often a day earlier — and
    // using it puts the strike observation ~24h before the window opens.
    const openTime = Date.parse(String(row['eventStartTime'] ?? row['gameStartTime'] ?? row['startDate'] ?? ''));
    const closeTime = Date.parse(String(row['endDate'] ?? ''));
    if (!Number.isFinite(closeTime)) return null;
    const outcomes = parseStringArray(row['outcomes']);
    // Polymarket lists outcomes as ["Up","Down"] / ["Yes","No"]; index 0 is YES.
    const yesFirst = outcomes.length < 2 || /up|yes/i.test(outcomes[0] ?? '');
    return {
      id: String(row['conditionId'] ?? row['id'] ?? tokenIds[0]),
      slug: String(row['slug'] ?? ''),
      question: String(row['question'] ?? ''),
      yesTokenId: (yesFirst ? tokenIds[0] : tokenIds[1]) as string,
      noTokenId: (yesFirst ? tokenIds[1] : tokenIds[0]) as string,
      openTime: Number.isFinite(openTime) ? openTime : closeTime - 5 * 60_000,
      closeTime,
      strike: parseStrike(row),
      tickSize: Number(row['orderPriceMinTickSize'] ?? this.config.tickSize) || this.config.tickSize,
      minOrderShares: Number(row['orderMinSize'] ?? this.config.minOrderShares) || this.config.minOrderShares,
    };
  }
}

export class PolymarketFeed implements DataFeed {
  readonly name = 'polymarket';

  private socket: MinimalSocket | null = null;
  private handler: ((event: MarketEvent) => void) | null = null;
  private readonly backoff: Backoff;
  private running = false;
  private connected = false;
  private lastMessageAt = 0;
  private reconnects = 0;
  private errors = 0;
  private discoveryTimer: number | null = null;
  private pollTimer: number | null = null;
  private markets = new Map<string, BinaryMarket>();
  /** tokenId -> {marketId, outcome} for routing book updates. */
  private tokenIndex = new Map<string, { marketId: string; outcome: 'YES' | 'NO' }>();
  private books = new Map<string, { yes: OrderBook; no: OrderBook }>();
  /**
   * When each market's book last actually changed.
   *
   * Staleness has to be tracked per market, not per connection. A live socket
   * says nothing about whether *this* market is still being pushed, and the
   * venue quotes a placeholder 0.50/0.51 on a window before it opens — so a
   * market that stops updating does not look broken, it looks like a coin flip.
   */
  private bookUpdatedAt = new Map<string, number>();

  /** How long a single market's book may go unchanged before a REST refresh. */
  private get bookStaleMs(): number {
    return this.deps.config.bookStaleMs ?? Math.max(2_000, this.deps.config.bookPollMs * 3);
  }

  constructor(private readonly deps: PolymarketFeedDeps) {
    this.backoff = new Backoff(deps.config.reconnectMinMs, deps.config.reconnectMaxMs);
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
    await this.refreshMarkets();
    this.discoveryTimer = this.deps.clock.setInterval(() => {
      void this.refreshMarkets();
    }, this.deps.discoveryIntervalMs ?? 30_000);
    this.connect();
    this.startPolling();
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const t of [this.discoveryTimer, this.pollTimer]) if (t !== null) this.deps.clock.clearTimer(t);
    this.discoveryTimer = null;
    this.pollTimer = null;
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
    this.socket = null;
    this.connected = false;
  }

  health(): FeedHealth {
    const age = this.deps.clock.now() - this.lastMessageAt;
    return {
      name: this.name,
      connected: this.connected,
      lastMessageAt: this.lastMessageAt,
      reconnects: this.reconnects,
      errors: this.errors,
      stale: age > this.deps.config.stalenessMs,
    };
  }

  activeMarkets(): BinaryMarket[] {
    return [...this.markets.values()];
  }

  /** Re-run discovery and emit `pmMarket` for anything new or changed. */
  async refreshMarkets(): Promise<void> {
    const found = await this.deps.discovery.activeMarkets();
    const now = this.deps.clock.now();
    let changed = false;
    for (const market of found) {
      const prev = this.markets.get(market.id);
      if (!prev || prev.closeTime !== market.closeTime || prev.strike !== market.strike) {
        this.markets.set(market.id, market);
        this.tokenIndex.set(market.yesTokenId, { marketId: market.id, outcome: 'YES' });
        this.tokenIndex.set(market.noTokenId, { marketId: market.id, outcome: 'NO' });
        this.emit({ type: 'pmMarket', ts: now, market });
        changed = true;
      }
    }
    // Retire markets that closed more than a minute ago.
    for (const [id, market] of this.markets) {
      if (market.closeTime < now - 60_000) {
        this.markets.delete(id);
        this.tokenIndex.delete(market.yesTokenId);
        this.tokenIndex.delete(market.noTokenId);
        this.books.delete(id);
        changed = true;
      }
    }
    if (changed && this.connected) this.subscribe();
  }

  private connect(): void {
    if (!this.running) return;
    let socket: MinimalSocket;
    try {
      socket = this.deps.socketFactory(`${this.deps.config.wsBase}/market`);
    } catch (err) {
      this.errors++;
      this.log.error('polymarket socket construction failed', { error: String(err) });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.on('open', () => {
      this.connected = true;
      this.backoff.reset();
      this.lastMessageAt = this.deps.clock.now();
      this.subscribe();
      this.log.info('polymarket connected');
    });
    socket.on('message', (raw?: unknown) => this.handleMessage(raw));
    socket.on('error', (err?: unknown) => {
      this.errors++;
      this.log.warn('polymarket socket error', { error: String(err) });
    });
    socket.on('close', () => {
      this.connected = false;
      if (this.running) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    const delay = this.backoff.next();
    this.reconnects++;
    this.deps.clock.setTimer(() => this.connect(), delay);
  }

  private subscribe(): void {
    const assets = [...this.tokenIndex.keys()];
    if (assets.length === 0 || !this.socket) return;
    try {
      this.socket.send(JSON.stringify({ type: 'market', assets_ids: assets }));
    } catch (err) {
      this.errors++;
      this.log.warn('polymarket subscribe failed', { error: String(err) });
    }
  }

  /** Parse a websocket frame (book snapshot or price change). Exposed for tests. */
  handleMessage(raw: unknown): void {
    const text = typeof raw === 'string' ? raw : raw instanceof Buffer ? raw.toString('utf8') : String(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.errors++;
      return;
    }
    this.lastMessageAt = this.deps.clock.now();
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const touched = new Set<string>();
    for (const message of messages) {
      const marketId = this.applyBookMessage(message as RawBookMsg);
      if (marketId) touched.add(marketId);
    }
    for (const marketId of touched) this.emitBook(marketId);
  }

  /** Apply one raw message to the local book cache; returns the market touched. */
  private applyBookMessage(msg: RawBookMsg): string | null {
    const assetId = msg.asset_id;
    if (!assetId) return null;
    const route = this.tokenIndex.get(assetId);
    if (!route) return null;
    const ts = Number(msg.timestamp ?? this.deps.clock.now()) || this.deps.clock.now();
    const bids = toLevels(msg.bids ?? msg.buys, 'desc');
    const asks = toLevels(msg.asks ?? msg.sells, 'asc');
    if (bids.length === 0 && asks.length === 0) return null;
    const book: OrderBook = { ts, bids, asks };
    const existing = this.books.get(route.marketId) ?? { yes: emptyBook(ts), no: emptyBook(ts) };
    this.books.set(route.marketId, route.outcome === 'YES' ? { ...existing, yes: book } : { ...existing, no: book });
    this.bookUpdatedAt.set(route.marketId, this.deps.clock.now());
    return route.marketId;
  }

  private emitBook(marketId: string): void {
    const pair = this.books.get(marketId);
    if (!pair) return;
    const ts = this.deps.clock.now();
    const book: MarketBook = { ts, marketId, yes: pair.yes, no: pair.no };
    this.emit({ type: 'pmBook', ts, book });
  }

  private startPolling(): void {
    const { bookPollMs } = this.deps.config;
    if (bookPollMs <= 0) return;
    this.pollTimer = this.deps.clock.setInterval(() => {
      const now = this.deps.clock.now();
      const stale = !this.connected || now - this.lastMessageAt >= this.deps.config.stalenessMs;
      if (stale) {
        // Websocket is down or silent: refresh everything.
        void this.pollBooks();
        return;
      }
      // Websocket is healthy — but "healthy" is a property of the *connection*,
      // not of any one market. The venue pushes a market only when it changes,
      // and it keeps the connection warm with other traffic, so one market can
      // go quiet indefinitely while everything looks fine. Two ways that bit:
      // a new window sat bookless for 80 seconds and never became tradable;
      // then a live window served its pre-open 0.50/0.51 placeholder for six
      // minutes, which reads as a perfectly plausible 50.5% rather than as a
      // fault. Refresh any market whose own book has gone quiet.
      const cutoff = now - this.bookStaleMs;
      const needy = [...this.markets.values()].filter((m) => (this.bookUpdatedAt.get(m.id) ?? 0) <= cutoff);
      if (needy.length > 0) void this.pollBooks(needy);
    }, bookPollMs);
  }

  /**
   * REST fetch of both legs. Defaults to every tracked market; pass a subset to
   * backfill only the markets that are missing a book.
   */
  async pollBooks(only?: readonly BinaryMarket[]): Promise<void> {
    const fetchFn = this.deps.fetchFn ?? (globalThis.fetch as unknown as FetchLike | undefined);
    if (!fetchFn) return;
    for (const market of only ?? [...this.markets.values()]) {
      try {
        const [yes, no] = await Promise.all([
          this.fetchBook(fetchFn, market.yesTokenId),
          this.fetchBook(fetchFn, market.noTokenId),
        ]);
        if (!yes || !no) continue;
        this.books.set(market.id, { yes, no });
        // Deliberately does *not* touch `lastMessageAt`: that tracks websocket
        // liveness, and letting a REST backfill refresh it made the feed look
        // permanently healthy, which suppressed the full refresh that would
        // have caught the dead socket in the first place.
        this.bookUpdatedAt.set(market.id, this.deps.clock.now());
        this.emitBook(market.id);
      } catch (err) {
        this.errors++;
        this.log.debug('book poll failed', { market: market.id, error: String(err) });
      }
    }
  }

  private async fetchBook(fetchFn: FetchLike, tokenId: string): Promise<OrderBook | null> {
    const res = await fetchFn(`${this.deps.config.clobBase}/book?token_id=${tokenId}`, { method: 'GET' });
    if (!res.ok) return null;
    const raw = JSON.parse(await res.text()) as RawBookMsg;
    const ts = this.deps.clock.now();
    const bids = toLevels(raw.bids ?? raw.buys, 'desc');
    const asks = toLevels(raw.asks ?? raw.sells, 'asc');
    if (bids.length === 0 && asks.length === 0) return null;
    return { ts, bids, asks };
  }

  private emit(event: MarketEvent): void {
    this.handler?.(event);
  }
}

// ---------------------------------------------------------------------------
// parsing helpers (exported for unit tests)
// ---------------------------------------------------------------------------

export function toLevels(
  rows: readonly { price: string | number; size: string | number }[] | undefined,
  sort: 'asc' | 'desc',
): BookLevel[] {
  if (!rows) return [];
  const out: BookLevel[] = [];
  for (const row of rows) {
    const price = Number(row.price);
    const size = Number(row.size);
    if (Number.isFinite(price) && Number.isFinite(size) && size > 0 && price > 0 && price < 1) {
      out.push({ price, size });
    }
  }
  out.sort((a, b) => (sort === 'asc' ? a.price - b.price : b.price - a.price));
  return out;
}

export function parseTokenIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Pull the reference price out of a Gamma row when the series publishes one.
 * Returns null for the common case, where the strike is only knowable by
 * observing the reference exchange at the candle open.
 */
export function parseStrike(row: Record<string, unknown>): number | null {
  const direct = Number(row['strikePrice'] ?? row['openPrice'] ?? NaN);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const question = String(row['question'] ?? '');
  const match = /\$([0-9][0-9,]*\.?[0-9]*)/.exec(question);
  if (match?.[1]) {
    const parsed = Number(match[1].replace(/,/g, ''));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function emptyBook(ts: number): OrderBook {
  return { ts, bids: [], asks: [] };
}

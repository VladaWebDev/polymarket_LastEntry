/**
 * Binance BTCUSDT market data feed.
 *
 * Streams aggregated trades and partial-depth book snapshots over one combined
 * websocket, and polls funding / open interest from the futures REST API on a
 * timer. Reconnects with jittered exponential backoff and reports health so the
 * risk manager can halt trading on a stale feed.
 *
 * The websocket implementation is injected (`WebSocketFactory`) so tests drive a
 * fake socket without touching the network.
 */

import type { Clock } from '../../core/clock.js';
import type { Logger } from '../../core/logger.js';
import { nullLogger } from '../../core/logger.js';
import type { BookLevel, MarketEvent, OrderBook, Trade } from '../../core/types.js';
import type { BinanceConfig } from '../../config/venues.js';
import { Backoff, type DataFeed, type FeedHealth } from '../types.js';

/** The subset of the WebSocket API this feed relies on. */
export interface MinimalSocket {
  on(event: 'open' | 'close' | 'error' | 'message', handler: (arg?: unknown) => void): void;
  close(): void;
  send(data: string): void;
}

export type WebSocketFactory = (url: string) => MinimalSocket;

/** Minimal fetch signature, injected so tests can stub REST responses. */
export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface BinanceFeedDeps {
  readonly config: BinanceConfig;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly socketFactory: WebSocketFactory;
  readonly fetchFn?: FetchLike;
}

interface AggTradeMsg {
  e: 'aggTrade';
  T: number;
  p: string;
  q: string;
  m: boolean;
}

interface DepthMsg {
  bids: [string, string][];
  asks: [string, string][];
  lastUpdateId?: number;
}

export class BinanceFeed implements DataFeed {
  readonly name = 'binance';

  private socket: MinimalSocket | null = null;
  private handler: ((event: MarketEvent) => void) | null = null;
  private backoff: Backoff;
  private running = false;
  private connected = false;
  private lastMessageAt = 0;
  private reconnects = 0;
  private errors = 0;
  private derivativesTimer: number | null = null;
  private firstSnapshot: (() => void) | null = null;

  constructor(private readonly deps: BinanceFeedDeps) {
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
    const ready = new Promise<void>((resolve) => {
      this.firstSnapshot = resolve;
    });
    this.connect();
    this.startDerivativesPolling();
    // Never block startup forever on a silent venue.
    const timeout = new Promise<void>((resolve) => this.deps.clock.setTimer(resolve, 10_000));
    await Promise.race([ready, timeout]);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.derivativesTimer !== null) {
      this.deps.clock.clearTimer(this.derivativesTimer);
      this.derivativesTimer = null;
    }
    this.closeSocket();
  }

  health(): FeedHealth {
    const age = this.deps.clock.now() - this.lastMessageAt;
    return {
      name: this.name,
      connected: this.connected,
      lastMessageAt: this.lastMessageAt,
      reconnects: this.reconnects,
      errors: this.errors,
      stale: !this.connected || age > this.deps.config.stalenessMs,
    };
  }

  /** Stream URL for the combined aggTrade + partial depth subscription. */
  streamUrl(): string {
    const s = this.deps.config.symbol.toLowerCase();
    const depth = `${s}@depth${this.deps.config.depthLevels}@${this.deps.config.depthSpeedMs}ms`;
    return `${this.deps.config.wsBase}?streams=${s}@aggTrade/${depth}`;
  }

  private connect(): void {
    if (!this.running) return;
    let socket: MinimalSocket;
    try {
      socket = this.deps.socketFactory(this.streamUrl());
    } catch (err) {
      this.errors++;
      this.log.error('binance socket construction failed', { error: String(err) });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.on('open', () => {
      this.connected = true;
      this.backoff.reset();
      this.lastMessageAt = this.deps.clock.now();
      this.log.info('binance connected', { url: this.streamUrl() });
    });
    socket.on('message', (raw?: unknown) => this.handleMessage(raw));
    socket.on('error', (err?: unknown) => {
      this.errors++;
      this.log.warn('binance socket error', { error: String(err) });
    });
    socket.on('close', () => {
      this.connected = false;
      if (this.running) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    const delay = this.backoff.next();
    this.reconnects++;
    this.log.warn('binance reconnecting', { delayMs: Math.round(delay), attempt: this.backoff.attempts });
    this.deps.clock.setTimer(() => this.connect(), delay);
  }

  private closeSocket(): void {
    try {
      this.socket?.close();
    } catch {
      /* already closed */
    }
    this.socket = null;
    this.connected = false;
  }

  /** Parse one websocket frame into domain events. Exposed for tests. */
  handleMessage(raw: unknown): void {
    const text = typeof raw === 'string' ? raw : raw instanceof Buffer ? raw.toString('utf8') : String(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.errors++;
      return;
    }
    const envelope = parsed as { stream?: string; data?: unknown };
    const payload = (envelope.data ?? parsed) as Record<string, unknown>;
    const now = this.deps.clock.now();
    this.lastMessageAt = now;

    if (payload['e'] === 'aggTrade') {
      const msg = payload as unknown as AggTradeMsg;
      const trade: Trade = {
        ts: msg.T ?? now,
        price: Number(msg.p),
        qty: Number(msg.q),
        buyerIsMaker: Boolean(msg.m),
      };
      if (Number.isFinite(trade.price) && Number.isFinite(trade.qty)) {
        this.emit({ type: 'trade', ts: trade.ts, trade });
      }
      return;
    }

    const depth = payload as unknown as DepthMsg;
    if (Array.isArray(depth.bids) && Array.isArray(depth.asks)) {
      const msg = depth;
      const book: OrderBook = {
        ts: now,
        bids: toLevels(msg.bids),
        asks: toLevels(msg.asks),
      };
      if (book.bids.length > 0 && book.asks.length > 0) {
        this.emit({ type: 'book', ts: now, book });
        if (this.firstSnapshot) {
          this.firstSnapshot();
          this.firstSnapshot = null;
        }
      }
    }
  }

  private startDerivativesPolling(): void {
    const { derivativesPollMs } = this.deps.config;
    if (derivativesPollMs <= 0) return;
    const poll = () => {
      void this.pollDerivatives();
    };
    poll();
    this.derivativesTimer = this.deps.clock.setInterval(poll, derivativesPollMs);
  }

  /** Fetch funding rate + open interest from the USD-M futures API. */
  async pollDerivatives(): Promise<void> {
    const fetchFn = this.deps.fetchFn ?? (globalThis.fetch as unknown as FetchLike | undefined);
    if (!fetchFn) return;
    const symbol = this.deps.config.symbol.toUpperCase();
    try {
      const [premiumRaw, oiRaw] = await Promise.all([
        getJson(fetchFn, `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`),
        getJson(fetchFn, `https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`),
      ]);
      const premium = premiumRaw as { lastFundingRate?: string; nextFundingTime?: number } | null;
      const oi = oiRaw as { openInterest?: string } | null;
      const fundingRate = Number(premium?.lastFundingRate ?? NaN);
      const openInterest = Number(oi?.openInterest ?? NaN);
      const ts = this.deps.clock.now();
      this.emit({
        type: 'derivatives',
        ts,
        ctx: {
          ts,
          fundingRate: Number.isFinite(fundingRate) ? fundingRate : 0,
          ...(Number.isFinite(openInterest) ? { openInterest } : {}),
        },
      });
    } catch (err) {
      this.errors++;
      this.log.debug('derivatives poll failed', { error: String(err) });
    }
  }

  private emit(event: MarketEvent): void {
    this.handler?.(event);
  }
}

function toLevels(rows: readonly [string, string][] | undefined): BookLevel[] {
  if (!rows) return [];
  const out: BookLevel[] = [];
  for (const row of rows) {
    const price = Number(row[0]);
    const size = Number(row[1]);
    if (Number.isFinite(price) && Number.isFinite(size) && size > 0) out.push({ price, size });
  }
  return out;
}

async function getJson(fetchFn: FetchLike, url: string): Promise<unknown> {
  const res = await fetchFn(url, { method: 'GET' });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return JSON.parse(await res.text()) as unknown;
}

/** Default factory backed by the `ws` package (lazy so tests never load it). */
export async function nodeWebSocketFactory(): Promise<WebSocketFactory> {
  const { default: WebSocket } = await import('ws');
  return (url: string) => {
    const socket = new WebSocket(url);
    return {
      on: (event, handler) => socket.on(event, handler as (...args: unknown[]) => void),
      close: () => socket.close(),
      send: (data: string) => socket.send(data),
    };
  };
}

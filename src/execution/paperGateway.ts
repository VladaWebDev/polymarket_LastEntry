/**
 * Paper / simulation gateway.
 *
 * Implements {@link ExchangeGateway} against an in-memory book so that `paper`,
 * `sim` and `backtest` modes exercise the real execution path.
 *
 * Fill model — deliberately pessimistic, because an optimistic simulator is
 * worse than no simulator:
 *
 *  - **Taker** orders sweep the live book level by level up to their limit and
 *    pay the taker fee. Anything not fillable is rejected, not silently
 *    assumed.
 *  - **Maker** orders rest, and only fill when the market *trades through*
 *    them — the opposite touch crossing your price. Even then only
 *    `paperQueueFillRatio` of the level's size is granted, standing in for the
 *    queue ahead of you.
 *  - Orders are acknowledged after `paperLatencyMs`, so latency-sensitive logic
 *    (cancel/replace races) behaves like production.
 */

import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { clamp } from '../core/math.js';
import type { BookLevel, Fill, LiveOrder, MarketBook, OrderRequest, OrderBook } from '../core/types.js';
import type { PaperFillConfig, PolymarketConfig } from '../config/venues.js';

/** Books are sorted best-first, so the touch is index 0 on either side. */
function bestBid(book: OrderBook): BookLevel | undefined {
  return book.bids[0];
}
function bestAsk(book: OrderBook): BookLevel | undefined {
  return book.asks[0];
}
import { feePerShare, type FeeModel } from '../strategy/edge.js';
import { orderTypeFor } from './clobGateway.js';
import type { CancelResult, ExchangeGateway, PlaceResult } from './types.js';

interface RestingOrder {
  order: LiveOrder;
  /** Shares still working. */
  remaining: number;
  /** Time the order became live (after simulated latency). */
  liveAt: number;
}

export interface PaperGatewayDeps {
  readonly clock: Clock;
  readonly execution: PaperFillConfig;
  readonly polymarket: PolymarketConfig;
  readonly logger?: Logger;
  /** Deterministic RNG for queue-position noise; defaults to Math.random. */
  readonly rng?: () => number;
}

export class PaperGateway implements ExchangeGateway {
  readonly name = 'paper';

  private readonly orders = new Map<string, RestingOrder>();
  private readonly books = new Map<string, MarketBook>();
  private fillHandler: ((fill: Fill) => void) | null = null;
  private seq = 0;

  constructor(private readonly deps: PaperGatewayDeps) {}

  private get rng(): () => number {
    return this.deps.rng ?? Math.random;
  }

  onFill(handler: (fill: Fill) => void): void {
    this.fillHandler = handler;
  }

  /** Feed the simulated venue a new book; also drives maker fills. */
  onBook(book: MarketBook): void {
    this.books.set(book.marketId, book);
    this.matchResting(book);
  }

  async place(request: OrderRequest): Promise<PlaceResult> {
    const book = this.books.get(request.marketId);
    if (!book) return { ok: false, error: 'no book for market', retryable: false };
    if (request.qty <= 0) return { ok: false, error: 'zero qty', retryable: false };
    if (request.price <= 0 || request.price >= 1) return { ok: false, error: 'price out of range', retryable: false };
    if (request.qty < this.deps.polymarket.minOrderShares) {
      // The venue's `orderMinSize` is in shares, not dollars.
      return { ok: false, error: `below minimum size (${this.deps.polymarket.minOrderShares} shares)`, retryable: false };
    }

    const now = this.deps.clock.now();
    const exchangeId = `paper-${++this.seq}`;
    const leg = request.outcome === 'YES' ? book.yes : book.no;

    if (request.crossing) {
      const fills = this.sweep(leg, request, now);
      const filled = fills.reduce((a, f) => a + f.qty, 0);

      // Mirror the venue's order types exactly (see `orderTypeFor`). Arbitrage
      // legs go out FOK — a partial leg leaves naked inventory, so a partial
      // sweep must be treated as no trade at all. Everything else is FAK: take
      // what is there, cancel the remainder. Neither type rests, so a crossing
      // order can never quietly become a passive one.
      const type = orderTypeFor(request);
      if (type === 'FOK' && filled < request.qty - 1e-9) {
        return { ok: false, error: 'FOK could not fill in full', retryable: false };
      }
      if (fills.length === 0) return { ok: false, error: 'no crossing liquidity', retryable: false };
      for (const fill of fills) this.fillHandler?.(fill);
      return { ok: true, exchangeId };
    }

    // Post-only: reject rather than cross. The live venue enforces this via the
    // `postOnly` flag, so the two paths agree.
    const wouldCross =
      request.side === 'BUY'
        ? (bestAsk(leg)?.price ?? 1) <= request.price
        : (bestBid(leg)?.price ?? 0) >= request.price;
    if (wouldCross) return { ok: false, error: 'post-only would cross', retryable: false };

    this.rest(request, exchangeId, now, request.qty, 0);
    return { ok: true, exchangeId };
  }

  async cancel(exchangeId: string): Promise<CancelResult> {
    const entry = [...this.orders.values()].find((o) => o.order.exchangeId === exchangeId);
    if (!entry) return { ok: false, error: 'unknown order', retryable: false };
    this.orders.delete(entry.order.clientId);
    return { ok: true };
  }

  async cancelAll(marketId?: string): Promise<number> {
    let count = 0;
    for (const [clientId, entry] of this.orders) {
      if (marketId && entry.order.marketId !== marketId) continue;
      this.orders.delete(clientId);
      count++;
    }
    return count;
  }

  async openOrders(): Promise<LiveOrder[]> {
    const now = this.deps.clock.now();
    return [...this.orders.values()]
      .filter((o) => o.liveAt <= now)
      .map((o) => ({ ...o.order, filledQty: o.order.qty - o.remaining }));
  }

  async mergePositions(_marketId: string, pairs: number): Promise<number> {
    // The simulated venue always accepts a merge; P&L is booked by the caller.
    return Math.max(0, Math.floor(pairs));
  }

  /** Consume the opposite side of the book up to the order's limit price. */
  private sweep(leg: OrderBook, request: OrderRequest, now: number): Fill[] {
    const levels = request.side === 'BUY' ? leg.asks : leg.bids;
    const fees = feesFrom(this.deps.polymarket);
    let remaining = request.qty;
    const fills: Fill[] = [];
    for (const level of levels) {
      if (remaining <= 0) break;
      const acceptable =
        request.side === 'BUY' ? level.price <= request.price + 1e-9 : level.price >= request.price - 1e-9;
      if (!acceptable) break;
      const qty = Math.min(remaining, level.size);
      if (qty <= 0) continue;
      remaining -= qty;
      fills.push({
        ts: now,
        orderClientId: request.clientId,
        marketId: request.marketId,
        outcome: request.outcome,
        side: request.side,
        price: level.price,
        qty,
        fee: feePerShare(level.price, 'TAKER', fees) * qty,
        liquidity: 'TAKER',
        tag: request.tag,
      });
    }
    return fills;
  }

  private rest(request: OrderRequest, exchangeId: string, now: number, remaining: number, filledQty: number): void {
    const order: LiveOrder = {
      ...request,
      exchangeId,
      status: filledQty > 0 ? 'PARTIAL' : 'OPEN',
      filledQty,
      createdAt: now,
      updatedAt: now,
    };
    this.orders.set(request.clientId, {
      order,
      remaining,
      liveAt: now + this.deps.execution.paperLatencyMs,
    });
  }

  /** Fill resting orders that the market has traded through. */
  private matchResting(book: MarketBook): void {
    const now = this.deps.clock.now();
    const fees = feesFrom(this.deps.polymarket);
    for (const [clientId, entry] of [...this.orders]) {
      const { order } = entry;
      if (order.marketId !== book.marketId) continue;
      if (entry.liveAt > now) continue;

      const leg = order.outcome === 'YES' ? book.yes : book.no;
      const opposite = order.side === 'BUY' ? bestAsk(leg) : bestBid(leg);
      if (!opposite) continue;

      const traded = order.side === 'BUY' ? opposite.price <= order.price : opposite.price >= order.price;
      if (!traded) continue;

      // Queue position: only a fraction of the level trades against us, and a
      // little noise keeps a backtest from assuming a deterministic queue.
      const share = clamp(this.deps.execution.paperQueueFillRatio * (0.7 + 0.6 * this.rng()), 0, 1);
      const qty = Math.floor(Math.min(entry.remaining, opposite.size * share));
      if (qty <= 0) continue;

      entry.remaining -= qty;
      const fill: Fill = {
        ts: now,
        orderClientId: clientId,
        marketId: order.marketId,
        outcome: order.outcome,
        side: order.side,
        price: order.price,
        qty,
        fee: feePerShare(order.price, 'MAKER', fees) * qty,
        liquidity: 'MAKER',
        tag: order.tag,
      };
      if (entry.remaining <= 0) this.orders.delete(clientId);
      this.fillHandler?.(fill);
    }
  }

  /** Test/diagnostic helper. */
  restingCount(): number {
    return this.orders.size;
  }
}

/** Build a {@link FeeModel} from the venue config. */
function feesFrom(cfg: PolymarketConfig): FeeModel {
  return {
    takerRate: cfg.takerFeeRate,
    makerRate: cfg.makerFeeRate,
    makerRebateRate: cfg.makerRebateRate,
  };
}

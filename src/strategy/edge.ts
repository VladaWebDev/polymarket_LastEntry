/**
 * Edge, expected value and position sizing.
 *
 * Conventions:
 *  - one share of an outcome token pays **$1** if that outcome resolves true
 *  - buying YES at price `c` when the fair probability is `p` has expected
 *    value `p - c` per share, minus fees
 *  - buying NO is the same statement with `1 - p` and the NO price
 *
 * Everything is per-share and in probability units, so an "edge of 0.03" is
 * three cents of expectation on a one-dollar payout.
 */

import { clamp } from '../core/math.js';
import type { BookLevel, MarketBook, OrderBook } from '../core/types.js';

/** Best bid — the highest price someone will pay. Books are sorted best-first. */
function bestBid(book: OrderBook): BookLevel | undefined {
  return book.bids[0];
}

/** Best ask — the lowest price someone will sell at. */
function bestAsk(book: OrderBook): BookLevel | undefined {
  return book.asks[0];
}

export interface FeeModel {
  /** Taker rate in `fee = shares x rate x p x (1 - p)`. 0.07 on crypto markets. */
  readonly takerRate: number;
  /** Maker rate. Zero on Polymarket today — makers are not charged. */
  readonly makerRate: number;
  /** Maker rebate as a fraction of the taker fee, credited on matched size. */
  readonly makerRebateRate?: number;
}

/**
 * Fee in probability units for trading one share at `price`.
 *
 * Polymarket's crypto fee is `shares x rate x p x (1 - p)` — a parabola that
 * peaks at the coin flip and vanishes at both extremes. At rate 0.07 that is
 * **1.75c per share at 50/50**, which is larger than most of the edges this
 * strategy is hunting, and it is why `minEdgeTake` has to clear it explicitly.
 *
 * Getting the *shape* right matters as much as the level: a flat or
 * proportional-to-price fee would understate the cost of exactly the
 * near-50/50 trades the bot takes most often, and overstate deep in the wings.
 */
export function feePerShare(price: number, liquidity: 'MAKER' | 'TAKER', fees: FeeModel): number {
  const p = clamp(price, 0, 1);
  const raw = liquidity === 'TAKER' ? fees.takerRate : fees.makerRate;
  // A non-finite rate would produce a NaN fee, and NaN silently passes every
  // `edge < threshold` gate downstream. Config validation makes this
  // unreachable in production; the guard is here so a hand-built FeeModel in a
  // test or a script cannot disable the edge checks.
  const rate = Number.isFinite(raw) ? raw : 0;
  const fee = rate * p * (1 - p);
  if (liquidity === 'MAKER' && fees.makerRebateRate) {
    // A rebate is negative cost. Applied against the taker rate on matched size.
    return fee - fees.makerRebateRate * fees.takerRate * p * (1 - p);
  }
  return fee;
}

export interface ImpliedPrices {
  readonly yesBid: number | null;
  readonly yesAsk: number | null;
  readonly noBid: number | null;
  readonly noAsk: number | null;
  readonly yesBidSize: number;
  readonly yesAskSize: number;
  readonly noBidSize: number;
  readonly noAskSize: number;
  /** Best consensus estimate of P(YES) implied by both books. */
  readonly implied: number | null;
  /** Effective spread of the YES leg. */
  readonly spread: number;
  /** |1 - (yesMid + noMid)| — how internally consistent the two books are. */
  readonly inconsistency: number;
}

/**
 * Extract the tradable prices from both legs.
 *
 * The NO book is a second observation of the same probability: a NO ask of
 * 0.40 is a YES bid of 0.60. Combining both gives a tighter and more robust
 * implied probability than either leg alone.
 */
export function impliedPrices(book: MarketBook): ImpliedPrices {
  const yb = bestBid(book.yes);
  const ya = bestAsk(book.yes);
  const nb = bestBid(book.no);
  const na = bestAsk(book.no);

  const yesMid = yb && ya ? (yb.price + ya.price) / 2 : (yb?.price ?? ya?.price ?? null);
  const noMid = nb && na ? (nb.price + na.price) / 2 : (nb?.price ?? na?.price ?? null);

  let implied: number | null = null;
  if (yesMid !== null && noMid !== null) implied = clamp((yesMid + (1 - noMid)) / 2, 0.001, 0.999);
  else if (yesMid !== null) implied = clamp(yesMid, 0.001, 0.999);
  else if (noMid !== null) implied = clamp(1 - noMid, 0.001, 0.999);

  return {
    yesBid: yb?.price ?? null,
    yesAsk: ya?.price ?? null,
    noBid: nb?.price ?? null,
    noAsk: na?.price ?? null,
    yesBidSize: yb?.size ?? 0,
    yesAskSize: ya?.size ?? 0,
    noBidSize: nb?.size ?? 0,
    noAskSize: na?.size ?? 0,
    implied,
    spread: yb && ya ? ya.price - yb.price : 1,
    inconsistency: yesMid !== null && noMid !== null ? Math.abs(1 - (yesMid + noMid)) : 0,
  };
}

/** Total shares resting within `maxPrice` on the ask side (buy capacity). */
export function availableWithin(book: OrderBook, side: 'BUY' | 'SELL', limitPrice: number): number {
  const levels = side === 'BUY' ? book.asks : book.bids;
  let acc = 0;
  for (const level of levels) {
    const ok = side === 'BUY' ? level.price <= limitPrice + 1e-12 : level.price >= limitPrice - 1e-12;
    if (!ok) break;
    acc += level.size;
  }
  return acc;
}

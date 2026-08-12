/**
 * Shared domain types.
 *
 * Everything in the bot speaks these types. They are intentionally plain data
 * (no classes, no methods) so that any of them can be serialised to JSONL for
 * recording/replay and pushed straight to the dashboard over the wire.
 *
 * Units & conventions used everywhere:
 *  - timestamps are epoch **milliseconds** (`number`)
 *  - Polymarket prices are probabilities in [0, 1] (a share pays $1 on resolution)
 *  - sizes are **shares** (1 share = $1 max payout), never dollars
 *  - `qty` is always positive; direction lives in `side` / `action`
 */

/** Which leg of the binary market. YES = "BTC closes up", NO = "BTC closes down". */
export type Outcome = 'YES' | 'NO';

/** Direction of an order against a given outcome token. */
export type OrderSide = 'BUY' | 'SELL';

/** The other leg. */
export const otherOutcome = (o: Outcome): Outcome => (o === 'YES' ? 'NO' : 'YES');

// ---------------------------------------------------------------------------
// Exchange market data (Binance spot / perp)
// ---------------------------------------------------------------------------

/** A single aggregated trade print from the reference exchange. */
export interface Trade {
  readonly ts: number;
  readonly price: number;
  readonly qty: number;
  /** true when the buyer was the passive side, i.e. the trade was a market SELL. */
  readonly buyerIsMaker: boolean;
}

/** One price level of a limit order book. */
export interface BookLevel {
  readonly price: number;
  readonly size: number;
}

/** A depth snapshot, sorted best-first (bids descending, asks ascending). */
export interface OrderBook {
  readonly ts: number;
  readonly bids: readonly BookLevel[];
  readonly asks: readonly BookLevel[];
}

/** Slow-moving derivatives context, refreshed on a timer rather than streamed. */
export interface DerivativesContext {
  readonly ts: number;
  /** Current funding rate as a fraction per funding interval (e.g. 0.0001 = 1bp). */
  readonly fundingRate: number;
  /** Predicted/next funding rate when the venue publishes one. */
  readonly nextFundingRate?: number;
  /** Open interest in base units (BTC). */
  readonly openInterest?: number;
}

// ---------------------------------------------------------------------------
// Polymarket
// ---------------------------------------------------------------------------

/**
 * A BTC 5-minute Up/Down market instance.
 *
 * `strike` is the reference price the market resolves against (the BTC price at
 * `openTime`). YES pays $1 iff the settlement price is strictly above `strike`.
 */
export interface BinaryMarket {
  readonly id: string;
  readonly slug: string;
  readonly question: string;
  /** CLOB token id for the YES leg. */
  readonly yesTokenId: string;
  /** CLOB token id for the NO leg. */
  readonly noTokenId: string;
  readonly openTime: number;
  readonly closeTime: number;
  /** Reference price; `null` until the candle opens and the strike is known. */
  readonly strike: number | null;
  readonly tickSize: number;
  /** Minimum order size in shares (the venue's `orderMinSize`). */
  readonly minOrderShares: number;
}

/** Both legs of the Polymarket book for one market, at one instant. */
export interface MarketBook {
  readonly ts: number;
  readonly marketId: string;
  readonly yes: OrderBook;
  readonly no: OrderBook;
}

/**
 * One executed print on the Polymarket CLOB.
 *
 * Distinct from {@link Trade}, which is a print on the *reference* exchange.
 * Conflating the two would feed venue prints into the forecast model, which
 * reads the price of the thing being predicted as evidence about itself.
 *
 * `side` is the initiating account's action against `outcome`: BUY lifted an
 * ask, SELL hit a bid. The venue reports one row per match — never one per
 * counterparty — so summing `qty` reproduces the market's published volume
 * exactly (verified: 38,493.1 shares vs `volumeNum` 38,493.11).
 */
export interface PolymarketTrade {
  readonly ts: number;
  readonly marketId: string;
  readonly outcome: Outcome;
  readonly side: OrderSide;
  /** Price in probability units, against `outcome`. */
  readonly price: number;
  /** Size in shares. */
  readonly qty: number;
}

// ---------------------------------------------------------------------------
// Orders & fills
// ---------------------------------------------------------------------------

export type OrderStatus = 'PENDING' | 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELLED' | 'REJECTED';

/** An order request handed to an {@link import('../execution/types.js').ExchangeGateway}. */
export interface OrderRequest {
  readonly clientId: string;
  readonly marketId: string;
  readonly outcome: Outcome;
  readonly side: OrderSide;
  /** Limit price in probability units. Post-only unless `crossing` is true. */
  readonly price: number;
  readonly qty: number;
  /** Allow the order to take liquidity. When false the gateway must post-only. */
  readonly crossing: boolean;
  /** Free-form provenance tag: 'quote' | 'hedge' | 'arb' | 'flatten' | ... */
  readonly tag: string;
}

export interface LiveOrder extends OrderRequest {
  readonly exchangeId: string;
  readonly status: OrderStatus;
  readonly filledQty: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface Fill {
  readonly ts: number;
  readonly orderClientId: string;
  readonly marketId: string;
  readonly outcome: Outcome;
  readonly side: OrderSide;
  readonly price: number;
  readonly qty: number;
  /** Dollars of fee paid on this fill (positive = cost). */
  readonly fee: number;
  readonly liquidity: 'MAKER' | 'TAKER';
  readonly tag: string;
}

// ---------------------------------------------------------------------------
// Event stream (the single input channel of the pipeline)
// ---------------------------------------------------------------------------

export type MarketEvent =
  | { readonly type: 'trade'; readonly ts: number; readonly trade: Trade }
  | { readonly type: 'book'; readonly ts: number; readonly book: OrderBook }
  | { readonly type: 'derivatives'; readonly ts: number; readonly ctx: DerivativesContext }
  | { readonly type: 'pmBook'; readonly ts: number; readonly book: MarketBook }
  /**
   * A print on the venue itself. Carried on the tape so a backfilled session —
   * where the book is inferred rather than observed — keeps the raw evidence
   * the inference was drawn from, and so a fill model can be written against
   * actual executions instead of a reconstructed touch.
   */
  | { readonly type: 'pmTrade'; readonly ts: number; readonly trade: PolymarketTrade }
  | { readonly type: 'pmMarket'; readonly ts: number; readonly market: BinaryMarket }
  | { readonly type: 'fill'; readonly ts: number; readonly fill: Fill }
  | { readonly type: 'resolution'; readonly ts: number; readonly marketId: string; readonly winner: Outcome }
  /**
   * The **settlement** reference price — the series the contract resolves on.
   * Kept distinct from `trade`/`book`, which are the *forecast* series: mixing
   * them means the strike and the realised TWAP come from the wrong index.
   */
  | { readonly type: 'reference'; readonly ts: number; readonly price: number; readonly source: string }
  | { readonly type: 'tick'; readonly ts: number };

export type MarketEventType = MarketEvent['type'];

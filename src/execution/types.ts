/**
 * Execution contracts.
 *
 * One interface — {@link ExchangeGateway} — separates "decide" from "do". The
 * paper gateway, the simulator and the live CLOB client all implement it, so
 * every line of strategy and risk code is exercised identically in a backtest
 * and in production.
 */

import type { Fill, LiveOrder, OrderRequest, Outcome } from '../core/types.js';

export interface PlaceResult {
  readonly ok: boolean;
  readonly exchangeId?: string;
  readonly error?: string;
  /** True when the failure is worth retrying (network, 5xx, rate limit). */
  readonly retryable?: boolean;
}

export interface CancelResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly retryable?: boolean;
}

export interface ExchangeGateway {
  readonly name: string;
  /** Submit an order. Must be idempotent per `request.clientId`. */
  place(request: OrderRequest): Promise<PlaceResult>;
  cancel(exchangeId: string): Promise<CancelResult>;
  cancelAll(marketId?: string): Promise<number>;
  /** Orders the venue currently considers live. */
  openOrders(): Promise<LiveOrder[]>;
  /** Register the fill callback. Called for maker and taker fills alike. */
  onFill(handler: (fill: Fill) => void): void;
  /**
   * Merge `pairs` complete YES/NO sets back into collateral.
   * Returns the pairs actually merged (0 when the venue/mode cannot).
   */
  mergePositions?(marketId: string, pairs: number): Promise<number>;
}

/** One rung of a quote ladder. */
export interface LadderLevel {
  readonly outcome: Outcome;
  readonly side: 'BUY' | 'SELL';
  readonly price: number;
  readonly qty: number;
  /** Model edge at this price, after fees. */
  readonly edge: number;
}

/** A desired resting order, before it is reconciled against live state. */
export interface DesiredQuote extends LadderLevel {
  readonly marketId: string;
  readonly tag: string;
}

/** What the order manager decided to do this tick. */
export interface ReconcileAction {
  readonly kind: 'place' | 'cancel' | 'replace' | 'skip';
  readonly reason: string;
  readonly clientId?: string;
  readonly exchangeId?: string;
  readonly request?: OrderRequest;
}

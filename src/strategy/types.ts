/**
 * Strategy-layer contracts.
 *
 * The strategy never touches the exchange. It emits {@link TradeIntent}s that
 * the bot turns into orders, which is what makes it possible to unit-test
 * "what would it do here" with a synthetic book and no gateway at all.
 */

import type { Outcome, OrderSide } from '../core/types.js';

/** Why an intent exists. Drives logging, dashboard colour and risk policy. */
export type IntentKind = 'alpha' | 'arb' | 'hedge' | 'reduce' | 'flatten' | 'quote';

export interface TradeIntent {
  readonly marketId: string;
  readonly outcome: Outcome;
  readonly side: OrderSide;
  /** Limit price. For a passive intent this is the worst acceptable price. */
  readonly price: number;
  readonly qty: number;
  readonly crossing: boolean;
  /**
   * Model fair value of `outcome`, when the intent has one.
   *
   * Present on model-driven intents so the execution layer can place a passive
   * order at *fair minus the required make edge* rather than at the touch.
   * Absent on hedges and flattens, where the price is the point of the trade.
   */
  readonly fairValue?: number;
  readonly kind: IntentKind;
  /** Human-readable justification, surfaced in the trade log. */
  readonly reason: string;
  /** Model edge in probability units at the intent price. */
  readonly edge: number;
  readonly confidence: number;
  /** 0 = can wait, 1 = must execute now (drives crossing and ladder width). */
  readonly urgency: number;
}

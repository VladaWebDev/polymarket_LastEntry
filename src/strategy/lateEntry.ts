/**
 * Late entry — trading the settlement window once the answer is mostly known.
 *
 * ### The trade
 *
 * A BTC 5-minute Up/Down contract settles on a **30-second TWAP**, not on the
 * closing price. In the last seconds of a window most of that average is
 * already banked, so the outcome is close to decided while the book is still
 * pricing a coin flip. The mechanism that makes this repeatable rather than
 * lucky is the lag: a 30s TWAP trails spot by design, so
 *
 *  - spot ticks back across the strike in the final seconds,
 *  - the book — which watches spot — swings toward the other side,
 *  - the TWAP does not follow, because 25 of its 30 seconds are already fixed.
 *
 * That is the flip the venue's own participants keep getting caught by, and it
 * is what {@link import('./lockIn.js').lockInEstimate} measures directly:
 * `flipMoveUsd` is how far BTC must move — *and hold* — for the standing
 * outcome to change. When that number is large and the book still prices the
 * outcome near even, the difference is the trade.
 *
 * ### Why it is its own bot
 *
 * This trade lived briefly as a branch inside the hedge bot's `StrategyEngine`
 * and does not belong there. Every gate that engine applies was tuned for the
 * opposite regime and blocked this one on purpose:
 *
 * | gate | mid-window intent | effect here |
 * |---|---|---|
 * | `minSecondsToExpiry` | don't trade what you can't hedge | blocks the whole window |
 * | `confidence.timing` | last seconds are "pure gamma" | collapses the score at low tau |
 * | `confidence.tradability` | wings are thin and picked off | collapses exactly where we want to be |
 * | `sizing.timeDecaySec` | scale out into the close | sizes late entries to nothing |
 * | `model.marketBlend` | shrink toward a better-informed book | erases the disagreement being traded |
 * | `hedge.forceHedgeSec` | never carry a coin flip into expiry | unwinds the position it just opened |
 *
 * None of those are wrong for a *forecast*, and turning each one off for one
 * branch would have left a config where the same field means opposite things
 * depending on which path reads it. Inside the averaging window the model stops
 * forecasting and starts **measuring**: `E[X(T)]` is arithmetic over prices that
 * already printed, plus a shrinking unknown tail. So there is no market blend
 * and no confidence score, only conditions that can actually be checked —
 * coverage, feed age, basis stability, and how far the price would have to
 * travel to flip.
 *
 * The host is `src/lastentry`. This module is pure decision logic and knows
 * nothing about it.
 *
 * ### What kills it
 *
 * Being wrong here is not a small loss: entries are taken at 0.85–0.95 and held
 * to settlement, so a loss is 10-20x a win. Three failure modes, and the guard
 * for each:
 *
 *  1. **Wrong strike** — inverts the sign of everything. Only a strike the bot
 *     observed or recovered is accepted; `pending`/`late`/`unknown` are refused.
 *  2. **Wrong realised integral** — a feed gap silently filled with a flat
 *     price. Coverage is required to be near-total, never assumed.
 *  3. **The book knows something we do not.** An edge far larger than this
 *     strategy can plausibly produce is evidence *against* the model, not for
 *     it: it is what a wrong strike looks like from the inside. Past
 *     `maxBelievableEdge` the trade is refused and logged.
 *
 * Pure: no clock, no state, no I/O. The caller supplies every observation.
 */

import { clamp } from '../core/math.js';
import type { Outcome } from '../core/types.js';
import type { MarketRecord } from '../data/marketRegistry.js';
import type { SettlementHealth } from '../data/settlementTracker.js';
import type { PositionSnapshot } from '../portfolio/inventory.js';
import { availableWithin, feePerShare, type FeeModel, type ImpliedPrices } from './edge.js';
import type { LockInResult } from './lockIn.js';
import type { TradeIntent } from './types.js';

/**
 * The trade's gates.
 *
 * Lives here rather than in a bot's config module because it describes *this
 * strategy*, and the strategy is the unit that gets reused. `src/lastentry`
 * embeds it wholesale.
 */
export interface LateEntryConfig {
  /** Master switch, so a host can carry the block without running the trade. */
  readonly enabled: boolean;
  /**
   * Refuse to run unless the settlement series really is a TWAP of something
   * slower than spot.
   *
   * Against a spot reference the realised average collapses to the current
   * price, `flipMoveUsd` collapses with it, and the strategy measures its own
   * assumption. Enforced by the host's config validation.
   */
  readonly requireTwapSettlement: boolean;
  /** Do not enter with less than this long to fill, in seconds. */
  readonly minSecondsToExpiry: number;
  /** Do not enter before this many seconds remain. Must be <= the TWAP window. */
  readonly maxSecondsToExpiry: number;
  /** Minimum fraction of the settlement average already realised, in [0, 1]. */
  readonly minLockedFraction: number;
  /** Minimum fraction of the realised window backed by actual prints. */
  readonly minCoverage: number;
  /** Minimum |z| of the expected settlement value from the strike. */
  readonly minLockZ: number;
  /** Minimum |E[X(T)] - K| in USD, independent of the volatility estimate. */
  readonly minMarginUsd: number;
  /**
   * Minimum average move over the remaining seconds that would flip the
   * outcome, in USD.
   *
   * The most legible of the three lock gates. Because
   * `flipMove = -margin * h / tau` exactly, it is a bar that *tightens as time
   * remains*: $15 needs a $10 margin at 20s left and only $2.50 at 5s. More
   * time, more that can go wrong.
   */
  readonly minFlipMoveUsd: number;
  /** Minimum edge per share after fees, in probability units. */
  readonly minEdge: number;
  /**
   * Edge above which the trade is refused as implausible. See §What kills it.
   */
  readonly maxBelievableEdge: number;
  readonly maxSpread: number;
  /** Staleness limits on the two series, in ms. */
  readonly maxForecastAgeMs: number;
  readonly maxSettlementAgeMs: number;
  /** Largest per-report basis movement still treated as slow-moving, in USD. */
  readonly maxBasisDriftUsd: number;
  /**
   * Floor under the settlement standard deviation, in USD.
   *
   * As `tau -> 0` the diffusion term vanishes but model risk does not.
   */
  readonly sdFloorUsd: number;
  /** Hard cap on the model's probability, in (0.5, 1). */
  readonly maxProbability: number;
  /** Minimum interval between entries on one market, in ms. */
  readonly minReentryMs: number;
  /** Kelly fraction for late entries. */
  readonly kellyFraction: number;
  /** Cap on shares accumulated in one market by this path. */
  readonly maxSharesPerMarket: number;
  /** Cap on dollars at risk in one market by this path. */
  readonly maxNotionalUsd: number;
  /** Carry the position into settlement rather than hedging it away. */
  readonly holdToSettlement: boolean;
}

/**
 * The money inputs sizing needs — and only those.
 *
 * Deliberately not a whole bot's sizing config: this path does not use flat
 * sizes, vol scaling or time decay, and accepting a shape that carries them
 * would imply it did.
 */
export interface LateEntrySizing {
  readonly bankrollUsd: number;
  /** Fallback when `LateEntryConfig.kellyFraction` is 0. */
  readonly kellyFraction: number;
  /** Hard cap on one order, in shares. */
  readonly maxOrderShares: number;
}

export interface LateEntryInputs {
  readonly record: MarketRecord;
  readonly secondsToExpiry: number;
  readonly prices: ImpliedPrices;
  readonly lock: LockInResult;
  readonly health: SettlementHealth;
  readonly position: PositionSnapshot;
  /** Time since the last entry was sent for this market, in ms. */
  readonly msSinceLastEntry: number;
  readonly fees: FeeModel;
  readonly config: LateEntryConfig;
  readonly sizing: LateEntrySizing;
  /** Dollars already committed to this window by earlier orders. */
  readonly spentUsd?: number;
  /** The venue's price grid. */
  readonly tickSize: number;
}

export interface LateEntryDecision {
  /** The intent to send, or null when no trade is warranted. */
  readonly intent: TradeIntent | null;
  /** Why nothing was sent. Null when an intent was produced. */
  readonly blockedBy: string | null;
  /**
   * The settlement outcome is decided as far as this model can tell — every
   * gate about *state* passed, whatever the book then offered.
   *
   * Deliberately separate from "we traded". A market can be locked in while
   * offering no edge, and the two answers have different consumers: the hedger
   * needs to know whether the exposure it is looking at is still a coin flip,
   * and it is not, so force-hedging a position on the standing side would pay
   * two taker fees to convert a near-certain $1 into a certain $1.
   */
  readonly locked: boolean;
  /** Set when the block was a *disagreement* with the book, not a missing gate. */
  readonly suspect: boolean;
  readonly outcome: Outcome | null;
  /** Model probability of the chosen outcome, after the lock-in cap. */
  readonly pWin: number;
  /** Edge per share at the limit price, after fees. */
  readonly edge: number;
  /** Worst price the sweep will pay. */
  readonly limitPrice: number;
  readonly shares: number;
}

const NOTHING: Omit<LateEntryDecision, 'blockedBy'> = {
  intent: null,
  locked: false,
  suspect: false,
  outcome: null,
  pWin: 0.5,
  edge: 0,
  limitPrice: 0,
  shares: 0,
};

export interface BlockOptions {
  /** The state gates passed; only the book or the sizing stopped the trade. */
  readonly locked?: boolean;
  /** The book disagrees by more than this strategy can produce. */
  readonly suspect?: boolean;
}

/**
 * A "did not trade, and here is why" decision.
 *
 * Exported because the caller has its own preconditions — no tracker wired, no
 * reconstructed level yet — and a blocked decision should look the same however
 * far down the chain it was decided.
 */
export const blockedLateEntry = (reason: string, options: BlockOptions = {}): LateEntryDecision => ({
  ...NOTHING,
  blockedBy: reason,
  locked: options.locked ?? false,
  suspect: options.suspect ?? false,
});

const block = blockedLateEntry;

/**
 * Decide whether the settlement window has locked in far enough to buy the
 * standing outcome, and at what price and size.
 */
export function planLateEntry(inputs: LateEntryInputs): LateEntryDecision {
  const cfg = inputs.config;
  const { lock, health, prices, record } = inputs;
  const tau = inputs.secondsToExpiry;

  if (!cfg.enabled) return block('late entry disabled');

  // -- 1. is the state we are measuring actually ours to measure? -----------
  // A strike we did not see is a strike we guessed, and the guess inverts the
  // trade rather than degrading it.
  if (record.strike === null) return block('no strike');
  if (!TRUSTED_STRIKES.has(record.strikeSource)) {
    return block(`strike source '${record.strikeSource}' not trusted for late entry`);
  }

  // -- 2. timing ------------------------------------------------------------
  if (tau > cfg.maxSecondsToExpiry) {
    return block(`${tau.toFixed(1)}s left: before the entry window (opens at ${cfg.maxSecondsToExpiry}s)`);
  }
  // Below this there is no time for the order to reach the venue and match.
  if (tau < cfg.minSecondsToExpiry) return block(`${tau.toFixed(1)}s left: too late to fill`);
  if (lock.lockedFraction < cfg.minLockedFraction) {
    return block(`only ${(lock.lockedFraction * 100).toFixed(0)}% of the average is banked`);
  }

  // -- 3. is the measurement sound? -----------------------------------------
  if (!health.ready) return block('settlement tracker not ready');
  if (health.forecastAgeMs > cfg.maxForecastAgeMs) {
    return block(`forecast feed ${Math.round(health.forecastAgeMs)}ms stale`);
  }
  if (health.settlementAgeMs > cfg.maxSettlementAgeMs) {
    return block(`settlement feed ${Math.round(health.settlementAgeMs)}ms stale`);
  }
  if (health.basisMadUsd > cfg.maxBasisDriftUsd) {
    return block(`basis moving $${health.basisMadUsd.toFixed(1)} per report`);
  }
  if (lock.coverage < cfg.minCoverage) {
    return block(`realised window only ${(lock.coverage * 100).toFixed(0)}% covered`);
  }

  // -- 4. is the outcome actually locked? -----------------------------------
  // Three views of the same question, because each fails differently: `z` is
  // scale-free but trusts sigma, the dollar margin ignores sigma but not the
  // basis, and the flip move is the one an operator can sanity-check against
  // the chart.
  if (Math.abs(lock.z) < cfg.minLockZ) return block(`z ${lock.z.toFixed(2)} below lock threshold`);
  if (Math.abs(lock.marginUsd) < cfg.minMarginUsd) {
    return block(`margin $${lock.marginUsd.toFixed(1)} inside the noise band`);
  }
  if (Math.abs(lock.flipMoveUsd) < cfg.minFlipMoveUsd) {
    return block(`only $${Math.abs(lock.flipMoveUsd).toFixed(0)} of average move would flip it`);
  }

  // Everything above concerns *state*, and it has now all passed: the outcome
  // is as decided as this model can establish. What follows is only about
  // whether the book offers a way to act on it, which is a different question
  // with a different consumer — see `locked` on {@link LateEntryDecision}.
  const LOCKED = { locked: true } as const;

  // -- 5. is the book usable? -----------------------------------------------
  if (prices.inconsistency > 0.05) return block('YES/NO books inconsistent', LOCKED);

  const outcome: Outcome = lock.pUp >= 0.5 ? 'YES' : 'NO';
  // Never opposite an existing position in this window: `pUp` can cross 0.5
  // mid-window, and buying the other leg then leaves the bot long both. A
  // matched pair redeems for $1 having cost two asks and two fees, so the
  // matched portion is a guaranteed loss. Adding to the held side is fine.
  const opposite = outcome === 'YES' ? inputs.position.no.qty : inputs.position.yes.qty;
  if (opposite > 0) {
    return block(`already holding ${outcome === 'YES' ? 'NO' : 'YES'} in this window`, LOCKED);
  }
  const pWin = outcome === 'YES' ? lock.pUp : 1 - lock.pUp;
  const ask = outcome === 'YES' ? prices.yesAsk : prices.noAsk;
  const askSize = outcome === 'YES' ? prices.yesAskSize : prices.noAskSize;
  if (ask === null || askSize <= 0) return block(`no ${outcome} offer`, LOCKED);

  // The spread that matters is the one on the leg being bought — `prices.spread`
  // is the YES leg by convention, and `impliedPrices` reports a missing side as
  // 1.00. In the final seconds of a window, one-sided legs are the norm rather
  // than a fault: nobody bids for a token about to expire worthless, and quotes
  // get pulled. Measured live, that alone blocked every tick of an entry window.
  //
  // A complete set redeems for exactly $1, so a leg's bid has two expressions —
  // the direct one, and `1 - ask` on the complementary leg, reachable by buying
  // it and merging. That is the same equivalence the exit router already trades
  // on, and it recovers a real spread from a book that only quotes one side.
  const directBid = outcome === 'YES' ? prices.yesBid : prices.noBid;
  const oppositeAsk = outcome === 'YES' ? prices.noAsk : prices.yesAsk;
  const syntheticBid = oppositeAsk === null ? null : 1 - oppositeAsk;
  const effectiveBid = Math.max(directBid ?? Number.NEGATIVE_INFINITY, syntheticBid ?? Number.NEGATIVE_INFINITY);
  if (!Number.isFinite(effectiveBid)) return block(`${outcome} has no bid on either leg`, LOCKED);
  const legSpread = ask - effectiveBid;
  if (legSpread > cfg.maxSpread) {
    return block(`${outcome} spread ${legSpread.toFixed(3)} too wide`, LOCKED);
  }

  // -- 6. is there edge, and is it believable? ------------------------------
  const touchEdge = pWin - ask - feePerShare(ask, 'TAKER', inputs.fees);
  if (touchEdge < cfg.minEdge) {
    return block(`edge ${(touchEdge * 100).toFixed(2)}c below ${(cfg.minEdge * 100).toFixed(2)}c`, LOCKED);
  }
  // An edge this large is not a gift; it is the shape a wrong strike makes.
  // Refusing costs the occasional real opportunity, which is the cheap error.
  //
  // Note this is *not* reported as locked. The suspicion is about our own
  // state, so the hedger must keep treating the position as a live coin flip
  // rather than trusting a number we have just declared untrustworthy.
  if (touchEdge > cfg.maxBelievableEdge) {
    return block(
      `edge ${(touchEdge * 100).toFixed(1)}c exceeds believable ${(cfg.maxBelievableEdge * 100).toFixed(1)}c` +
        ` — treating as a model fault, not an opportunity`,
      { suspect: true },
    );
  }

  // -- 7. price and size the sweep ------------------------------------------
  // The touch is thin at this point in a window, so the order is allowed to
  // walk the book to the worst price that still clears the bar. Solving
  // `p - price - fee(price) >= minEdge` exactly is a quadratic; the fee is
  // evaluated at the touch instead, which is conservative because the fee falls
  // as the price rises toward 1 on the side we are buying.
  const limitPrice = clamp(
    roundDownToTick(pWin - feePerShare(ask, 'TAKER', inputs.fees) - cfg.minEdge, inputs.tickSize),
    ask,
    1 - inputs.tickSize,
  );
  const leg = outcome === 'YES' ? record.book?.yes : record.book?.no;
  if (!leg) return block('no book', LOCKED);
  const depth = availableWithin(leg, 'BUY', limitPrice);
  if (depth <= 0) return block('no depth within the limit price', LOCKED);

  // One order can be sent every 250ms tick, and a crossing order is FAK — it is
  // not tracked as resting, so nothing else stops the same sweep going out
  // repeatedly while the first is still in flight. `held` only grows on a fill,
  // so without this the per-market cap is enforced a round trip too late.
  if (inputs.msSinceLastEntry < cfg.minReentryMs) {
    return block(`entry cooldown (${Math.round(inputs.msSinceLastEntry)}ms)`, LOCKED);
  }

  const shares = sizeLateEntry({
    pWin,
    // Sized on the *worst* price the sweep may pay, not the touch: the order is
    // allowed to walk up to `limitPrice`, so costing it at the touch would
    // overstate Kelly by exactly the amount the walk gives up.
    price: limitPrice,
    feePerShare: feePerShare(limitPrice, 'TAKER', inputs.fees),
    depth,
    held: outcome === 'YES' ? inputs.position.yes.qty : inputs.position.no.qty,
    spentUsd: inputs.spentUsd ?? 0,
    cfg,
    sizing: inputs.sizing,
  });

  if (shares < record.market.minOrderShares) {
    return block(`size ${shares} below venue minimum ${record.market.minOrderShares}`, LOCKED);
  }

  const intent: TradeIntent = {
    marketId: record.market.id,
    outcome,
    side: 'BUY',
    price: limitPrice,
    qty: shares,
    crossing: true,
    fairValue: pWin,
    kind: 'alpha',
    reason:
      `late entry ${outcome} ${(ask * 100).toFixed(1)}%→${(limitPrice * 100).toFixed(1)}%: ` +
      `${(lock.lockedFraction * 100).toFixed(0)}% of the TWAP banked, ` +
      `needs $${Math.abs(lock.flipMoveUsd).toFixed(0)} of average move to flip ` +
      `(margin $${lock.marginUsd.toFixed(1)}, ${tau.toFixed(1)}s left)`,
    edge: touchEdge,
    // Confidence here is the fraction of the average that is no longer in
    // question, which is the only thing about this trade that is knowable.
    confidence: clamp(lock.lockedFraction, 0, 1),
    // Always cross: there is no second chance, and `shouldCross` treats 1 as an
    // override so a wide spread cannot demote this to a resting order that will
    // never fill.
    urgency: 1,
  };

  return {
    intent,
    blockedBy: null,
    locked: true,
    suspect: false,
    outcome,
    pWin,
    edge: touchEdge,
    limitPrice,
    shares,
  };
}

/** Strike provenances a late entry is willing to bet on. */
const TRUSTED_STRIKES: ReadonlySet<MarketRecord['strikeSource']> = new Set([
  'venue',
  'observed',
  'historical',
]);

interface LateSizingInputs {
  readonly pWin: number;
  readonly price: number;
  readonly feePerShare: number;
  readonly depth: number;
  readonly held: number;
  /**
   * Dollars already committed to this window by earlier orders.
   *
   * Without it `maxNotionalUsd` bounds a single order rather than the position:
   * the loop re-enters every `minReentryMs` for as long as the edge holds, so
   * four orders each under the cap spent 2.8x it in one window — measured live,
   * and the window that did it produced the session's largest loss.
   */
  readonly spentUsd: number;
  readonly cfg: LateEntryConfig;
  readonly sizing: LateEntrySizing;
}

/**
 * Size a late entry.
 *
 * Deliberately **not** {@link import('./edge.js').sizePosition}: that applies
 * `timeDecaySec`, which scales new size linearly to zero over the final minute.
 * That is correct when late size means unhedgeable forecast risk, and exactly
 * backwards when late size is the strategy.
 *
 * What replaces it is a cap on how much of the bankroll one five-minute coin
 * flip may ever hold, because the model risk that `sdFloorUsd` and
 * `maxProbability` acknowledge does not vanish just because Kelly is confident.
 */
export function sizeLateEntry(inputs: LateSizingInputs): number {
  const { cfg, sizing } = inputs;
  const cost = clamp(inputs.price + inputs.feePerShare, 1e-6, 0.999999);
  const kelly = Math.max(0, (inputs.pWin - cost) / (1 - cost));
  const fraction = cfg.kellyFraction > 0 ? cfg.kellyFraction : sizing.kellyFraction;
  const kellyShares = inputs.price > 0 ? (kelly * fraction * sizing.bankrollUsd) / inputs.price : 0;

  const perMarketRoom = Math.max(0, cfg.maxSharesPerMarket - inputs.held);
  // Coerced defensively: a missing or non-finite spend would make the cap NaN,
  // and `Math.min(x, NaN)` is NaN — which silently *removes* the limit rather
  // than tightening it. That is the exact failure this cap exists to prevent.
  const spent = Number.isFinite(inputs.spentUsd) ? inputs.spentUsd : 0;
  const notionalRoom = inputs.price > 0 ? Math.max(0, cfg.maxNotionalUsd - spent) / inputs.price : 0;

  return Math.max(
    0,
    Math.floor(
      Math.min(
        kellyShares,
        sizing.maxOrderShares,
        perMarketRoom,
        notionalRoom,
        inputs.depth,
      ),
    ),
  );
}

/** Largest legal tick at or below `price`. */
function roundDownToTick(price: number, tick: number): number {
  if (!(tick > 0)) return price;
  return Math.floor(price / tick + 1e-9) * tick;
}

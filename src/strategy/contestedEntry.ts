/**
 * Contested entry — buying the side the book has abandoned.
 *
 * ### The trade
 *
 * When the settlement TWAP finishes near where it opened, the outcome is a coin
 * flip. Measured across 1,326 windows of the 30s-TWAP era, windows finishing
 * within $5 of their strike settled Up 51.1% of the time — indistinguishable
 * from chance, exactly as the maths says they should be.
 *
 * The book does not price them that way. It watches **spot**, and spot is not
 * what settles the contract: over the same sample the Chainlink spot and 30s
 * TWAP series were a median $1.04 apart and up to $105 apart, and inside $5 of
 * a tie the two disagreed about the *sign* 23.6% of the time. So a window whose
 * true probability is ~0.50 gets quoted at 0.85 because spot happens to sit
 * above the strike, and the other side is available at 0.15.
 *
 * Buying that side is the trade. It is the **opposite** of buying an outcome
 * that is already decided, and the payoff shape is inverted with it:
 *
 * | | decided-outcome entry | contested entry |
 * |---|---|---|
 * | buy at | ~0.90 | ~0.15–0.30 |
 * | a win | +$0.10 | **+$0.80** |
 * | a loss | −$0.90 | **−$0.20** |
 * | break-even accuracy | 90% | **~20%** |
 *
 * **Break-even accuracy is the entry price.** Buying at 0.15 needs the model to
 * be right 15% of the time; if near-ties really are coin flips it will be right
 * about half the time. That margin of safety is the whole point, and it is why
 * this path can afford to be wrong far more often than the other one could.
 *
 * ### What has to be true
 *
 * Two claims, and only the first is checkable in the moment:
 *
 *  1. **The outcome is genuinely undecided.** `lockInEstimate` says so when
 *     `|z|` is small and the flip move is within a plausible move — that is a
 *     measurement over prices that already printed, not a forecast.
 *  2. **The book is wrong, not us.** This is the risk. A book at 0.85 might
 *     know something the model does not. What protects the position is not
 *     certainty but price: at 0.15 the book has to be right more than 85% of
 *     the time to beat us.
 *
 * ### What kills it
 *
 * A **wrong strike** is still fatal, and in a new way: it shifts the computed
 * margin, so a genuinely decided window can look like a tie and get traded as a
 * coin flip when it is not. Only observed or recovered strikes are accepted,
 * and the same coverage, feed-age and basis gates apply as elsewhere — an
 * unsound measurement cannot be rescued by a good price.
 *
 * Pure: no clock, no state, no I/O.
 */

import { clamp } from '../core/math.js';
import type { Outcome } from '../core/types.js';
import type { MarketRecord } from '../data/marketRegistry.js';
import type { SettlementHealth } from '../data/settlementTracker.js';
import type { PositionSnapshot } from '../portfolio/inventory.js';
import { availableWithin, feePerShare, type FeeModel, type ImpliedPrices } from './edge.js';
import type { LateEntrySizing } from './lateEntry.js';
import type { LockInResult } from './lockIn.js';
import type { TradeIntent } from './types.js';

export interface ContestedEntryConfig {
  readonly enabled: boolean;
  /** Do not enter with less than this long to fill, in seconds. */
  readonly minSecondsToExpiry: number;
  /**
   * Do not enter before this many seconds remain.
   *
   * Wider than the decided-outcome path: the book's mispricing appears as soon
   * as spot diverges from the average, which is well before the final seconds.
   * Bounded by the TWAP window because outside it there is no realised part and
   * `|z|` is small for the ordinary reason that nothing has happened yet.
   */
  readonly maxSecondsToExpiry: number;
  /** Minimum fraction of the settlement average already realised, in [0, 1]. */
  readonly minLockedFraction: number;
  readonly minCoverage: number;
  /**
   * Largest `|z|` still treated as undecided.
   *
   * The inverse of the decided-outcome path's `minLockZ`. Above this the model
   * has an opinion and this is not a coin flip any more.
   */
  readonly maxLockZ: number;
  /**
   * Largest average move that would flip the outcome, in USD.
   *
   * `flipMove = -margin * h / tau`, so this bounds how *decided* the window is
   * in units an operator can sanity-check: above it, overturning the standing
   * side would take a move big enough to be unlikely.
   */
  readonly maxFlipMoveUsd: number;
  /**
   * Hard ceiling on `|E[X(T)] - X(0)|`, in USD.
   *
   * `maxLockZ` bounds the margin in units of the model's own uncertainty, so
   * when that uncertainty is large — early in the band, or in a volatile
   * stretch — it admits margins far bigger than it appears to. Over 71h of
   * recorded tape it let through 99 entries above $3, which lost $4,642
   * between them at a 9.1% win rate against a 15.8% break-even: the worst
   * bucket in the run by a wide margin.
   *
   * This is the same bound stated in dollars, where it cannot drift with an
   * estimate. Both apply; the tighter one wins.
   */
  readonly maxMarginUsd: number;
  /**
   * Smallest `|E[X(T)] - X(0)|` worth acting on, in USD.
   *
   * The mirror of {@link maxMarginUsd}, and the one that matters when the side
   * is inverted: there the bot buys what the model does *not* favour, so a
   * window the model has no view on is a coin flip bought at the market's
   * price with a fee on top. Requiring a floor means only taking the other
   * side of a view the model actually holds.
   *
   * 0 disables it.
   */
  readonly minMarginUsd: number;
  /**
   * Buy the **opposite** leg to the one the model picked.
   *
   * The strategy chooses a cheap side it believes is underpriced; with this on,
   * the bot buys the expensive side instead. It is the "reverse of live" the
   * shadow runs, promoted to the thing that trades.
   *
   * The price and size cannot carry over: the chosen side costs ~15c and its
   * opposite ~85c, so the limit and the share count are re-derived against the
   * notional cap. {@link maxEntryPrice} does not apply to the inverted leg —
   * buying it expensively is the point — so the only price bound is a 0.99
   * sanity ceiling that stops a leg with no real offer booking a near-certain
   * dollar for a cent.
   */
  readonly invertSide: boolean;
  /** Minimum edge per share after fees, in probability units. */
  readonly minEdge: number;
  /**
   * Extra edge demanded when the side being bought is the one the TWAP margin
   * *disfavours*.
   *
   * The margin already reaches the decision through `pUp`, but not every trade
   * with the same edge carries the same risk. Two cases:
   *
   *  - **With the margin** — the realised part of the settlement average is
   *    already leaning the way you are buying. The model and the measurement
   *    agree, and the position only needs the lean to hold.
   *  - **Against the margin** — you are buying the side the average is currently
   *    leaning *away* from, betting that the remainder reverses it. That is a
   *    strictly stronger claim, and it is the one that fails when the model's
   *    uncertainty is understated.
   *
   * Both can price attractively; only the second needs the model to be right
   * about *how uncertain* it is. So it pays a surcharge in required edge.
   */
  readonly againstMarginExtraEdge: number;
  /**
   * Never pay more than this per share.
   *
   * This is the risk control that replaces certainty. Break-even accuracy
   * equals the entry price, so capping the price caps the accuracy the model
   * has to achieve — and caps the loss per share at the same time.
   */
  readonly maxEntryPrice: number;
  readonly maxSpread: number;
  readonly maxForecastAgeMs: number;
  readonly maxSettlementAgeMs: number;
  readonly maxBasisDriftUsd: number;
  /** Floor under the settlement standard deviation, in USD. */
  readonly sdFloorUsd: number;
  /** Cap on the model's probability, in (0.5, 1). */
  readonly maxProbability: number;
  readonly minReentryMs: number;
  readonly kellyFraction: number;
  readonly maxSharesPerMarket: number;
  readonly maxNotionalUsd: number;
  readonly holdToSettlement: boolean;
}

export interface ContestedEntryInputs {
  readonly record: MarketRecord;
  readonly secondsToExpiry: number;
  readonly prices: ImpliedPrices;
  readonly lock: LockInResult;
  readonly health: SettlementHealth;
  readonly position: PositionSnapshot;
  readonly msSinceLastEntry: number;
  readonly fees: FeeModel;
  readonly config: ContestedEntryConfig;
  readonly sizing: LateEntrySizing;
  /** Dollars already committed to this window by earlier orders. */
  readonly spentUsd?: number;
  readonly tickSize: number;
}

export interface ContestedEntryDecision {
  readonly intent: TradeIntent | null;
  readonly blockedBy: string | null;
  /** The window is genuinely undecided as far as the model can tell. */
  readonly contested: boolean;
  readonly outcome: Outcome | null;
  /** Model probability of the chosen side. */
  readonly pWin: number;
  readonly edge: number;
  readonly limitPrice: number;
  readonly shares: number;
}

const NOTHING: Omit<ContestedEntryDecision, 'blockedBy'> = {
  intent: null,
  contested: false,
  outcome: null,
  pWin: 0.5,
  edge: 0,
  limitPrice: 0,
  shares: 0,
};

export const blockedContested = (reason: string, contested = false): ContestedEntryDecision => ({
  ...NOTHING,
  blockedBy: reason,
  contested,
});

const TRUSTED_STRIKES: ReadonlySet<MarketRecord['strikeSource']> = new Set([
  'venue',
  'observed',
  'historical',
]);

/**
 * Decide whether the window is a genuine coin flip the book has mispriced, and
 * if so which side to buy and how much.
 */
export function planContestedEntry(inputs: ContestedEntryInputs): ContestedEntryDecision {
  const cfg = inputs.config;
  const { lock, health, prices, record } = inputs;
  const tau = inputs.secondsToExpiry;
  const block = blockedContested;

  if (!cfg.enabled) return block('contested entry disabled');

  // -- 1. is the state ours to measure? -------------------------------------
  if (record.strike === null) return block('no strike');
  if (!TRUSTED_STRIKES.has(record.strikeSource)) {
    // A shifted strike turns a decided window into an apparent tie, which this
    // path would then buy as a coin flip. Worse here than anywhere else.
    return block(`strike source '${record.strikeSource}' not trusted`);
  }

  // -- 2. timing ------------------------------------------------------------
  if (tau > cfg.maxSecondsToExpiry) {
    return block(`${tau.toFixed(1)}s left: before the entry window`);
  }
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

  // -- 4. is the outcome genuinely still open? ------------------------------
  // The inverse of the decided-outcome path: this one wants uncertainty.
  // 0 disables it, the same convention `maxMarginUsd` uses. The two are both
  // ceilings on how decided a window may be — one in units of the model's own
  // uncertainty, one in dollars — and running a dollar *floor* against a z
  // *ceiling* leaves only a narrow slot between them, which is rarely what an
  // operator setting a floor intends.
  if (cfg.maxLockZ > 0 && Math.abs(lock.z) > cfg.maxLockZ) {
    return block(`z ${lock.z.toFixed(2)} — the outcome is already decided`);
  }
  // 0 disables the ceiling — a floor and a ceiling are alternatives here, and
  // requiring both to be set would mean inventing a number for whichever one
  // the operator does not want.
  if (cfg.maxMarginUsd > 0 && Math.abs(lock.marginUsd) > cfg.maxMarginUsd) {
    return block(`margin $${Math.abs(lock.marginUsd).toFixed(1)} — too settled`);
  }
  if (Math.abs(lock.marginUsd) < cfg.minMarginUsd) {
    return block(
      `margin $${Math.abs(lock.marginUsd).toFixed(1)} below the $${cfg.minMarginUsd} floor — no view to take the other side of`,
    );
  }
  if (Math.abs(lock.flipMoveUsd) > cfg.maxFlipMoveUsd) {
    return block(`needs $${Math.abs(lock.flipMoveUsd).toFixed(0)} to flip — too settled`);
  }

  const CONTESTED = true;

  // -- 5. is the book usable? -----------------------------------------------
  if (prices.inconsistency > 0.05) return block('YES/NO books inconsistent', CONTESTED);

  // -- 6. which side has the book abandoned? --------------------------------
  // Price both legs against the model and take whichever is cheaper than it
  // should be. Normally at most one can clear the bar.
  const candidates: {
    outcome: Outcome;
    ask: number;
    pWin: number;
    edge: number;
    withMargin: boolean;
    required: number;
  }[] = [];
  for (const outcome of ['YES', 'NO'] as const) {
    // Never opposite an existing position in the same window.
    //
    // The margin crosses zero constantly in the near-ties this mode trades, so
    // without this the model flips side mid-window and the bot ends up long
    // both legs. A matched YES+NO pair redeems for exactly $1 while costing
    // two asks that sum to more than $1 plus two taker fees, so the matched
    // portion is a guaranteed loss — and the journal hides it, recording only
    // the last fill's outcome. Seen on 3 of 23 traded windows over one tape
    // (`YES 406 + NO 15`, `YES 8 + NO 640`, `YES 198 + NO 295`).
    //
    // Adding to the side already held stays allowed; only reversing is not.
    const opposite = outcome === 'YES' ? inputs.position.no.qty : inputs.position.yes.qty;
    if (opposite > 0) continue;

    const ask = outcome === 'YES' ? prices.yesAsk : prices.noAsk;
    const size = outcome === 'YES' ? prices.yesAskSize : prices.noAskSize;
    if (ask === null || size <= 0) continue;
    const pWin = outcome === 'YES' ? lock.pUp : 1 - lock.pUp;
    // `marginUsd = E[X(T)] - K`, so a positive margin is the average leaning Up.
    const withMargin = (outcome === 'YES') === (lock.marginUsd >= 0);
    candidates.push({
      outcome,
      ask,
      pWin,
      edge: pWin - ask - feePerShare(ask, 'TAKER', inputs.fees),
      withMargin,
      required: cfg.minEdge + (withMargin ? 0 : cfg.againstMarginExtraEdge),
    });
  }
  if (candidates.length === 0) return block('no offers on either leg', CONTESTED);

  // Ranked by how far each clears *its own* bar, not by raw edge: a side paying
  // a surcharge for fighting the margin should not win on a number it has not
  // beaten.
  const best = candidates.sort((a, b) => b.edge - b.required - (a.edge - a.required))[0] as (typeof candidates)[number];

  // The price cap is the risk control, so it is checked before the edge: a
  // 40c edge on a 0.70 share is still a 70c loss when it goes wrong.
  //
  // It bounds the price of *this* side, so when the caller inverts it is
  // bounding a leg that never gets bought — a 15c cap there only means "the
  // other leg must cost at least 85c", which is a window filter wearing a risk
  // control's name. Inverted entries are bounded by their own notional cap and
  // by the 0.99 ceiling applied where the swap happens.
  const priceCap = cfg.invertSide ? 0.99 : cfg.maxEntryPrice;
  if (best.ask > priceCap) {
    return block(
      `cheapest side is ${(best.ask * 100).toFixed(0)}c, above the ${(priceCap * 100).toFixed(0)}c cap`,
      CONTESTED,
    );
  }
  if (best.edge < best.required) {
    const why = best.withMargin
      ? 'book agrees with the model'
      : `buying against a $${Math.abs(lock.marginUsd).toFixed(1)} margin needs` +
        ` ${(best.required * 100).toFixed(1)}c`;
    return block(`edge ${(best.edge * 100).toFixed(1)}c below ${(best.required * 100).toFixed(1)}c — ${why}`, CONTESTED);
  }

  // Spread on the leg being bought, with the complementary leg's implied bid as
  // a fallback — a complete set redeems for $1, so `1 - oppositeAsk` is the
  // same bid by another route, and one-sided legs are normal here.
  const directBid = best.outcome === 'YES' ? prices.yesBid : prices.noBid;
  const oppositeAsk = best.outcome === 'YES' ? prices.noAsk : prices.yesAsk;
  const syntheticBid = oppositeAsk === null ? null : 1 - oppositeAsk;
  const effectiveBid = Math.max(directBid ?? Number.NEGATIVE_INFINITY, syntheticBid ?? Number.NEGATIVE_INFINITY);
  if (Number.isFinite(effectiveBid) && best.ask - effectiveBid > cfg.maxSpread) {
    return block(`${best.outcome} spread ${(best.ask - effectiveBid).toFixed(3)} too wide`, CONTESTED);
  }

  if (inputs.msSinceLastEntry < cfg.minReentryMs) {
    return block(`entry cooldown (${Math.round(inputs.msSinceLastEntry)}ms)`, CONTESTED);
  }

  // -- 7. price and size ----------------------------------------------------
  const limitPrice = clamp(
    roundDownToTick(
      Math.min(best.pWin - feePerShare(best.ask, 'TAKER', inputs.fees) - best.required, priceCap),
      inputs.tickSize,
    ),
    best.ask,
    priceCap,
  );
  const leg = best.outcome === 'YES' ? record.book?.yes : record.book?.no;
  if (!leg) return block('no book', CONTESTED);
  const depth = availableWithin(leg, 'BUY', limitPrice);
  if (depth <= 0) return block('no depth within the limit price', CONTESTED);

  const shares = sizeContested({
    pWin: best.pWin,
    price: limitPrice,
    feePerShare: feePerShare(limitPrice, 'TAKER', inputs.fees),
    depth,
    held: best.outcome === 'YES' ? inputs.position.yes.qty : inputs.position.no.qty,
    spentUsd: inputs.spentUsd ?? 0,
    cfg,
    sizing: inputs.sizing,
  });
  if (shares < record.market.minOrderShares) {
    return block(`size ${shares} below venue minimum ${record.market.minOrderShares}`, CONTESTED);
  }

  const intent: TradeIntent = {
    marketId: record.market.id,
    outcome: best.outcome,
    side: 'BUY',
    price: limitPrice,
    qty: shares,
    crossing: true,
    fairValue: best.pWin,
    kind: 'alpha',
    reason:
      `contested ${best.outcome} at ${(best.ask * 100).toFixed(0)}c vs model ${(best.pWin * 100).toFixed(0)}%: ` +
      `margin $${lock.marginUsd.toFixed(1)} (${best.withMargin ? 'with' : 'AGAINST'} it), ` +
      `only $${Math.abs(lock.flipMoveUsd).toFixed(0)} would flip it ` +
      `(${tau.toFixed(1)}s left, break-even ${(limitPrice * 100).toFixed(0)}%)`,
    edge: best.edge,
    // How undecided the window is, as a [0,1] score. Deliberately not the
    // model's probability: the position's merit here is that the outcome is
    // open, not that the model is confident.
    // With the z ceiling disabled there is no scale to express confidence
    // against, so it falls back to the model's own distance from a coin flip.
    confidence:
      cfg.maxLockZ > 0
        ? clamp(1 - Math.abs(lock.z) / cfg.maxLockZ, 0, 1)
        : clamp(Math.abs(lock.pUp - 0.5) * 2, 0, 1),
    urgency: 1,
  };

  return {
    intent,
    blockedBy: null,
    contested: true,
    outcome: best.outcome,
    pWin: best.pWin,
    edge: best.edge,
    limitPrice,
    shares,
  };
}

interface ContestedSizingInputs {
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
  readonly cfg: ContestedEntryConfig;
  readonly sizing: LateEntrySizing;
}

/**
 * Size a contested entry.
 *
 * Kelly is enormous here — a 0.50 fair value against a 0.15 price is a ~40%
 * edge, which full Kelly would answer with a large fraction of the bankroll on
 * a single coin flip. The binding constraint is therefore `maxNotionalUsd`, not
 * Kelly, and it is expressed in **dollars** rather than shares because at 0.15
 * a share cap tuned for 0.90 entries would allow six times the risk.
 */
export function sizeContested(inputs: ContestedSizingInputs): number {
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
    Math.floor(Math.min(kellyShares, perMarketRoom, notionalRoom, inputs.depth)),
  );
}

function roundDownToTick(price: number, tick: number): number {
  if (!(tick > 0)) return price;
  return Math.floor(price / tick + 1e-9) * tick;
}

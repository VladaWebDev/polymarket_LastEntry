/**
 * A second strategy, scored but never traded.
 *
 * The bot can only take one line through a window, so comparing two
 * configurations normally means running two sessions over two different
 * stretches of market — and then the difference between them is partly the
 * market, not the strategy. A shadow removes that: it sees the same books, the
 * same oracle and the same ticks as the live strategy, decides independently,
 * and is scored on the same settlements.
 *
 * **It is deliberately optimistic in one place.** A shadow entry fills in full
 * at the price the planner asked for, because there is no order to queue and
 * nothing to be filled against. The live side crosses a real spread and can be
 * partly filled or missed. So a shadow that beats the live strategy by a little
 * has not proven anything; one that beats it by a lot has earned a paper run.
 *
 * P&L runs through the same {@link Portfolio} the live side uses, rather than a
 * second implementation of the same arithmetic — two settlement models that
 * drift apart would make the comparison meaningless in exactly the way it is
 * meant to prevent.
 */

import type { Fill, Outcome } from '../core/types.js';
import { Portfolio } from '../portfolio/inventory.js';
import { LastEntryRisk, type RiskLimits } from './risk.js';
import { planContestedEntry, type ContestedEntryConfig, type ContestedEntryInputs } from '../strategy/contestedEntry.js';

export interface ShadowSummary {
  readonly label: string;
  /** Windows this strategy reached a view on. */
  readonly windows: number;
  readonly traded: number;
  readonly wins: number;
  readonly losses: number;
  readonly pnlUsd: number;
  readonly feesUsd: number;
  readonly stakedUsd: number;
  /** Mean price paid, which in contested mode *is* the break-even win rate. */
  readonly avgPrice: number | null;
  readonly winRate: number | null;
  /** Why it last stood down, for the window in progress. */
  readonly blockedBy: string | null;
}

export class ShadowRun {
  private readonly portfolio: Portfolio;
  private readonly intentSince = new Map<string, { since: number; outcome: Outcome }>();
  private readonly entered = new Map<string, { outcome: Outcome; shares: number; cost: number }>();
  private readonly seen = new Set<string>();
  private wins = 0;
  private losses = 0;
  private feesUsd = 0;
  private stakedUsd = 0;
  private lastBlockedBy: string | null = null;

  private readonly risk: LastEntryRisk;

  constructor(
    readonly label: string,
    private readonly config: ContestedEntryConfig,
    bankrollUsd: number,
    private readonly minStableMs: number,
    limits: RiskLimits,
    startedAt: number,
  ) {
    this.portfolio = new Portfolio(bankrollUsd);
    // Its own risk state, not the live side's. The two accumulate different
    // P&L, so they pause at different times — sharing one would let the
    // shadow trade through a stop it had not earned, or sit out one it had.
    this.risk = new LastEntryRisk(limits, startedAt);
  }

  /**
   * Evaluate one tick.
   *
   * Takes the inputs the live planner was given and swaps in this run's config,
   * so any difference in outcome is the configuration and nothing else.
   */
  observe(inputs: ContestedEntryInputs, marketId: string, now: number): void {
    this.seen.add(marketId);
    const spent = this.entered.get(marketId);
    const decision = planContestedEntry({
      ...inputs,
      config: this.config,
      // Its own book, not the live side's: the two hold different positions and
      // sizing against the wrong one would let it re-enter a window it had
      // already filled, or refuse one it had not.
      spentUsd: spent?.cost ?? 0,
      // Likewise its own inventory. Handing it the live side's position makes
      // the shadow size against shares it does not hold, and the comparison
      // then measures the live strategy's fills as much as its own rules.
      position: this.portfolio.position(marketId).snapshot(inputs.prices.implied ?? 0.5),
    });
    this.lastBlockedBy = decision.blockedBy;

    const wanted = decision.intent?.outcome ?? null;
    if (wanted === null) {
      this.intentSince.delete(marketId);
      return;
    }

    // The same settling period the live side observes, kept on its own clock
    // because the two can want different sides at the same instant.
    const run = this.intentSince.get(marketId);
    if (!run || run.outcome !== wanted) {
      this.intentSince.set(marketId, { since: now, outcome: wanted });
      if (this.minStableMs > 0) {
        this.lastBlockedBy = `settling ${wanted} (0.0s of ${(this.minStableMs / 1000).toFixed(1)}s)`;
        return;
      }
    } else if (now - run.since < this.minStableMs) {
      this.lastBlockedBy = `settling ${wanted} (${((now - run.since) / 1000).toFixed(1)}s)`;
      return;
    }

    const intent = decision.intent;
    if (!intent || intent.qty <= 0) return;

    const verdict = this.risk.check(now);
    if (!verdict.allowed) {
      this.lastBlockedBy = verdict.reason;
      return;
    }
    // Already positioned the other way in this window: the live strategy would
    // be blocked by its own inventory here, and so is this one.
    if (spent && spent.outcome !== intent.outcome) return;

    // Filled by walking the ask ladder, not at the limit price.
    //
    // `intent.price` is the *limit* — the worst price the strategy would
    // accept — and it sits well above the ask by construction. Filling there
    // charged the shadow ~0.40 a share where the live side was paying ~0.14,
    // which made a comparison of two strategies into a comparison of two fill
    // models. Walking the book is what a crossing order actually pays, and it
    // is the same thing the paper gateway does for the live side.
    const leg = intent.outcome === 'YES' ? inputs.record.book?.yes : inputs.record.book?.no;
    const filled = walkAsks(leg?.asks ?? [], intent.qty, intent.price);
    if (filled.qty <= 0) return;
    const avgPrice = filled.cost / filled.qty;

    const fee = filled.qty * feeFor(avgPrice, inputs);
    const fill: Fill = {
      ts: now,
      marketId,
      outcome: intent.outcome,
      side: 'BUY',
      price: avgPrice,
      qty: filled.qty,
      fee,
      orderClientId: `shadow-${marketId}-${now}`,
      liquidity: 'TAKER',
      tag: this.label,
    };
    this.portfolio.applyFill(fill);
    this.feesUsd += fee;
    this.stakedUsd += filled.cost;
    this.entered.set(marketId, {
      outcome: intent.outcome,
      shares: (spent?.shares ?? 0) + filled.qty,
      cost: (spent?.cost ?? 0) + filled.cost,
    });
  }

  /** Score this window the way the live side scores its own. */
  settle(marketId: string, winner: Outcome, ts: number): void {
    const held = this.entered.get(marketId);
    if (held) {
      if (held.outcome === winner) this.wins++;
      else this.losses++;
    }
    if (this.portfolio.has(marketId)) {
      this.risk.settle(this.portfolio.resolve(marketId, winner, ts), ts);
    }
    this.intentSince.delete(marketId);
  }

  summary(): ShadowSummary {
    const traded = this.entered.size;
    const scored = this.wins + this.losses;
    const shares = [...this.entered.values()].reduce((a, e) => a + e.shares, 0);
    return {
      label: this.label,
      windows: this.seen.size,
      traded,
      wins: this.wins,
      losses: this.losses,
      pnlUsd: this.portfolio.realizedPnl,
      feesUsd: this.feesUsd,
      stakedUsd: this.stakedUsd,
      avgPrice: shares > 0 ? this.stakedUsd / shares : null,
      winRate: scored > 0 ? this.wins / scored : null,
      blockedBy: this.lastBlockedBy,
    };
  }
}

/**
 * Cost of taking `want` shares off an ask ladder, stopping at `limit`.
 *
 * Partial is a real answer: a strategy that wanted 500 shares and could only
 * buy 200 within its limit bought 200, and pretending otherwise would credit
 * the shadow with size the book never offered.
 */
function walkAsks(
  asks: readonly { price: number; size: number }[],
  want: number,
  limit: number,
): { qty: number; cost: number } {
  let qty = 0;
  let cost = 0;
  for (const level of [...asks].sort((a, b) => a.price - b.price)) {
    if (qty >= want || level.price > limit) break;
    const take = Math.min(level.size, want - qty);
    if (take <= 0) continue;
    qty += take;
    cost += take * level.price;
  }
  return { qty, cost };
}

/** The venue's crypto fee, read off the same model the live side is given. */
function feeFor(price: number, inputs: ContestedEntryInputs): number {
  return inputs.fees.takerRate * price * (1 - price);
}

/**
 * Inventory and P&L book.
 *
 * Accounting rules (a binary outcome share pays $1 or $0):
 *  - **Buy** increases quantity and moves the weighted average entry.
 *  - **Sell** realises `(sellPrice - avgEntry) * qty` and leaves the average
 *    untouched, which is the standard treatment and keeps the remaining
 *    position's cost basis honest.
 *  - **Merge** of `n` YES/NO pairs realises `n * (1 - yesAvg - noAvg)`: the
 *    pair is worth exactly $1, so the profit is whatever was paid below par.
 *  - **Resolution** realises `(1 - avg) * qty` on the winning leg and
 *    `-avg * qty` on the losing leg.
 *
 * Fees are always subtracted from realised P&L at the moment they are incurred,
 * never amortised into the entry price — that keeps "am I actually making
 * money" answerable from one number.
 */

import type { Fill, Outcome } from '../core/types.js';

export interface LegState {
  qty: number;
  avgEntry: number;
  /** Lifetime shares bought / sold, for turnover analytics. */
  bought: number;
  sold: number;
}

export interface PositionSnapshot {
  readonly marketId: string;
  readonly yes: LegState;
  readonly no: LegState;
  readonly realizedPnl: number;
  readonly feesPaid: number;
  readonly netShares: number;
  readonly grossShares: number;
  /** Dollars currently tied up at cost. */
  readonly costBasisUsd: number;
  readonly unrealizedPnl: number;
  readonly totalPnl: number;
  /** |net| / gross, in [0, 1]. 0 = perfectly hedged. */
  readonly imbalanceRatio: number;
  readonly markYes: number;
}

const emptyLeg = (): LegState => ({ qty: 0, avgEntry: 0, bought: 0, sold: 0 });

/** Outcome of applying a fill: P&L booked, and how much of it closed risk. */
export interface FillResult {
  /** Realised P&L from this fill, net of its fee. */
  readonly realized: number;
  /** Shares of an existing position this fill closed (0 for a pure open). */
  readonly closedQty: number;
}

/** Per-market position with full P&L attribution. */
export class Position {
  readonly yes: LegState = emptyLeg();
  readonly no: LegState = emptyLeg();
  realizedPnl = 0;
  feesPaid = 0;
  /** Last mark used for unrealised P&L (probability of YES). */
  markYes = 0.5;
  resolved = false;

  constructor(readonly marketId: string) {}

  private leg(outcome: Outcome): LegState {
    return outcome === 'YES' ? this.yes : this.no;
  }

  /** Apply a fill. Reports realised P&L and how much risk it closed. */
  applyFill(fill: Fill): FillResult {
    const leg = this.leg(fill.outcome);
    let realized = -fill.fee;
    let closedQty = 0;
    this.feesPaid += fill.fee;

    if (fill.side === 'BUY') {
      const newQty = leg.qty + fill.qty;
      // A buy that covers a short position realises against the short's basis.
      if (leg.qty < 0) {
        const covered = Math.min(fill.qty, -leg.qty);
        realized += (leg.avgEntry - fill.price) * covered;
        closedQty += covered;
        const remainder = fill.qty - covered;
        leg.qty += covered;
        if (remainder > 0) {
          leg.avgEntry = fill.price;
          leg.qty += remainder;
        }
      } else {
        leg.avgEntry = newQty > 0 ? (leg.avgEntry * leg.qty + fill.price * fill.qty) / newQty : fill.price;
        leg.qty = newQty;
      }
      leg.bought += fill.qty;
    } else {
      const closable = Math.max(0, Math.min(fill.qty, leg.qty));
      realized += (fill.price - leg.avgEntry) * closable;
      closedQty += closable;
      const opened = fill.qty - closable;
      leg.qty -= fill.qty;
      if (opened > 0) leg.avgEntry = fill.price; // now short at this price
      leg.sold += fill.qty;
    }

    this.realizedPnl += realized;
    return { realized, closedQty };
  }

  /**
   * Merge `pairs` matched YES/NO shares into $1 each.
   * Returns realised P&L. Caller must ensure both legs hold `pairs` shares.
   */
  merge(pairs: number): number {
    const n = Math.min(pairs, this.yes.qty, this.no.qty);
    if (n <= 0) return 0;
    const realized = n * (1 - this.yes.avgEntry - this.no.avgEntry);
    this.yes.qty -= n;
    this.no.qty -= n;
    this.realizedPnl += realized;
    return realized;
  }

  /** Settle the market. Returns realised P&L from settlement. */
  resolve(winner: Outcome): number {
    const win = this.leg(winner);
    const lose = this.leg(winner === 'YES' ? 'NO' : 'YES');
    const realized = (1 - win.avgEntry) * win.qty + (0 - lose.avgEntry) * lose.qty;
    this.realizedPnl += realized;
    win.qty = 0;
    lose.qty = 0;
    this.resolved = true;
    return realized;
  }

  get netShares(): number {
    return this.yes.qty - this.no.qty;
  }

  get grossShares(): number {
    return Math.abs(this.yes.qty) + Math.abs(this.no.qty);
  }

  get costBasisUsd(): number {
    return Math.max(0, this.yes.qty) * this.yes.avgEntry + Math.max(0, this.no.qty) * this.no.avgEntry;
  }

  /** Mark-to-market against a probability of YES. */
  unrealized(markYes: number): number {
    const m = Math.min(Math.max(markYes, 0), 1);
    return (m - this.yes.avgEntry) * this.yes.qty + (1 - m - this.no.avgEntry) * this.no.qty;
  }

  snapshot(markYes = this.markYes): PositionSnapshot {
    const unrealizedPnl = this.unrealized(markYes);
    const gross = this.grossShares;
    return {
      marketId: this.marketId,
      yes: { ...this.yes },
      no: { ...this.no },
      realizedPnl: this.realizedPnl,
      feesPaid: this.feesPaid,
      netShares: this.netShares,
      grossShares: gross,
      costBasisUsd: this.costBasisUsd,
      unrealizedPnl,
      totalPnl: this.realizedPnl + unrealizedPnl,
      imbalanceRatio: gross > 0 ? Math.abs(this.netShares) / gross : 0,
      markYes,
    };
  }
}

export interface PortfolioSnapshot {
  readonly ts: number;
  readonly realizedPnl: number;
  readonly unrealizedPnl: number;
  readonly totalPnl: number;
  readonly feesPaid: number;
  readonly equity: number;
  readonly netShares: number;
  readonly grossShares: number;
  readonly exposureUsd: number;
  readonly positions: readonly PositionSnapshot[];
  readonly openMarkets: number;
  readonly tradeCount: number;
  readonly winRate: number;
  readonly consecutiveLosses: number;
  readonly peakEquity: number;
  readonly drawdown: number;
}

/** A closed round-trip, for win-rate and streak accounting. */
export interface ClosedTrade {
  readonly ts: number;
  readonly marketId: string;
  readonly pnl: number;
  readonly reason: 'resolution' | 'merge' | 'close';
}

/**
 * Portfolio: every position, plus the equity curve the risk manager reads.
 *
 * Deliberately owns no clock — timestamps are passed in, so a backtest and a
 * live session produce identical books from identical fills.
 */
export class Portfolio {
  private readonly positions = new Map<string, Position>();
  private readonly closed: ClosedTrade[] = [];
  private peak: number;
  private tradeCount = 0;

  constructor(readonly startingEquity: number) {
    this.peak = startingEquity;
  }

  position(marketId: string): Position {
    let p = this.positions.get(marketId);
    if (!p) {
      p = new Position(marketId);
      this.positions.set(marketId, p);
    }
    return p;
  }

  has(marketId: string): boolean {
    return this.positions.has(marketId);
  }

  applyFill(fill: Fill): number {
    this.tradeCount++;
    const { realized, closedQty } = this.position(fill.marketId).applyFill(fill);
    // A fill that closed risk is a completed round trip and belongs in the
    // trade statistics. Counting only resolutions and merges — as an earlier
    // version did — makes win rate and profit factor describe a small,
    // unrepresentative slice of what the bot actually did.
    if (closedQty > 0) {
      this.closed.push({ ts: fill.ts, marketId: fill.marketId, pnl: realized, reason: 'close' });
    }
    this.touchPeak();
    return realized;
  }

  merge(marketId: string, pairs: number, ts: number): number {
    const pnl = this.position(marketId).merge(pairs);
    if (pnl !== 0) this.closed.push({ ts, marketId, pnl, reason: 'merge' });
    this.touchPeak();
    return pnl;
  }

  resolve(marketId: string, winner: Outcome, ts: number): number {
    const position = this.positions.get(marketId);
    if (!position || position.resolved) return 0;
    const pnl = position.resolve(winner);
    this.closed.push({ ts, marketId, pnl, reason: 'resolution' });
    this.touchPeak();
    return pnl;
  }

  /** Update the mark used for unrealised P&L on one market. */
  mark(marketId: string, markYes: number): void {
    const position = this.positions.get(marketId);
    if (position) position.markYes = markYes;
  }

  get realizedPnl(): number {
    let acc = 0;
    for (const p of this.positions.values()) acc += p.realizedPnl;
    return acc;
  }

  get unrealizedPnl(): number {
    let acc = 0;
    for (const p of this.positions.values()) acc += p.unrealized(p.markYes);
    return acc;
  }

  get feesPaid(): number {
    let acc = 0;
    for (const p of this.positions.values()) acc += p.feesPaid;
    return acc;
  }

  get equity(): number {
    return this.startingEquity + this.realizedPnl + this.unrealizedPnl;
  }

  get exposureUsd(): number {
    let acc = 0;
    for (const p of this.positions.values()) acc += p.costBasisUsd;
    return acc;
  }

  /** Longest current run of losing closed trades. */
  get consecutiveLosses(): number {
    let streak = 0;
    for (let i = this.closed.length - 1; i >= 0; i--) {
      if ((this.closed[i] as ClosedTrade).pnl < 0) streak++;
      else break;
    }
    return streak;
  }

  get winRate(): number {
    if (this.closed.length === 0) return 0;
    const wins = this.closed.filter((t) => t.pnl > 0).length;
    return wins / this.closed.length;
  }

  closedTrades(): readonly ClosedTrade[] {
    return this.closed;
  }

  /** Prune resolved, flat positions so long sessions do not grow unbounded. */
  prune(): void {
    for (const [id, p] of this.positions) {
      if (p.resolved && p.grossShares === 0) this.positions.delete(id);
    }
  }

  private touchPeak(): void {
    const equity = this.equity;
    if (equity > this.peak) this.peak = equity;
  }

  snapshot(ts: number): PortfolioSnapshot {
    // Marks move equity without any fill, so the peak has to be refreshed here
    // too — otherwise drawdown is measured against a stale high-water mark.
    this.touchPeak();
    const positions = [...this.positions.values()].map((p) => p.snapshot(p.markYes));
    const realizedPnl = this.realizedPnl;
    const unrealizedPnl = this.unrealizedPnl;
    const equity = this.startingEquity + realizedPnl + unrealizedPnl;
    return {
      ts,
      realizedPnl,
      unrealizedPnl,
      totalPnl: realizedPnl + unrealizedPnl,
      feesPaid: this.feesPaid,
      equity,
      netShares: positions.reduce((a, p) => a + p.netShares, 0),
      grossShares: positions.reduce((a, p) => a + p.grossShares, 0),
      exposureUsd: this.exposureUsd,
      positions,
      openMarkets: positions.filter((p) => p.grossShares > 0).length,
      tradeCount: this.tradeCount,
      winRate: this.winRate,
      consecutiveLosses: this.consecutiveLosses,
      peakEquity: this.peak,
      drawdown: Math.max(0, this.peak - equity),
    };
  }
}

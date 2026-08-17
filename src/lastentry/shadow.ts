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

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Fill, Outcome } from '../core/types.js';
import { nullLogger, type Logger } from '../core/logger.js';
import { Portfolio } from '../portfolio/inventory.js';
import { LastEntryRisk, type RiskLimits } from './risk.js';
import { planContestedEntry, type ContestedEntryConfig, type ContestedEntryInputs } from '../strategy/contestedEntry.js';
import type { TrailStore } from './trail.js';

/** One shadow fill, kept so the headline P&L can be checked against its parts. */
export interface ShadowTrade {
  readonly marketId: string;
  readonly ts: number;
  readonly outcome: Outcome;
  readonly shares: number;
  readonly price: number;
  readonly feeUsd: number;
  won: boolean | null;
}

/**
 * What the shadow did in one window, keyed the way the dashboard identifies a
 * window so a journal row can be matched to it.
 *
 * Reported per window rather than only in aggregate because the totals hide
 * the thing worth seeing: the two strategies agree on most windows, and the
 * difference lives in the handful where one traded and the other did not.
 */
export interface ShadowWindow {
  readonly closeTime: number;
  readonly traded: boolean;
  readonly outcome: Outcome | null;
  readonly shares: number;
  readonly avgPrice: number | null;
  readonly pnlUsd: number;
  /**
   * What this window paid to enter.
   *
   * Persisted because `hydrate` has to restore it: the row already carries the
   * trades, the stake and the P&L, so a missing fee made a restored session
   * report 30 trades and $4,488 staked against $1.53 of fees — the one figure
   * that silently reset.
   */
  readonly feesUsd: number;
  readonly won: boolean | null;
  /** Why it stood down, when it did not trade. */
  readonly blockedBy: string | null;
  /**
   * The individual fills, written to disk with the row.
   *
   * Present on the persisted record but omitted from the 4 Hz snapshot: the
   * page only needs them for the one window it is drawing, and it fetches
   * those with the trail. Without them a restart left every earlier window
   * showing a position on the summary and no entry points on its chart.
   */
  readonly fills?: readonly ShadowTrade[];
}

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

/**
 * How a shadow decides.
 *
 *  - `config` — run the contested planner with its own overrides. The shadow
 *    reaches its own view and often declines where the live side trades, so
 *    the two are *different* strategies rather than opposites.
 *  - `mirror` — take the other side of every live entry. This is the direct
 *    test of "is the live strategy worse than a coin flip?", and it is not the
 *    same experiment: it only ever acts when the live side acts, and it always
 *    acts, whereas a `config` shadow does neither.
 */
export type ShadowMode = 'config' | 'mirror';

export class ShadowRun {
  private readonly portfolio: Portfolio;
  private readonly intentSince = new Map<string, { since: number; outcome: Outcome }>();
  private readonly entered = new Map<string, { outcome: Outcome; shares: number; cost: number }>();
  private readonly seen = new Set<string>();
  private readonly lastEntryAt = new Map<string, number>();
  /** Fills read back from disk, keyed by close time. @see fillsFor */
  private readonly recoveredFills = new Map<number, readonly ShadowTrade[]>();
  /** Per-window state, keyed by market, so results can be shown row by row. */
  private readonly windowState = new Map<
    string,
    { closeTime: number; blockedBy: string | null; won: boolean | null; pnlUsd: number; resolved: boolean }
  >();
  /** Every fill, so the reported P&L can be re-derived from its parts. */
  private readonly trades: ShadowTrade[] = [];
  private wins = 0;
  private losses = 0;
  /**
   * P&L from **settled** windows only, net of fees.
   *
   * Not `portfolio.realizedPnl`: that books each fill's fee the moment it is
   * paid, so an open position drags the total down before it has resolved.
   * The live side is scored from its journal, which only gains a row at
   * settlement — so reading the portfolio here compared a shadow carrying its
   * open costs against a live figure that was not, and the shadow looked worse
   * for every second it held a position.
   */
  private settledPnlUsd = 0;
  private feesUsd = 0;
  private stakedUsd = 0;
  /**
   * Totals carried in from a previous run.
   *
   * Held apart from the live counters rather than folded into them: P&L comes
   * from this run's {@link Portfolio}, which knows nothing about windows that
   * settled before the process started, so the two have to be added at the
   * point they are reported.
   */
  private recovered = { windows: 0, traded: 0, wins: 0, losses: 0, pnlUsd: 0, feesUsd: 0, stakedUsd: 0, shares: 0 };
  private lastBlockedBy: string | null = null;

  private readonly risk: LastEntryRisk;

  constructor(
    readonly label: string,
    private readonly config: ContestedEntryConfig,
    bankrollUsd: number,
    private readonly minStableMs: number,
    limits: RiskLimits,
    startedAt: number,
    private readonly mode: ShadowMode = 'config',
    /**
     * Its own decision trail, kept the same way the live side's is.
     *
     * Without one the shadow could only ever be inspected as a window summary
     * — it traded or it did not — while the live side could be read tick by
     * tick. The interesting question about a shadow is usually *why it stood
     * down on the window the live bot took*, and only a trail answers that.
     */
    private readonly trail?: TrailStore,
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
  observe(inputs: ContestedEntryInputs, marketId: string, now: number, liveIntent?: LiveIntent | null): void {
    this.seen.add(marketId);
    const st = this.windowState.get(marketId) ?? {
      closeTime: inputs.record.market.closeTime,
      blockedBy: null,
      won: null,
      pnlUsd: 0,
      resolved: false,
    };
    this.windowState.set(marketId, st);

    if (this.mode === 'mirror') {
      // Recorded on every tick, not only the ones where the live side wanted
      // something. A trail that exists only when the other strategy acted
      // cannot answer "what was the shadow seeing while it sat out", which is
      // the question a per-second history is for.
      const note = (why: string | null): void => {
        this.trail?.look(marketId, {
          ts: now,
          tau: inputs.secondsToExpiry,
          kind: 'look',
          marginUsd: inputs.lock.marginUsd,
          flipMoveUsd: Number.isFinite(inputs.lock.flipMoveUsd) ? inputs.lock.flipMoveUsd : null,
          pUp: inputs.lock.pUp,
          book: inputs.prices.implied,
          upBid: inputs.prices.yesBid,
          upAsk: inputs.prices.yesAsk,
          downBid: inputs.prices.noBid,
          downAsk: inputs.prices.noAsk,
          blockedBy: why,
        });
      };
      if (!liveIntent) {
        if (!st.resolved && inputs.secondsToExpiry >= this.config.minSecondsToExpiry && !this.entered.has(marketId)) {
          st.blockedBy = 'live did not want a side';
        }
        note(st.blockedBy ?? 'live did not want a side');
        return;
      }
      // No settling wait. The live side holds an order back until its view has
      // stood for `minStableMs`; the mirror enters as soon as the model wants
      // the other side, which is the whole point of running it — the price it
      // is buying moves during those seconds.
      this.mirrorInto(inputs, marketId, liveIntent.outcome, now, st);
      note(st.blockedBy);
      return;
    }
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
      // And its own re-entry clock. `msSinceLastEntry` arrives set from the
      // live side's last fill, so a shadow whose live counterpart never traded
      // saw an infinite gap and could re-enter on every tick.
      msSinceLastEntry: now - (this.lastEntryAt.get(marketId) ?? Number.NEGATIVE_INFINITY),
    });
    this.lastBlockedBy = decision.blockedBy;
    this.trail?.look(marketId, {
      ts: now,
      tau: inputs.secondsToExpiry,
      kind: 'look',
      marginUsd: inputs.lock.marginUsd,
      flipMoveUsd: Number.isFinite(inputs.lock.flipMoveUsd) ? inputs.lock.flipMoveUsd : null,
      pUp: inputs.lock.pUp,
      book: inputs.prices.implied,
      upBid: inputs.prices.yesBid,
      upAsk: inputs.prices.yesAsk,
      downBid: inputs.prices.noBid,
      downAsk: inputs.prices.noAsk,
      qualified: decision.contested,
      blockedBy: decision.blockedBy,
    });
    // Only while an entry was still possible.
    //
    // The loop keeps running past the band, and every one of those late ticks
    // reports "too late to fill" — so recording the latest reason buried the
    // real one under a message that says nothing about why the window was
    // declined. The reason that explains a decision is the last one from a
    // tick that could still have acted on it.
    if (!st.resolved && inputs.secondsToExpiry >= this.config.minSecondsToExpiry) {
      st.blockedBy = decision.blockedBy;
    }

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
        if (inputs.secondsToExpiry >= this.config.minSecondsToExpiry) st.blockedBy = this.lastBlockedBy;
        return;
      }
    } else if (now - run.since < this.minStableMs) {
      this.lastBlockedBy = `settling ${wanted} (${((now - run.since) / 1000).toFixed(1)}s)`;
      if (inputs.secondsToExpiry >= this.config.minSecondsToExpiry) st.blockedBy = this.lastBlockedBy;
      return;
    }

    const intent = decision.intent;
    if (!intent || intent.qty <= 0) return;

    const verdict = this.risk.check(now);
    if (!verdict.allowed) {
      this.lastBlockedBy = verdict.reason;
      st.blockedBy = verdict.reason;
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
    this.lastEntryAt.set(marketId, now);
    st.blockedBy = null;
    this.trades.push({
      marketId,
      ts: now,
      outcome: intent.outcome,
      shares: filled.qty,
      price: avgPrice,
      feeUsd: fee,
      won: null,
    });
    this.feesUsd += fee;
    this.stakedUsd += filled.cost;
    this.entered.set(marketId, {
      outcome: intent.outcome,
      shares: (spent?.shares ?? 0) + filled.qty,
      cost: (spent?.cost ?? 0) + filled.cost,
    });
  }

  /**
   * Reinstate results from a previous run.
   *
   * The rows are already settled, so they are added to the totals rather than
   * replayed through the planner — re-deciding them would need the books they
   * were decided against, which are gone.
   */
  hydrate(rows: readonly ShadowWindow[]): void {
    for (const w of rows) {
      const id = `recovered-${w.closeTime}`;
      this.windowState.set(id, {
        closeTime: w.closeTime,
        blockedBy: w.blockedBy,
        won: w.won,
        pnlUsd: w.pnlUsd,
        resolved: true,
      });
      if (w.fills && w.fills.length > 0) this.recoveredFills.set(w.closeTime, w.fills);
      this.recovered.feesUsd +=
        w.feesUsd ?? (w.fills ?? []).reduce((a, t) => a + t.feeUsd, 0);
      if (w.traded && w.outcome) {
        this.entered.set(id, { outcome: w.outcome, shares: w.shares, cost: (w.avgPrice ?? 0) * w.shares });
        this.recovered.traded++;
        this.recovered.shares += w.shares;
        this.recovered.stakedUsd += (w.avgPrice ?? 0) * w.shares;
        if (w.won === true) this.recovered.wins++;
        else if (w.won === false) this.recovered.losses++;
      }
      this.recovered.windows++;
      this.recovered.pnlUsd += w.pnlUsd;
    }
  }

  /**
   * The most recent `limit` windows, newest first — the same ordering and the
   * same count the dashboard's journal uses, so the two lists line up.
   */
  windows(limit: number): ShadowWindow[] {
    const out: ShadowWindow[] = [];
    for (const [marketId, st] of this.windowState) {
      const held = this.entered.get(marketId);
      out.push({
        closeTime: st.closeTime,
        traded: held !== undefined,
        outcome: held?.outcome ?? null,
        shares: held?.shares ?? 0,
        avgPrice: held && held.shares > 0 ? held.cost / held.shares : null,
        pnlUsd: st.pnlUsd,
        feesUsd:
          this.trades.reduce((a, t) => (t.marketId === marketId ? a + t.feeUsd : a), 0) ||
          (this.recoveredFills.get(st.closeTime) ?? []).reduce((a, t) => a + t.feeUsd, 0),
        won: st.won,
        blockedBy: st.blockedBy,
      });
    }
    return out.sort((a, b) => b.closeTime - a.closeTime).slice(0, limit);
  }

  /** Every fill this run made, for auditing the reported P&L. */
  tradeLog(): readonly ShadowTrade[] {
    return this.trades;
  }

  /**
   * This run's fills in one window, for drawing them on that window's chart.
   *
   * Looked up by close time because that is how the dashboard identifies a
   * window; the market id is an internal detail the page never sees.
   */
  fillsFor(closeTime: number): readonly ShadowTrade[] {
    const ids = new Set<string>();
    for (const [marketId, st] of this.windowState) {
      if (st.closeTime === closeTime) ids.add(marketId);
    }
    const live = this.trades.filter((t) => ids.has(t.marketId));
    // A window from before this process started has no entry in `trades`; its
    // fills come back from disk instead. Kept in a separate map so they are
    // never summed twice — `recovered.pnlUsd` already carries their result.
    return live.length > 0 ? live : (this.recoveredFills.get(closeTime) ?? []);
  }

  /**
   * Take the other side, immediately.
   *
   * Driven by the live side's *intent* rather than its fills, so it is not a
   * strict complement of what the live bot ends up holding: when a live order
   * misses, the mirror has still taken the other side of a view the model
   * genuinely held. That is deliberate — it is a strategy in its own right,
   * not an accounting mirror, and it is what lets it enter without waiting out
   * the settling period.
   *
   * Sized by the same notional cap rather than the same share count: the other
   * leg costs about `1 - price`, so matching shares on a 20c entry would stake
   * four times the money and stop being a comparison of strategies.
   */
  private mirrorInto(
    inputs: ContestedEntryInputs,
    marketId: string,
    liveOutcome: Outcome,
    now: number,
    st: { blockedBy: string | null; resolved: boolean },
  ): void {
    const other: Outcome = liveOutcome === 'YES' ? 'NO' : 'YES';
    const spent = this.entered.get(marketId);
    // Once this window holds a position, later ticks must not overwrite the
    // reason with why they *also* could not add to it — a row that traded was
    // reporting "mirror size 0 below venue minimum", which reads as a refusal.
    const note = (why: string): void => {
      if (!spent) st.blockedBy = why;
    };
    // Never opposite itself, for the same reason the live side must not be:
    // a matched pair redeems for $1 having paid two asks and two fees.
    if (spent && spent.outcome !== other) return;

    // Its own re-entry clock, so it cannot stack an entry on every tick.
    if (now - (this.lastEntryAt.get(marketId) ?? Number.NEGATIVE_INFINITY) < this.config.minReentryMs) return;

    const verdict = this.risk.check(now);
    if (!verdict.allowed) { note(verdict.reason); return; }

    const book = inputs.record.book;
    const asks = (other === 'YES' ? book?.yes?.asks : book?.no?.asks) ?? [];
    if (asks.length === 0) { note(`no ${other} offer to mirror into`); return; }

    const room = Math.max(0, this.config.maxNotionalUsd - (spent?.cost ?? 0));
    if (room <= 0) return;
    const want = Math.min(this.config.maxSharesPerMarket, Math.floor(room / Math.max(asks[0]?.price ?? 1, 0.01)));
    // Capped at 0.99 so a mirror into a leg with no real offer cannot book a
    // near-certain dollar for a cent.
    const filled = walkAsksWithin(asks, want, room, 0.99);
    if (filled.qty < inputs.record.market.minOrderShares) {
      note(`mirror size ${filled.qty} below venue minimum`);
      return;
    }

    const avgPrice = filled.cost / filled.qty;
    const fee = filled.qty * feeFor(avgPrice, inputs);
    this.portfolio.applyFill({
      ts: now, marketId, outcome: other, side: 'BUY', price: avgPrice, qty: filled.qty,
      fee, orderClientId: `mirror-${marketId}-${now}`, liquidity: 'TAKER', tag: this.label,
    });
    this.lastEntryAt.set(marketId, now);
    this.trail?.action(marketId, {
      ts: now, tau: inputs.secondsToExpiry, kind: 'fill',
      outcome: other, price: avgPrice, shares: filled.qty, feeUsd: fee,
    });
    this.trades.push({ marketId, ts: now, outcome: other, shares: filled.qty, price: avgPrice, feeUsd: fee, won: null });
    this.feesUsd += fee;
    this.stakedUsd += filled.cost;
    this.entered.set(marketId, {
      outcome: other,
      shares: (spent?.shares ?? 0) + filled.qty,
      cost: (spent?.cost ?? 0) + filled.cost,
    });
    st.blockedBy = null;
    this.lastBlockedBy = null;
  }

  /** Score this window the way the live side scores its own, and report it. */
  settle(marketId: string, winner: Outcome, ts: number): ShadowWindow | null {
    for (const t of this.trades) {
      if (t.marketId === marketId && t.won === null) t.won = t.outcome === winner;
    }
    const held = this.entered.get(marketId);
    if (held) {
      if (held.outcome === winner) this.wins++;
      else this.losses++;
    }
    const st = this.windowState.get(marketId);
    if (this.portfolio.has(marketId)) {
      // `resolve` returns the settlement P&L *gross* of fees, which were booked
      // at fill time — so the window's net is that minus what it paid to enter.
      const gross = this.portfolio.resolve(marketId, winner, ts);
      const paid = this.trades.reduce((a, t) => (t.marketId === marketId ? a + t.feeUsd : a), 0);
      const net = gross - paid;
      this.risk.settle(net, ts);
      this.settledPnlUsd += net;
      if (st) st.pnlUsd = net;
    }
    if (st) {
      st.resolved = true;
      if (held) st.won = held.outcome === winner;
      this.trail?.action(marketId, { ts, tau: 0, kind: 'settle', winner, pnlUsd: st.pnlUsd });
    }
    this.intentSince.delete(marketId);
    if (!st) return null;
    const mine = this.trades.filter((t) => t.marketId === marketId);
    return {
      fills: mine,
      feesUsd: mine.reduce((a, t) => a + t.feeUsd, 0),
      closeTime: st.closeTime,
      traded: held !== undefined,
      outcome: held?.outcome ?? null,
      shares: held?.shares ?? 0,
      avgPrice: held && held.shares > 0 ? held.cost / held.shares : null,
      pnlUsd: st.pnlUsd,
      won: st.won,
      blockedBy: st.blockedBy,
    };
  }

  summary(): ShadowSummary {
    // `entered` and `windowState` already hold the recovered rows, so the
    // counts taken from them must not have the recovered totals added again —
    // only the figures this run tracks separately are summed.
    const traded = this.entered.size;
    const wins = this.wins + this.recovered.wins;
    const losses = this.losses + this.recovered.losses;
    const scored = wins + losses;
    const shares = [...this.entered.values()].reduce((a, e) => a + e.shares, 0);
    const staked = this.stakedUsd + this.recovered.stakedUsd;
    return {
      label: this.label,
      windows: this.seen.size + this.recovered.windows,
      traded,
      wins,
      losses,
      pnlUsd: this.settledPnlUsd + this.recovered.pnlUsd,
      feesUsd: this.feesUsd + this.recovered.feesUsd,
      stakedUsd: staked,
      avgPrice: shares > 0 ? staked / shares : null,
      winRate: scored > 0 ? wins / scored : null,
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

/**
 * Append one settled shadow window.
 *
 * Best-effort and quiet on failure, unlike the journal: this file records what
 * a strategy would have done, so losing a line costs a row of a comparison
 * rather than the ability to score the session.
 */
export function appendShadow(path: string, row: ShadowWindow, logger: Logger = nullLogger): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(row)}\n`, 'utf8');
  } catch (err) {
    logger.warn('shadow write failed', { path, error: String(err) });
  }
}

/** The newest `limit` settled shadow windows, oldest first. */
export function loadShadow(path: string, limit: number): ShadowWindow[] {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const out: ShadowWindow[] = [];
  for (const line of text.split('\n').filter((l) => l.length > 0).slice(-limit)) {
    try {
      const w = JSON.parse(line) as ShadowWindow;
      if (w && typeof w.closeTime === 'number') out.push(w);
    } catch {
      /* a torn final line after a hard kill */
    }
  }
  return out.sort((a, b) => a.closeTime - b.closeTime);
}

/** Walk an ask ladder up to `want` shares, `budget` dollars and `maxPrice`. */
export function walkAsksWithin(
  asks: readonly { price: number; size: number }[],
  want: number,
  budget: number,
  maxPrice: number,
): { qty: number; cost: number } {
  let qty = 0;
  let cost = 0;
  for (const level of [...asks].sort((a, b) => a.price - b.price)) {
    if (qty >= want || level.price > maxPrice) break;
    const affordable = Math.floor((budget - cost) / level.price);
    const take = Math.min(level.size, want - qty, affordable);
    if (take <= 0) break;
    qty += take;
    cost += take * level.price;
  }
  return { qty, cost };
}

/** What the live side decided to do, for a mirror shadow to invert. */
export interface LiveIntent {
  readonly outcome: Outcome;
  readonly qty: number;
  readonly price: number;
}

/** The venue's crypto fee, read off the same model the live side is given. */
function feeFor(price: number, inputs: ContestedEntryInputs): number {
  return inputs.fees.takerRate * price * (1 - price);
}

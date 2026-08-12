/**
 * Risk gate for the last-entry bot.
 *
 * Deliberately not the hedge bot's `RiskManager`. That one runs a four-state
 * machine (NORMAL → REDUCE_ONLY → FLATTEN → HALTED) because it manages a live
 * inventory it can shrink at any moment. This bot cannot: a position is opened
 * seconds before settlement and is *meant* to be carried into it, so there is
 * no meaningful "reduce" state. The only lever is whether to open the next one.
 *
 * Three stops, in the order they matter:
 *
 *  1. **Consecutive losses.** The failure mode here is not random — it is a bad
 *     strike, a broken basis reconstruction, or a venue rule that changed under
 *     us. All three are *persistent*, so a run of losses is the earliest signal
 *     available that the model has stopped describing reality. This fires long
 *     before the money limits do, which is the point.
 *  2. **Daily loss.** The backstop for a slow bleed that never produces a
 *     streak — many small losses against occasional wins.
 *  3. **Kill switch.** Operator-triggered, latching, cleared only by a restart.
 *
 * The streak stop is a *timeout*, not a latch: the counter only clears on a
 * win, and pausing prevents wins, so gating on the counter alone would hold the
 * bot off until the process restarted. The hedge bot learned that the hard way
 * (see `risk.lossStreakCooldownMs`).
 */

export interface RiskLimits {
  readonly maxDailyLossUsd: number;
  readonly maxConsecutiveLosses: number;
  readonly lossCooldownMs: number;
}

export type RiskVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

const ALLOWED: RiskVerdict = { allowed: true };

export class LastEntryRisk {
  private realisedUsd = 0;
  private consecutiveLosses = 0;
  private pausedUntil = 0;
  private killed: string | null = null;
  private dayStartedAt: number;
  private wins = 0;
  private losses = 0;

  constructor(
    private readonly limits: RiskLimits,
    now: number,
  ) {
    this.dayStartedAt = startOfUtcDay(now);
  }

  /** Record a settled window's profit or loss, in dollars. */
  settle(pnlUsd: number, now: number): void {
    this.rollDay(now);
    this.realisedUsd += pnlUsd;
    if (pnlUsd < 0) {
      this.losses++;
      this.consecutiveLosses++;
      if (this.consecutiveLosses >= this.limits.maxConsecutiveLosses) {
        this.pausedUntil = now + this.limits.lossCooldownMs;
      }
    } else if (pnlUsd > 0) {
      this.wins++;
      this.consecutiveLosses = 0;
    }
  }

  /** Stop everything until the process restarts. */
  kill(reason: string): void {
    this.killed = reason;
  }

  /** May a new position be opened right now? */
  check(now: number): RiskVerdict {
    this.rollDay(now);
    if (this.killed !== null) return { allowed: false, reason: `kill switch: ${this.killed}` };
    if (this.realisedUsd <= -this.limits.maxDailyLossUsd) {
      return {
        allowed: false,
        reason: `daily loss $${(-this.realisedUsd).toFixed(2)} at limit $${this.limits.maxDailyLossUsd}`,
      };
    }
    if (now < this.pausedUntil) {
      const mins = Math.ceil((this.pausedUntil - now) / 60_000);
      return {
        allowed: false,
        reason: `${this.consecutiveLosses} losses in a row — paused ${mins}m`,
      };
    }
    return ALLOWED;
  }

  status(now: number): {
    realisedUsd: number;
    consecutiveLosses: number;
    wins: number;
    losses: number;
    pausedMs: number;
    killed: string | null;
  } {
    return {
      realisedUsd: this.realisedUsd,
      consecutiveLosses: this.consecutiveLosses,
      wins: this.wins,
      losses: this.losses,
      pausedMs: Math.max(0, this.pausedUntil - now),
      killed: this.killed,
    };
  }

  /**
   * Reset the daily counters at UTC midnight.
   *
   * The streak and the pause deliberately survive the rollover: whatever broke
   * the model does not care what time it is.
   */
  private rollDay(now: number): void {
    const today = startOfUtcDay(now);
    if (today === this.dayStartedAt) return;
    this.dayStartedAt = today;
    this.realisedUsd = 0;
  }
}

function startOfUtcDay(ts: number): number {
  return Math.floor(ts / 86_400_000) * 86_400_000;
}

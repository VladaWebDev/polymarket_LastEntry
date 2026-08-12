/**
 * Time abstraction.
 *
 * Every module that needs "now" or a timer takes a {@link Clock} by injection.
 * Live code gets {@link SystemClock}; backtests and unit tests get
 * {@link ManualClock}, which makes the whole pipeline deterministic and lets a
 * 24h replay run in milliseconds.
 */

export type TimerHandle = number;

export interface Clock {
  /** Current epoch time in milliseconds. */
  now(): number;
  /** Schedule `fn` after `ms`. Returns a handle usable with {@link clearTimer}. */
  setTimer(fn: () => void, ms: number): TimerHandle;
  /** Schedule `fn` every `ms`. */
  setInterval(fn: () => void, ms: number): TimerHandle;
  clearTimer(handle: TimerHandle): void;
  /** Resolves after `ms` of clock time. */
  sleep(ms: number): Promise<void>;
}

/** Wall-clock implementation backed by Node timers. */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimer(fn: () => void, ms: number): TimerHandle {
    return setTimeout(fn, ms) as unknown as TimerHandle;
  }

  setInterval(fn: () => void, ms: number): TimerHandle {
    return setInterval(fn, ms) as unknown as TimerHandle;
  }

  clearTimer(handle: TimerHandle): void {
    clearTimeout(handle as unknown as NodeJS.Timeout);
    clearInterval(handle as unknown as NodeJS.Timeout);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

interface ScheduledTask {
  readonly id: TimerHandle;
  due: number;
  readonly fn: () => void;
  /** Repeat period in ms, or 0 for a one-shot. */
  readonly every: number;
}

/**
 * Virtual clock. Time only advances when you call {@link advance} or
 * {@link setTime}; due timers fire in timestamp order during the advance.
 */
export class ManualClock implements Clock {
  private current: number;
  private nextId = 1;
  private tasks = new Map<TimerHandle, ScheduledTask>();

  constructor(startMs = 0) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  setTimer(fn: () => void, ms: number): TimerHandle {
    const id = this.nextId++;
    this.tasks.set(id, { id, due: this.current + Math.max(0, ms), fn, every: 0 });
    return id;
  }

  setInterval(fn: () => void, ms: number): TimerHandle {
    const period = Math.max(1, ms);
    const id = this.nextId++;
    this.tasks.set(id, { id, due: this.current + period, fn, every: period });
    return id;
  }

  clearTimer(handle: TimerHandle): void {
    this.tasks.delete(handle);
  }

  /**
   * Resolves immediately.
   *
   * Virtual time only moves when the driver calls {@link advance}, so a sleep
   * that waited for a timer would deadlock any code awaiting it inside a
   * replay loop (retry backoff, for example). Making it a no-op keeps backtests
   * deterministic *and* fast: a retry costs zero replay time rather than
   * silently consuming the tick budget. Use {@link advance} when a test needs
   * time to actually pass.
   */
  sleep(_ms: number): Promise<void> {
    return Promise.resolve();
  }

  /** Jump to an absolute time, firing everything due along the way. */
  setTime(ts: number): void {
    if (ts < this.current) throw new Error(`ManualClock cannot go backwards (${this.current} -> ${ts})`);
    this.advance(ts - this.current);
  }

  /** Move time forward by `ms`, running due timers in order. */
  advance(ms: number): void {
    const target = this.current + Math.max(0, ms);
    for (;;) {
      const next = this.nextDue();
      if (next === undefined || next.due > target) break;
      this.current = next.due;
      if (next.every > 0) next.due = this.current + next.every;
      else this.tasks.delete(next.id);
      next.fn();
    }
    this.current = target;
  }

  private nextDue(): ScheduledTask | undefined {
    let best: ScheduledTask | undefined;
    for (const task of this.tasks.values()) {
      if (best === undefined || task.due < best.due) best = task;
    }
    return best;
  }
}

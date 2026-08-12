import { describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../src/core/clock.js';
import { MemoryLogger } from '../src/core/logger.js';
import { Ewma, clamp, normalCdf, quantile, roundToTick, sharpe, slope, stdev, zscore } from '../src/core/math.js';
import { ObjectRing, RingBuffer, TimeWindow } from '../src/core/ringBuffer.js';

describe('math', () => {
  it('normalCdf matches known values', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normalCdf(-1.96)).toBeCloseTo(0.025, 3);
    expect(normalCdf(6)).toBeGreaterThan(0.999999);
  });

  it('normalCdf is monotonic', () => {
    let prev = 0;
    for (let z = -4; z <= 4; z += 0.25) {
      const p = normalCdf(z);
      expect(p).toBeGreaterThanOrEqual(prev);
      prev = p;
    }
  });

  it('roundToTick snaps in each direction without float dust', () => {
    expect(roundToTick(0.5234, 0.001)).toBe(0.523);
    expect(roundToTick(0.5236, 0.001)).toBe(0.524);
    expect(roundToTick(0.5236, 0.001, 'down')).toBe(0.523);
    expect(roundToTick(0.5231, 0.001, 'up')).toBe(0.524);
    expect(roundToTick(0.3, 0.1)).toBe(0.3);
  });

  it('quantile interpolates', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBeCloseTo(2.5, 9);
    expect(quantile([5], 0.9)).toBe(5);
    expect(quantile([], 0.5)).toBe(0);
  });

  it('slope recovers a linear trend', () => {
    expect(slope([0, 1, 2, 3, 4])).toBeCloseTo(1, 9);
    expect(slope([4, 3, 2, 1])).toBeCloseTo(-1, 9);
    expect(slope([2, 2, 2])).toBe(0);
  });

  it('zscore uses a variance floor', () => {
    expect(zscore(1, [1, 1, 1])).toBe(0);
    expect(Number.isFinite(zscore(2, [1, 1, 1]))).toBe(true);
  });

  it('sharpe scales by periods per year', () => {
    const returns = [0.01, 0.02, -0.005, 0.015];
    const annual = sharpe(returns, 252);
    expect(annual).toBeCloseTo((0.01 / stdev(returns)) * Math.sqrt(252), 6);
    expect(sharpe([0.01], 252)).toBe(0);
    expect(sharpe([0.01, 0.01], 252)).toBe(0); // zero variance
  });

  it('ewma converges to a constant series', () => {
    const ewma = new Ewma(5);
    for (let i = 0; i < 200; i++) ewma.update(10);
    expect(ewma.get()).toBeCloseTo(10, 6);
    expect(ewma.stdev()).toBeLessThan(1e-6);
  });

  it('ewma ignores non-finite input', () => {
    const ewma = new Ewma(5);
    ewma.update(3);
    ewma.update(Number.NaN);
    expect(ewma.get()).toBe(3);
  });

  it('clamp bounds both ends', () => {
    expect(clamp(5, 0, 1)).toBe(1);
    expect(clamp(-5, 0, 1)).toBe(0);
    expect(clamp(0.5, 0, 1)).toBe(0.5);
  });
});

describe('RingBuffer', () => {
  it('wraps and keeps a rolling mean', () => {
    const ring = new RingBuffer(3);
    ring.push(1);
    ring.push(2);
    ring.push(3);
    expect(ring.mean()).toBeCloseTo(2, 9);
    ring.push(4);
    expect(ring.length).toBe(3);
    expect(ring.toArray()).toEqual([2, 3, 4]);
    expect(ring.mean()).toBeCloseTo(3, 9);
  });

  it('indexes oldest-first with negative access', () => {
    const ring = new RingBuffer(4);
    for (const v of [10, 20, 30, 40, 50]) ring.push(v);
    expect(ring.at(0)).toBe(20);
    expect(ring.at(-1)).toBe(50);
    expect(ring.at(-2)).toBe(40);
    expect(ring.at(99)).toBeUndefined();
    expect(ring.min()).toBe(20);
    expect(ring.max()).toBe(50);
  });

  it('rejects a non-positive capacity', () => {
    expect(() => new RingBuffer(0)).toThrow();
  });
});

describe('ObjectRing and TimeWindow', () => {
  it('ObjectRing keeps the newest N', () => {
    const ring = new ObjectRing<number>(2);
    ring.push(1);
    ring.push(2);
    ring.push(3);
    expect(ring.toArray()).toEqual([2, 3]);
  });

  it('TimeWindow drops items outside the window', () => {
    const win = new TimeWindow<{ ts: number }>(1_000);
    win.push({ ts: 0 });
    win.push({ ts: 500 });
    expect(win.length).toBe(2);
    // Pushing at 1_600 moves the cutoff to 600, evicting both earlier items.
    win.push({ ts: 1_600 });
    expect(win.length).toBe(1);
    win.trim(3_000);
    expect(win.length).toBe(0);
  });
});

describe('ManualClock', () => {
  it('fires timers in order while advancing', () => {
    const clock = new ManualClock(1_000);
    const order: string[] = [];
    clock.setTimer(() => order.push('b'), 200);
    clock.setTimer(() => order.push('a'), 100);
    clock.advance(150);
    expect(order).toEqual(['a']);
    expect(clock.now()).toBe(1_150);
    clock.advance(100);
    expect(order).toEqual(['a', 'b']);
  });

  it('repeats intervals and honours clearTimer', () => {
    const clock = new ManualClock(0);
    let count = 0;
    const handle = clock.setInterval(() => count++, 100);
    clock.advance(350);
    expect(count).toBe(3);
    clock.clearTimer(handle);
    clock.advance(1_000);
    expect(count).toBe(3);
  });

  it('refuses to travel backwards', () => {
    const clock = new ManualClock(100);
    expect(() => clock.setTime(50)).toThrow();
  });
});


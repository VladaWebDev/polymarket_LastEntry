/**
 * Fixed-capacity circular buffers.
 *
 * The feature engine keeps several rolling windows per market; allocating a new
 * array on every tick would dominate the CPU profile, so windows are backed by
 * a preallocated Float64Array.
 */

/** Ring of numbers with O(1) push and O(n) snapshot. */
export class RingBuffer {
  private readonly buf: Float64Array;
  private head = 0;
  private count = 0;
  private sum = 0;

  constructor(readonly capacity: number) {
    if (capacity <= 0) throw new Error('RingBuffer capacity must be positive');
    this.buf = new Float64Array(capacity);
  }

  push(x: number): void {
    if (!Number.isFinite(x)) return;
    if (this.count === this.capacity) {
      this.sum -= this.buf[this.head] as number;
    } else {
      this.count++;
    }
    this.buf[this.head] = x;
    this.sum += x;
    this.head = (this.head + 1) % this.capacity;
  }

  get length(): number {
    return this.count;
  }

  get full(): boolean {
    return this.count === this.capacity;
  }

  /** Rolling mean without copying. */
  mean(): number {
    return this.count === 0 ? 0 : this.sum / this.count;
  }

  total(): number {
    return this.sum;
  }

  /** Oldest-first index access; `at(-1)` is the most recent value. */
  at(i: number): number | undefined {
    if (this.count === 0) return undefined;
    const idx = i < 0 ? this.count + i : i;
    if (idx < 0 || idx >= this.count) return undefined;
    const start = (this.head - this.count + this.capacity) % this.capacity;
    return this.buf[(start + idx) % this.capacity];
  }

  last(): number | undefined {
    return this.at(-1);
  }

  first(): number | undefined {
    return this.at(0);
  }

  /** Oldest-first copy. Allocates — use only where you need the whole window. */
  toArray(): number[] {
    const out = new Array<number>(this.count);
    const start = (this.head - this.count + this.capacity) % this.capacity;
    for (let i = 0; i < this.count; i++) out[i] = this.buf[(start + i) % this.capacity] as number;
    return out;
  }

  min(): number {
    let m = Infinity;
    for (let i = 0; i < this.count; i++) m = Math.min(m, this.at(i) as number);
    return this.count === 0 ? 0 : m;
  }

  max(): number {
    let m = -Infinity;
    for (let i = 0; i < this.count; i++) m = Math.max(m, this.at(i) as number);
    return this.count === 0 ? 0 : m;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.sum = 0;
  }
}

/** Ring of arbitrary objects — used for recent trades and recent fills. */
export class ObjectRing<T> {
  private readonly buf: (T | undefined)[];
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    if (capacity <= 0) throw new Error('ObjectRing capacity must be positive');
    this.buf = new Array<T | undefined>(capacity);
  }

  push(x: T): void {
    this.buf[this.head] = x;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
  }

  get length(): number {
    return this.count;
  }

  at(i: number): T | undefined {
    if (this.count === 0) return undefined;
    const idx = i < 0 ? this.count + i : i;
    if (idx < 0 || idx >= this.count) return undefined;
    const start = (this.head - this.count + this.capacity) % this.capacity;
    return this.buf[(start + idx) % this.capacity];
  }

  /** Oldest-first copy. */
  toArray(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.count; i++) {
      const v = this.at(i);
      if (v !== undefined) out.push(v);
    }
    return out;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.buf.fill(undefined);
  }
}

/**
 * Time-windowed ring: keeps items whose timestamp is within `windowMs` of the
 * newest item. Capacity is still bounded so a burst cannot exhaust memory.
 */
export class TimeWindow<T extends { ts: number }> {
  private items: T[] = [];

  constructor(
    private readonly windowMs: number,
    private readonly maxItems = 20_000,
  ) {}

  push(item: T): void {
    this.items.push(item);
    this.trim(item.ts);
  }

  /** Drop items older than `now - windowMs`. Call on a timer when idle. */
  trim(now: number): void {
    const cutoff = now - this.windowMs;
    let i = 0;
    while (i < this.items.length && (this.items[i] as T).ts < cutoff) i++;
    if (i > 0) this.items = this.items.slice(i);
    if (this.items.length > this.maxItems) this.items = this.items.slice(this.items.length - this.maxItems);
  }

  get length(): number {
    return this.items.length;
  }

  values(): readonly T[] {
    return this.items;
  }

  last(): T | undefined {
    return this.items[this.items.length - 1];
  }

  clear(): void {
    this.items = [];
  }
}

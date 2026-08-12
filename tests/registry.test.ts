import { describe, expect, it } from 'vitest';

import { MarketRegistry } from '../src/data/marketRegistry.js';
import { StrikeBackfiller } from '../src/data/strikeBackfiller.js';
import { ManualClock } from '../src/core/clock.js';
import type { BinaryMarket, MarketBook } from '../src/core/types.js';


describe('mid-window join', () => {
  const market = (id: string, openTime: number): BinaryMarket => ({
    id,
    slug: `btc-updown-5m-${openTime / 1000}`,
    yesTokenId: `${id}-y`,
    noTokenId: `${id}-n`,
    openTime,
    closeTime: openTime + 300_000,
    strike: null,
  });

  it('never adopts the current price as the strike for a window opened before startup', () => {
    const registry = new MarketRegistry();
    const open = 1_000_000;
    registry.upsert(market('m', open));
    // First observation lands 100s into the window.
    registry.observeReferencePrice(open + 100_000, 64_000);
    const record = registry.get('m')!;
    expect(record.strike).toBeNull();
    expect(record.strikeSource).toBe('pending');
    expect(registry.tradable(open + 100_000)).toHaveLength(0);
  });

  it('becomes tradable once the strike is recovered from history', () => {
    const registry = new MarketRegistry();
    const open = 1_000_000;
    const m = registry.upsert(market('m', open));
    registry.observeReferencePrice(open + 100_000, 64_000);
    expect(registry.pendingStrike(open + 100_000).map((r) => r.market.id)).toEqual(['m']);

    // The real open price, not the price we happened to see first.
    expect(registry.adoptHistoricalStrike('m', 64_500, open + 100_000)).toBe(true);
    expect(m.strike).toBe(64_500);
    expect(m.strikeSource).toBe('historical');

    // Book must be current: a stale one is no longer a tradable price.
    m.book = { marketId: 'm', ts: open + 100_000, yes: { bids: [], asks: [] }, no: { bids: [], asks: [] } };
    expect(registry.tradable(open + 100_000).map((r) => r.market.id)).toEqual(['m']);
  });

  it('refuses to join once the settlement averaging window has started', () => {
    const registry = new MarketRegistry(undefined, { minJoinSec: 45 });
    const open = 1_000_000;
    registry.upsert(market('m', open));
    const late = open + 300_000 - 20_000; // 20s left, inside the 30s average
    registry.observeReferencePrice(late, 64_000);
    expect(registry.get('m')!.strikeSource).toBe('late');
    expect(registry.pendingStrike(late)).toHaveLength(0);
    expect(registry.adoptHistoricalStrike('m', 64_500, late)).toBe(false);
    expect(registry.get('m')!.strike).toBeNull();
  });

  it('an observed strike always wins over a slow backfill', () => {
    const registry = new MarketRegistry();
    const open = 1_000_000;
    registry.observeReferencePrice(open - 1, 63_000); // latch firstObservationTs early
    registry.upsert(market('m', open));
    registry.observeReferencePrice(open, 64_500);
    expect(registry.get('m')!.strikeSource).toBe('observed');
    expect(registry.adoptHistoricalStrike('m', 1, open + 1000)).toBe(false);
    expect(registry.get('m')!.strike).toBe(64_500);
  });
});

describe('StrikeBackfiller', () => {
  const open = 1_000_000;
  const market = (id: string): BinaryMarket => ({
    id,
    slug: `btc-updown-5m-${id}`,
    yesTokenId: `${id}-y`,
    noTokenId: `${id}-n`,
    openTime: open,
    closeTime: open + 300_000,
    strike: null,
  });

  const pendingRegistry = (): MarketRegistry => {
    const registry = new MarketRegistry();
    registry.upsert(market('m'));
    registry.observeReferencePrice(open + 100_000, 64_000);
    return registry;
  };

  it('recovers the strike and asks for it at the window open, not now', async () => {
    const registry = pendingRegistry();
    const asked: number[] = [];
    const clock = new ManualClock(open + 100_000);
    const backfiller = new StrikeBackfiller({
      registry,
      clock,
      resolveStrikeAt: async (ts) => {
        asked.push(ts);
        return 64_500;
      },
    });

    await backfiller.run();
    expect(asked).toEqual([open]);
    expect(registry.get('m')!.strike).toBe(64_500);
  });

  it('issues one request per market even when ticked repeatedly', async () => {
    const registry = pendingRegistry();
    let calls = 0;
    const backfiller = new StrikeBackfiller({
      registry,
      clock: new ManualClock(open + 100_000),
      resolveStrikeAt: async () => {
        calls++;
        return 64_500;
      },
    });

    await Promise.all([backfiller.run(), backfiller.run(), backfiller.run()]);
    await backfiller.run();
    expect(calls).toBe(1);
  });

  it('retries a failing resolver but gives up rather than hammering the API', async () => {
    const registry = pendingRegistry();
    let calls = 0;
    const backfiller = new StrikeBackfiller({
      registry,
      clock: new ManualClock(open + 100_000),
      maxAttempts: 3,
      resolveStrikeAt: async () => {
        calls++;
        return null;
      },
    });

    for (let i = 0; i < 10; i++) await backfiller.run();
    expect(calls).toBe(3);
    expect(registry.get('m')!.strike).toBeNull();
  });

  it('drops a strike that arrives after the join window has closed', async () => {
    const registry = pendingRegistry();
    const clock = new ManualClock(open + 100_000);
    const backfiller = new StrikeBackfiller({
      registry,
      clock,
      resolveStrikeAt: async () => {
        // The fetch takes so long that the averaging window has started.
        clock.advance(200_000);
        return 64_500;
      },
    });

    await backfiller.run();
    expect(registry.get('m')!.strike).toBeNull();
    expect(registry.get('m')!.strikeSource).toBe('late');
  });

  it('does nothing when no market is waiting', async () => {
    const registry = new MarketRegistry();
    let calls = 0;
    const backfiller = new StrikeBackfiller({
      registry,
      clock: new ManualClock(open),
      resolveStrikeAt: async () => {
        calls++;
        return 1;
      },
    });
    await backfiller.run();
    expect(calls).toBe(0);
  });
});

describe('stale books', () => {
  const open = 1_000_000;
  const mk = (): BinaryMarket => ({
    id: 'm', slug: 's', yesTokenId: 'y', noTokenId: 'n',
    openTime: open, closeTime: open + 300_000, strike: null,
  });
  const bookAt = (ts: number): MarketBook => ({
    marketId: 'm', ts,
    yes: { bids: [{ price: 0.5, size: 10 }], asks: [{ price: 0.51, size: 10 }] },
    no: { bids: [{ price: 0.49, size: 10 }], asks: [{ price: 0.5, size: 10 }] },
  });

  const ready = (maxBookAgeMs = 10_000) => {
    const registry = new MarketRegistry(undefined, { maxBookAgeMs });
    registry.upsert(mk());
    registry.observeReferencePrice(open, 64_000);
    return registry;
  };

  it('trades against a fresh book', () => {
    const registry = ready();
    registry.updateBook(bookAt(open + 1_000));
    expect(registry.tradable(open + 2_000)).toHaveLength(1);
  });

  it('refuses to trade against a book that has stopped updating', () => {
    // The venue quotes 0.50/0.51 on a window before it opens. Served for six
    // minutes it reads as a confident 50.5%, not as a fault — so age, not
    // plausibility, has to be the test.
    const registry = ready(10_000);
    registry.updateBook(bookAt(open + 1_000));
    expect(registry.tradable(open + 60_000)).toHaveLength(0);
  });

  it('becomes tradable again as soon as the book refreshes', () => {
    const registry = ready(10_000);
    registry.updateBook(bookAt(open + 1_000));
    expect(registry.tradable(open + 60_000)).toHaveLength(0);
    registry.updateBook(bookAt(open + 60_000));
    expect(registry.tradable(open + 60_500)).toHaveLength(1);
  });
});

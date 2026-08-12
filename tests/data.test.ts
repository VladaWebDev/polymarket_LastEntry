import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/core/clock.js';
import { DEFAULT_BINANCE, DEFAULT_POLYMARKET } from '../src/config/venues.js';
import type { MarketEvent } from '../src/core/types.js';
import { BinanceFeed, type MinimalSocket } from '../src/data/binance/binanceFeed.js';
import {
  GammaMarketDiscovery,
  PolymarketFeed,
  parseStrike,
  parseTokenIds,
  toLevels,
} from '../src/data/polymarket/polymarketFeed.js';
import { MarketRegistry } from '../src/data/marketRegistry.js';
import { Backoff } from '../src/data/types.js';
import { ReplayFeed, TapeRecorder, loadTape, teeToTape } from '../src/data/tape.js';

class FakeSocket implements MinimalSocket {
  handlers = new Map<string, (arg?: unknown) => void>();
  sent: string[] = [];
  closed = false;
  on(event: string, handler: (arg?: unknown) => void): void {
    this.handlers.set(event, handler);
  }
  close(): void {
    this.closed = true;
    this.handlers.get('close')?.();
  }
  send(data: string): void {
    this.sent.push(data);
  }
  fire(event: string, arg?: unknown): void {
    this.handlers.get(event)?.(arg);
  }
}

describe('Backoff', () => {
  it('grows and resets', () => {
    const backoff = new Backoff(100, 1_000, () => 1);
    const first = backoff.next();
    const second = backoff.next();
    expect(second).toBeGreaterThanOrEqual(first);
    expect(backoff.next()).toBeLessThanOrEqual(1_000);
    backoff.reset();
    expect(backoff.attempts).toBe(0);
  });
});

describe('BinanceFeed', () => {
  const build = () => {
    const clock = new ManualClock(1_000);
    const socket = new FakeSocket();
    const feed = new BinanceFeed({
      config: DEFAULT_BINANCE,
      clock,
      socketFactory: () => socket,
    });
    const events: MarketEvent[] = [];
    feed.onEvent((e) => events.push(e));
    return { clock, socket, feed, events };
  };

  it('builds a combined stream url', () => {
    const { feed } = build();
    expect(feed.streamUrl()).toContain('btcusdt@aggTrade');
    expect(feed.streamUrl()).toContain('btcusdt@depth20@100ms');
  });

  it('parses an aggTrade frame', () => {
    const { feed, events } = build();
    feed.handleMessage(JSON.stringify({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', T: 5, p: '100.5', q: '2', m: true } }));
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe('trade');
    if (event.type === 'trade') {
      expect(event.trade.price).toBe(100.5);
      expect(event.trade.buyerIsMaker).toBe(true);
    }
  });

  it('parses a depth frame and drops zero-size levels', () => {
    const { feed, events } = build();
    feed.handleMessage(
      JSON.stringify({ data: { bids: [['99', '1'], ['98', '0']], asks: [['101', '2']] } }),
    );
    const event = events[0]!;
    expect(event.type).toBe('book');
    if (event.type === 'book') {
      expect(event.book.bids).toHaveLength(1);
      expect(event.book.asks[0]!.price).toBe(101);
    }
  });

  it('survives malformed json and counts the error', () => {
    const { feed, events } = build();
    feed.handleMessage('not json');
    expect(events).toHaveLength(0);
    expect(feed.health().errors).toBe(1);
  });

  it('reports staleness against the clock', () => {
    const { feed, socket, clock } = build();
    void feed.start();
    socket.fire('open');
    expect(feed.health().connected).toBe(true);
    clock.advance(DEFAULT_BINANCE.stalenessMs + 1_000);
    expect(feed.health().stale).toBe(true);
  });

  it('emits a derivatives event from the REST poll', async () => {
    const clock = new ManualClock(1_000);
    const socket = new FakeSocket();
    const feed = new BinanceFeed({
      config: DEFAULT_BINANCE,
      clock,
      socketFactory: () => socket,
      fetchFn: async (url: string) => ({
        ok: true,
        status: 200,
        text: async () =>
          url.includes('premiumIndex')
            ? JSON.stringify({ lastFundingRate: '0.0001' })
            : JSON.stringify({ openInterest: '12345' }),
      }),
    });
    const events: MarketEvent[] = [];
    feed.onEvent((e) => events.push(e));
    await feed.pollDerivatives();
    const event = events[0]!;
    expect(event.type).toBe('derivatives');
    if (event.type === 'derivatives') {
      expect(event.ctx.fundingRate).toBeCloseTo(0.0001, 9);
      expect(event.ctx.openInterest).toBe(12345);
    }
  });
});

describe('Polymarket parsing', () => {
  it('parses stringified token ids', () => {
    expect(parseTokenIds('["a","b"]')).toEqual(['a', 'b']);
    expect(parseTokenIds(['a', 'b'])).toEqual(['a', 'b']);
    expect(parseTokenIds('garbage')).toEqual([]);
  });

  it('sorts and filters book levels', () => {
    const bids = toLevels(
      [
        { price: '0.4', size: '10' },
        { price: '0.5', size: '5' },
        { price: '0.6', size: '0' },
        { price: '1.5', size: '5' },
      ],
      'desc',
    );
    expect(bids.map((l) => l.price)).toEqual([0.5, 0.4]);
  });

  it('extracts a strike when the venue publishes one', () => {
    expect(parseStrike({ strikePrice: 100_000 })).toBe(100_000);
    expect(parseStrike({ question: 'Will BTC be above $102,500.50 at noon?' })).toBeCloseTo(102_500.5, 6);
    expect(parseStrike({ question: 'Will BTC be up?' })).toBeNull();
  });

  it('maps a gamma row into a BinaryMarket', () => {
    const clock = new ManualClock(0);
    const discovery = new GammaMarketDiscovery(DEFAULT_POLYMARKET, clock, async () => ({
      ok: true,
      status: 200,
      text: async () => '[]',
    }));
    const market = discovery.parseMarket({
      conditionId: '0xabc',
      slug: 'bitcoin-up-or-down-1',
      question: 'Will BTC be up?',
      clobTokenIds: '["tok-yes","tok-no"]',
      outcomes: '["Up","Down"]',
      startDate: '2026-01-01T00:00:00Z',
      endDate: '2026-01-01T00:05:00Z',
    });
    expect(market?.yesTokenId).toBe('tok-yes');
    expect(market?.noTokenId).toBe('tok-no');
    expect(market?.closeTime).toBe(Date.parse('2026-01-01T00:05:00Z'));
    expect(market?.strike).toBeNull();
  });

  it('flips the legs when the venue lists Down first', () => {
    const clock = new ManualClock(0);
    const discovery = new GammaMarketDiscovery(DEFAULT_POLYMARKET, clock, async () => ({
      ok: true,
      status: 200,
      text: async () => '[]',
    }));
    const market = discovery.parseMarket({
      conditionId: '0xabc',
      clobTokenIds: '["tok-down","tok-up"]',
      outcomes: '["Down","Up"]',
      endDate: '2026-01-01T00:05:00Z',
    });
    expect(market?.yesTokenId).toBe('tok-up');
  });

  it('rejects a row with no token ids', () => {
    const clock = new ManualClock(0);
    const discovery = new GammaMarketDiscovery(DEFAULT_POLYMARKET, clock, async () => ({
      ok: true,
      status: 200,
      text: async () => '[]',
    }));
    expect(discovery.parseMarket({ endDate: '2026-01-01T00:05:00Z' })).toBeNull();
  });

  it('routes websocket book updates to the right market leg', async () => {
    const clock = new ManualClock(Date.parse('2026-01-01T00:00:00Z'));
    const socket = new FakeSocket();
    const market = {
      id: 'm1',
      slug: 's',
      question: 'q',
      yesTokenId: 'tok-yes',
      noTokenId: 'tok-no',
      openTime: clock.now(),
      closeTime: clock.now() + 300_000,
      strike: null,
      tickSize: 0.001,
      minOrderUsd: 1,
    };
    const feed = new PolymarketFeed({
      config: DEFAULT_POLYMARKET,
      clock,
      socketFactory: () => socket,
      discovery: { activeMarkets: async () => [market] },
    });
    const events: MarketEvent[] = [];
    feed.onEvent((e) => events.push(e));
    await feed.refreshMarkets();
    expect(events.some((e) => e.type === 'pmMarket')).toBe(true);

    feed.handleMessage(
      JSON.stringify([
        { asset_id: 'tok-yes', bids: [{ price: '0.5', size: '100' }], asks: [{ price: '0.52', size: '100' }] },
        { asset_id: 'tok-no', bids: [{ price: '0.47', size: '100' }], asks: [{ price: '0.49', size: '100' }] },
      ]),
    );
    const bookEvent = events.find((e) => e.type === 'pmBook');
    expect(bookEvent).toBeDefined();
    if (bookEvent?.type === 'pmBook') {
      expect(bookEvent.book.yes.bids[0]!.price).toBe(0.5);
      expect(bookEvent.book.no.asks[0]!.price).toBe(0.49);
    }
    await feed.stop();
  });
});

describe('PolymarketFeed cold-book backfill', () => {
  it('fetches a book over REST for a market the websocket never pushed', async () => {
    const clock = new ManualClock(Date.parse('2026-01-01T00:00:00Z'));
    const socket = new FakeSocket();
    const mk = (id: string) => ({
      id,
      slug: id,
      question: 'q',
      yesTokenId: `${id}-y`,
      noTokenId: `${id}-n`,
      openTime: clock.now(),
      closeTime: clock.now() + 300_000,
      strike: null,
      tickSize: 0.01,
      minOrderShares: 5,
    });
    const fetched: string[] = [];
    const feed = new PolymarketFeed({
      config: DEFAULT_POLYMARKET,
      clock,
      socketFactory: () => socket,
      discovery: { activeMarkets: async () => [mk('warm'), mk('cold')] },
      fetchFn: async (url: string) => {
        fetched.push(url);
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ bids: [{ price: '0.5', size: '100' }], asks: [{ price: '0.51', size: '100' }] }),
        };
      },
    });
    const events: MarketEvent[] = [];
    feed.onEvent((e) => events.push(e));
    await feed.refreshMarkets();

    // The websocket delivers a book for one market only — the connection looks
    // perfectly healthy while the other market has nothing at all.
    socket.fire('open');
    feed.handleMessage(
      JSON.stringify([
        { asset_id: 'warm-y', bids: [{ price: '0.5', size: '10' }], asks: [{ price: '0.52', size: '10' }] },
        { asset_id: 'warm-n', bids: [{ price: '0.48', size: '10' }], asks: [{ price: '0.5', size: '10' }] },
      ]),
    );
    expect(feed.health().stale).toBe(false);

    // Backfilling only the cold market must not refetch the warm one.
    await feed.pollBooks([mk('cold')]);
    expect(fetched.every((u) => u.includes('cold'))).toBe(true);
    expect(events.filter((e) => e.type === 'pmBook').some((e) => e.type === 'pmBook' && e.book.marketId === 'cold')).toBe(true);
    await feed.stop();
  });
});

describe('MarketRegistry', () => {
  const market = (id: string, openTime: number) => ({
    id,
    slug: id,
    question: 'q',
    yesTokenId: `${id}-y`,
    noTokenId: `${id}-n`,
    openTime,
    closeTime: openTime + 300_000,
    strike: null,
    tickSize: 0.001,
    minOrderUsd: 1,
  });

  it('does not trade a market whose window opened before we started watching', () => {
    const registry = new MarketRegistry();
    // First price arrives at t=5000, but the window opened at t=1000.
    registry.upsert(market('m1', 1_000));
    registry.observeReferencePrice(5_000, 100_000);
    // Adopting 100_000 as the strike would invent a large fake edge: it is the
    // price *now*, not the price at the open. The real strike is recoverable
    // from the settlement stream's history, so the market waits for it rather
    // than being abandoned — but it must not trade in the meantime.
    expect(registry.get('m1')?.strike).toBeNull();
    expect(registry.get('m1')?.strikeSource).toBe('pending');
    expect(registry.tradable(6_000)).toHaveLength(0);
  });

  it('accepts the next window once it has been watched from the open', () => {
    const registry = new MarketRegistry();
    registry.observeReferencePrice(5_000, 100_000); // start watching
    registry.upsert(market('m2', 10_000)); // window opens later
    registry.observeReferencePrice(10_500, 100_400);
    expect(registry.get('m2')?.strike).toBe(100_400);
    expect(registry.get('m2')?.strikeSource).toBe('observed');
  });

  it('latches the opening spot once, from the first print after the open', () => {
    const registry = new MarketRegistry();
    registry.upsert(market('m1', 1_000));
    registry.observeSpotPrice(500, 99_000); // before open: not the open
    expect(registry.get('m1')?.openSpot).toBeNull();
    registry.observeSpotPrice(1_500, 100_000);
    expect(registry.get('m1')?.openSpot).toBe(100_000);
    registry.observeSpotPrice(2_000, 101_000);
    expect(registry.get('m1')?.openSpot).toBe(100_000); // write-once
  });

  it('leaves the opening spot null when the window opened before we started', () => {
    const registry = new MarketRegistry();
    registry.upsert(market('m1', 1_000));
    // Same trap as the strike: 100_000 is the price *now*, and adopting it
    // would report a $0 move on a window that has already travelled.
    registry.observeSpotPrice(5_000, 100_000);
    expect(registry.get('m1')?.openSpot).toBeNull();
  });

  it('adopts the first reference price after the candle opens', () => {
    const registry = new MarketRegistry();
    registry.upsert(market('m1', 1_000));
    // Watching from before the window opens is the normal, clean case.
    registry.observeReferencePrice(500, 99_000); // before open: ignored
    expect(registry.get('m1')?.strike).toBeNull();
    registry.observeReferencePrice(1_500, 100_000);
    expect(registry.get('m1')?.strike).toBe(100_000);
    expect(registry.get('m1')?.strikeSource).toBe('observed');
    registry.observeReferencePrice(2_000, 101_000);
    expect(registry.get('m1')?.strike).toBe(100_000); // write-once
  });

  it('prefers a venue-published strike', () => {
    const registry = new MarketRegistry();
    registry.upsert({ ...market('m1', 0), strike: 98_000 });
    registry.observeReferencePrice(10, 100_000);
    expect(registry.get('m1')?.strike).toBe(98_000);
    expect(registry.get('m1')?.strikeSource).toBe('venue');
  });

  it('lists only tradable markets', () => {
    const registry = new MarketRegistry();
    // Watch from before the window opens so the strike is establishable.
    registry.observeReferencePrice(0, 100_000);
    registry.upsert(market('m1', 0));
    expect(registry.tradable(1_000)).toHaveLength(0); // no strike, no book
    registry.observeReferencePrice(1, 100_000);
    registry.updateBook({
      ts: 1,
      marketId: 'm1',
      yes: { ts: 1, bids: [], asks: [] },
      no: { ts: 1, bids: [], asks: [] },
    });
    expect(registry.tradable(1_000)).toHaveLength(1);
    registry.markResolved('m1', 'YES');
    expect(registry.tradable(1_000)).toHaveLength(0);
  });

  it('prunes markets past the grace period', () => {
    const registry = new MarketRegistry();
    registry.upsert(market('m1', 0));
    registry.prune(300_000 + 200_000);
    expect(registry.all()).toHaveLength(0);
  });
});

describe('tape', () => {
  it('records and replays events in order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tape-'));
    const path = join(dir, 'nested', 'session.jsonl');
    try {
      const recorder = new TapeRecorder(path, 2);
      const events: MarketEvent[] = [
        { type: 'tick', ts: 1 },
        { type: 'tick', ts: 2 },
        { type: 'tick', ts: 3 },
      ];
      for (const event of events) recorder.record(event);
      recorder.close();
      expect(recorder.count).toBe(3);

      const loaded = await loadTape(path);
      expect(loaded.map((e) => e.ts)).toEqual([1, 2, 3]);

      const clock = new ManualClock(0);
      const feed = new ReplayFeed(loaded, clock);
      const seen: number[] = [];
      feed.onEvent((e) => seen.push(e.ts));
      feed.run();
      expect(seen).toEqual([1, 2, 3]);
      expect(clock.now()).toBe(3);
      expect(feed.remaining).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('teeToTape writes every event through', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tape-'));
    const path = join(dir, 'tee.jsonl');
    try {
      const recorder = new TapeRecorder(path, 100);
      let handler: ((e: MarketEvent) => void) | null = null;
      const base = {
        name: 'x',
        start: async () => {},
        stop: async () => {},
        health: () => ({ name: 'x', connected: true, lastMessageAt: 0, reconnects: 0, errors: 0, stale: false }),
        onEvent: (h: (e: MarketEvent) => void) => {
          handler = h;
        },
      };
      const teed = teeToTape(base, recorder);
      const seen: MarketEvent[] = [];
      teed.onEvent((e) => seen.push(e));
      handler?.({ type: 'tick', ts: 42 });
      await teed.stop();
      expect(seen).toHaveLength(1);
      expect((await loadTape(path)).map((e) => e.ts)).toEqual([42]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loadTape rejects a missing file', async () => {
    await expect(loadTape('/definitely/not/here.jsonl')).rejects.toThrow(/not found/);
  });
});

describe('GammaMarketDiscovery', () => {
  const eventPayload = (slug: string, endIso: string) => [
    {
      slug,
      markets: [
        {
          conditionId: '0xabc',
          slug,
          question: 'Bitcoin Up or Down',
          clobTokenIds: '["tok-yes","tok-no"]',
          outcomes: '["Up","Down"]',
          eventStartTime: '2026-08-08T10:15:00Z',
          endDate: endIso,
          orderPriceMinTickSize: 0.01,
          orderMinSize: 5,
        },
      ],
    },
  ];

  const build = (payload: unknown, now: number) => {
    const clock = new ManualClock(now);
    const seen: string[] = [];
    const discovery = new GammaMarketDiscovery(DEFAULT_POLYMARKET, clock, async (url: string) => {
      seen.push(url);
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    });
    return { discovery, seen };
  };

  it('addresses the current bucket by exact slug, not a search', async () => {
    // 10:16:00Z falls in the 10:15 bucket -> epoch 1786184100.
    const { discovery, seen } = build([], Date.parse('2026-08-08T10:16:00Z'));
    await discovery.activeMarkets();
    // /markets silently ignores slug_contains (returns unrelated markets), and
    // a slug_contains search on /events returns the newest-*created* windows,
    // which the venue publishes ~24h ahead of when they trade.
    expect(seen[0]).toContain('/events?');
    expect(seen[0]).not.toContain('/markets?');
    expect(seen[0]).not.toContain('slug_contains');
    expect(seen[0]).toContain('slug=btc-updown-5m-1786184100');
    // …plus the configured lookahead bucket.
    expect(seen[0]).toContain('slug=btc-updown-5m-1786184400');
  });

  it('rejects a market whose window is not one bucket long', async () => {
    // endDate a day after the start: the date fields are not what we assume,
    // and trading it would put a 24h horizon into a 5-minute model.
    const { discovery } = build(
      eventPayload('btc-updown-5m-1786184100', '2026-08-09T10:20:00Z'),
      Date.parse('2026-08-08T10:16:00Z'),
    );
    expect(await discovery.activeMarkets()).toHaveLength(0);
  });

  it('extracts the nested market from an event', async () => {
    const { discovery } = build(
      eventPayload('btc-updown-5m-1786184100', '2026-08-08T10:20:00Z'),
      Date.parse('2026-08-08T10:16:00Z'),
    );
    const markets = await discovery.activeMarkets();
    expect(markets).toHaveLength(1);
    expect(markets[0]!.yesTokenId).toBe('tok-yes');
    expect(markets[0]!.tickSize).toBe(0.01);
    expect(markets[0]!.minOrderShares).toBe(5);
    // openTime must come from eventStartTime, not the creation date.
    expect(markets[0]!.openTime).toBe(Date.parse('2026-08-08T10:15:00Z'));
  });

  it('rejects events from another series even if the API returns them', async () => {
    const { discovery } = build(
      eventPayload('eth-updown-5m-1786184100', '2026-08-08T10:20:00Z'),
      Date.parse('2026-08-08T10:16:00Z'),
    );
    expect(await discovery.activeMarkets()).toHaveLength(0);
  });

  it('drops markets that have already closed', async () => {
    const { discovery } = build(
      eventPayload('btc-updown-5m-1786184100', '2026-08-08T10:20:00Z'),
      Date.parse('2026-08-08T11:00:00Z'),
    );
    expect(await discovery.activeMarkets()).toHaveLength(0);
  });
});

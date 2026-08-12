import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/core/clock.js';
import { DEFAULT_PAPER_FILL, DEFAULT_POLYMARKET } from '../src/config/venues.js';
import type { Fill, MarketBook, OrderRequest } from '../src/core/types.js';
import { PaperGateway } from '../src/execution/paperGateway.js';
import { orderTypeFor } from '../src/execution/clobGateway.js';


const mkBook = (yesBid: number, yesAsk: number, noBid: number, noAsk: number, size = 500): MarketBook => ({
  ts: 0,
  marketId: 'm1',
  yes: {
    ts: 0,
    bids: [
      { price: yesBid, size },
      { price: yesBid - 0.01, size },
    ],
    asks: [
      { price: yesAsk, size },
      { price: yesAsk + 0.01, size },
    ],
  },
  no: {
    ts: 0,
    bids: [{ price: noBid, size }],
    asks: [{ price: noAsk, size }],
  },
});


describe('PaperGateway', () => {
  const build = () => {
    const clock = new ManualClock(1_000);
    const gateway = new PaperGateway({
      clock,
      execution: DEFAULT_PAPER_FILL,
      polymarket: DEFAULT_POLYMARKET,
      rng: () => 0.5,
    });
    const fills: Fill[] = [];
    gateway.onFill((f) => fills.push(f));
    gateway.onBook(mkBook(0.5, 0.52, 0.48, 0.5));
    return { clock, gateway, fills };
  };

  const request = (over: Partial<OrderRequest> = {}): OrderRequest => ({
    clientId: 'c1',
    marketId: 'm1',
    outcome: 'YES',
    side: 'BUY',
    price: 0.52,
    qty: 100,
    crossing: true,
    tag: 'alpha',
    ...over,
  });

  it('fills a crossing order against the book', async () => {
    const { gateway, fills } = build();
    const result = await gateway.place(request());
    expect(result.ok).toBe(true);
    expect(fills).toHaveLength(1);
    expect(fills[0]!.price).toBeCloseTo(0.52, 9);
    expect(fills[0]!.liquidity).toBe('TAKER');
  });

  it('a FAK crossing order does not rest its remainder', async () => {
    const { gateway, fills } = build();
    // Ask side holds 500 + 500; ask for 2000 at a price that clears both levels.
    const result = await gateway.place(request({ qty: 2_000, price: 0.55, tag: 'alpha' }));
    expect(result.ok).toBe(true);
    expect(fills.reduce((a, f) => a + f.qty, 0)).toBe(1_000);
    // The unfilled 1000 is cancelled, never silently converted to a maker order.
    expect(gateway.restingCount()).toBe(0);
  });

  it('an FOK arbitrage leg is all-or-nothing', async () => {
    const { gateway, fills } = build();
    const partial = await gateway.place(request({ qty: 2_000, price: 0.55, tag: 'arb' }));
    expect(partial.ok).toBe(false);
    expect(partial.error).toContain('FOK');
    expect(fills).toHaveLength(0);

    const full = await gateway.place(request({ qty: 400, price: 0.55, tag: 'arb' }));
    expect(full.ok).toBe(true);
    expect(fills.reduce((a, f) => a + f.qty, 0)).toBe(400);
  });

  it('rejects a crossing order with no liquidity at the limit', async () => {
    const { gateway } = build();
    const result = await gateway.place(request({ price: 0.4 }));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('no crossing liquidity');
  });

  it('rejects a post-only order that would cross', async () => {
    const { gateway } = build();
    const result = await gateway.place(request({ crossing: false, price: 0.53 }));
    expect(result.ok).toBe(false);
    expect(result.error).toContain('post-only');
  });

  it('rests a passive order and fills it when the market trades through', async () => {
    const { clock, gateway, fills } = build();
    const result = await gateway.place(request({ crossing: false, price: 0.49 }));
    expect(result.ok).toBe(true);
    expect(gateway.restingCount()).toBe(1);
    expect(fills).toHaveLength(0);

    clock.advance(DEFAULT_PAPER_FILL.paperLatencyMs + 1);
    gateway.onBook(mkBook(0.47, 0.49, 0.5, 0.52)); // ask comes down to our bid
    expect(fills.length).toBeGreaterThan(0);
    expect(fills[0]!.liquidity).toBe('MAKER');
    expect(fills[0]!.price).toBeCloseTo(0.49, 9);
  });

  it('does not fill a resting order before the latency window', async () => {
    const { gateway, fills } = build();
    await gateway.place(request({ crossing: false, price: 0.49 }));
    gateway.onBook(mkBook(0.47, 0.49, 0.5, 0.52));
    expect(fills).toHaveLength(0);
  });

  it('rejects sub-minimum notional and bad prices', async () => {
    const { gateway } = build();
    expect((await gateway.place(request({ qty: 1, price: 0.5 }))).ok).toBe(false);
    expect((await gateway.place(request({ price: 1.5 }))).ok).toBe(false);
    expect((await gateway.place(request({ qty: 0 }))).ok).toBe(false);
  });

  it('cancels resting orders', async () => {
    const { gateway } = build();
    const placed = await gateway.place(request({ crossing: false, price: 0.45 }));
    expect(await gateway.cancel(placed.exchangeId!)).toEqual({ ok: true });
    expect(gateway.restingCount()).toBe(0);
    expect((await gateway.cancel('nope')).ok).toBe(false);
  });

  it('charges the venue taker fee: rate x p x (1 - p) per share', async () => {
    const clock = new ManualClock(0);
    const gateway = new PaperGateway({
      clock,
      execution: DEFAULT_PAPER_FILL,
      polymarket: { ...DEFAULT_POLYMARKET, takerFeeRate: 0.07 },
      rng: () => 0.5,
    });
    const fills: Fill[] = [];
    gateway.onFill((f) => fills.push(f));
    gateway.onBook(mkBook(0.5, 0.52, 0.48, 0.5));
    await gateway.place(request());
    expect(fills[0]!.fee).toBeCloseTo(0.07 * 0.52 * 0.48 * 100, 9);
  });
});

describe('orderTypeFor', () => {
  it('maps passive intents to GTC (paired with postOnly by the gateway)', () => {
    expect(orderTypeFor({ crossing: false, tag: 'alpha' })).toBe('GTC');
    expect(orderTypeFor({ crossing: false, tag: 'hedge' })).toBe('GTC');
  });

  it('maps arbitrage legs to FOK so a partial leg cannot leave naked inventory', () => {
    expect(orderTypeFor({ crossing: true, tag: 'arb' })).toBe('FOK');
  });

  it('maps every other crossing intent to FAK', () => {
    for (const tag of ['alpha', 'hedge', 'reduce', 'flatten']) {
      expect(orderTypeFor({ crossing: true, tag })).toBe('FAK');
    }
  });
});

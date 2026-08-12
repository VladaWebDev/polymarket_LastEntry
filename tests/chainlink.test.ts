import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/core/clock.js';
import { DEFAULT_CHAINLINK } from '../src/config/venues.js';
import type { MarketEvent } from '../src/core/types.js';
import { ChainlinkFeed, authHeaders, decodeFullReport, schemaVersion } from '../src/data/chainlink/chainlinkFeed.js';

/** Build a v2 (price-only) fullReport envelope around a known price. */
function buildReport(priceWei: bigint, feedId: string, observedAt: number, extraWords: bigint[] = []): string {
  const w = (v: bigint) => v.toString(16).padStart(64, '0');
  const blobWords = [
    feedId.slice(2),
    w(BigInt(observedAt - 1)),
    w(BigInt(observedAt)),
    w(0n),
    w(0n),
    w(BigInt(observedAt + 60)),
    w(priceWei),
    ...extraWords.map(w),
  ];
  const blob = blobWords.join('');
  const blobBytes = blob.length / 2;
  const head = [w(0n), w(0n), w(0n), w(224n), w(0n), w(0n), w(0n)].join('');
  return `0x${head}${w(BigInt(blobBytes))}${blob}`;
}

const TWAP = '0x0002e6b03af5a87b65f4c5c0c8eaf6027e4156f467cd16bdcf8a5b4347f9c087';
const SPOT = '0x00039d9e45394f473ab1f050a1b963e6b05351e52d71e507509ada0c95ed75b8';

describe('Chainlink report decoding', () => {
  it('reads the schema version out of the feed id', () => {
    expect(schemaVersion(TWAP)).toBe(2);
    expect(schemaVersion(SPOT)).toBe(3);
  });

  it('decodes a v2 (TWAP) report', () => {
    const hex = buildReport(65_226_400_000_000_000_000_000n, TWAP, 1_786_108_850);
    const r = decodeFullReport(hex, TWAP);
    expect(r.price).toBeCloseTo(65_226.4, 6);
    expect(r.observationsTimestamp).toBe(1_786_108_850);
    expect(r.bid).toBeUndefined();
  });

  it('decodes a v3 (spot) report with bid and ask', () => {
    const hex = buildReport(65_231_030_000_000_000_000_000n, SPOT, 1_786_108_850, [
      65_230_520_000_000_000_000_000n,
      65_232_030_000_000_000_000_000n,
    ]);
    const r = decodeFullReport(hex, SPOT);
    expect(r.price).toBeCloseTo(65_231.03, 4);
    expect(r.bid).toBeCloseTo(65_230.52, 4);
    expect(r.ask).toBeCloseTo(65_232.03, 4);
  });

  it('rejects a truncated or nonsensical report rather than inventing a price', () => {
    expect(() => decodeFullReport('0x1234')).toThrow();
    expect(() => decodeFullReport(buildReport(0n, TWAP, 1))).toThrow(/non-positive/);
  });
});

describe('Chainlink auth', () => {
  it('signs the documented message shape', () => {
    const h = authHeaders('GET', '/api/v1/reports/latest?feedID=abc', 'key', 'secret', 1_700_000_000_000);
    expect(h['Authorization']).toBe('key');
    expect(h['X-Authorization-Timestamp']).toBe('1700000000000');
    expect(h['X-Authorization-Signature-SHA256']).toMatch(/^[0-9a-f]{64}$/);
    // Deterministic for a fixed timestamp, and sensitive to every input.
    const same = authHeaders('GET', '/api/v1/reports/latest?feedID=abc', 'key', 'secret', 1_700_000_000_000);
    expect(same['X-Authorization-Signature-SHA256']).toBe(h['X-Authorization-Signature-SHA256']);
    const other = authHeaders('GET', '/api/v1/reports/latest?feedID=xyz', 'key', 'secret', 1_700_000_000_000);
    expect(other['X-Authorization-Signature-SHA256']).not.toBe(h['X-Authorization-Signature-SHA256']);
  });

  it('sends a user-agent, because the WAF 403s default ones', () => {
    const h = authHeaders('GET', '/p', 'k', 's', 1);
    expect(h['User-Agent']).toBeTruthy();
  });
});

describe('ChainlinkFeed', () => {
  const cfg = {
    ...DEFAULT_CHAINLINK,
    apiKey: 'k',
    userSecret: 's',
    settlementStreamId: TWAP,
  };

  const build = (bodies: string[]) => {
    const clock = new ManualClock(1_000);
    let i = 0;
    const events: MarketEvent[] = [];
    const feed = new ChainlinkFeed({
      config: cfg,
      clock,
      fetchFn: async () => {
        const body = bodies[Math.min(i++, bodies.length - 1)] as string;
        return { ok: true, status: 200, text: async () => body };
      },
    });
    feed.onEvent((e) => events.push(e));
    return { feed, events, clock };
  };

  const payload = (price: bigint, observedAt: number) =>
    JSON.stringify({ report: { fullReport: buildReport(price, TWAP, observedAt) } });

  it('emits a reference event with the decoded price', async () => {
    const { feed, events } = build([payload(65_000_000_000_000_000_000_000n, 1_786_108_850)]);
    await feed.poll();
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e.type).toBe('reference');
    if (e.type === 'reference') {
      expect(e.price).toBeCloseTo(65_000, 6);
      expect(e.source).toBe('chainlink');
      expect(e.ts).toBe(1_786_108_850 * 1000);
    }
  });

  it('does not re-emit a republished observation', async () => {
    const same = payload(65_000_000_000_000_000_000_000n, 1_786_108_850);
    const { feed, events } = build([same, same]);
    await feed.poll();
    await feed.poll();
    // Duplicate samples would distort the TWAP integral's time weighting.
    expect(events).toHaveLength(1);
  });

  it('emits again once the observation advances', async () => {
    const { feed, events } = build([
      payload(65_000_000_000_000_000_000_000n, 1_786_108_850),
      payload(65_010_000_000_000_000_000_000n, 1_786_108_851),
    ]);
    await feed.poll();
    await feed.poll();
    expect(events).toHaveLength(2);
  });

  it('reports stale and counts errors when the API fails', async () => {
    const clock = new ManualClock(1_000);
    const feed = new ChainlinkFeed({
      config: cfg,
      clock,
      fetchFn: async () => ({ ok: false, status: 403, text: async () => 'error code: 1010' }),
    });
    expect(await feed.poll()).toBeNull();
    expect(feed.health().errors).toBe(1);
    // Never connected, so the risk manager must see it as stale, not healthy.
    expect(feed.health().stale).toBe(true);
    expect(feed.health().connected).toBe(false);
  });
});

describe('historical report lookup', () => {
  const histCfg = { ...DEFAULT_CHAINLINK, apiKey: 'k', userSecret: 's', settlementStreamId: TWAP };
  const histReport = buildReport(64_535_015_389_241_960_000_000n, TWAP, 1_786_124_100);

  it('queries the settlement stream by timestamp and decodes the price', async () => {
    const seen: string[] = [];
    const feed = new ChainlinkFeed({
      config: histCfg,
      clock: new ManualClock(1_700_000_000_000),
      fetchFn: async (url: string) => {
        seen.push(url);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ report: { fullReport: histReport } }),
        } as never;
      },
    });

    const report = await feed.reportAt(1_786_124_100);
    expect(seen[0]).toContain('/api/v1/reports?feedID=');
    expect(seen[0]).toContain('timestamp=1786124100');
    expect(seen[0]).not.toContain('/latest');
    expect(report?.price).toBeGreaterThan(0);
  });

  it('returns null rather than throwing when history is unavailable', async () => {
    const feed = new ChainlinkFeed({
      config: histCfg,
      clock: new ManualClock(1_700_000_000_000),
      fetchFn: async () => ({ ok: false, status: 404, text: async () => 'not found' }) as never,
    });
    await expect(feed.reportAt(1_786_124_100)).resolves.toBeNull();
  });

  it('does not emit the historical report as a live reference price', async () => {
    const events: unknown[] = [];
    const feed = new ChainlinkFeed({
      config: histCfg,
      clock: new ManualClock(1_700_000_000_000),
      fetchFn: async () =>
        ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ report: { fullReport: histReport } }),
        }) as never,
    });
    feed.onEvent((e) => events.push(e));
    await feed.reportAt(1_786_124_100);
    expect(events).toHaveLength(0);
  });
});

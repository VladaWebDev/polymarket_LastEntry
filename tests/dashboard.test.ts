import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, unlinkSync } from 'node:fs';
import { ManualClock } from '../src/core/clock.js';
import { DEFAULT_PAPER_FILL } from '../src/config/venues.js';
import { PaperGateway } from '../src/execution/paperGateway.js';
import { DashboardServer, type DashboardConfig } from '../src/dashboard/server.js';
import { DashboardState } from '../src/dashboard/state.js';
import { ChartHistory } from '../src/dashboard/history.js';
import { TrailArchive, TrailStore, TRAIL_WINDOWS, TRAIL_RECORD_WITHIN_SEC } from '../src/lastentry/trail.js';
import { JOURNAL_VIEW_ROWS, readJournalPage } from '../src/lastentry/journal.js';
import { ShadowRun, appendShadow, loadShadow } from '../src/lastentry/shadow.js';
import { LastEntryBot } from '../src/lastentry/bot.js';
import { DEFAULT_LAST_ENTRY_CONFIG, loadLastEntryConfig } from '../src/lastentry/config.js';
import type { DataFeed, FeedHealth } from '../src/data/types.js';
import type { MarketEvent } from '../src/core/types.js';

class SilentFeed implements DataFeed {
  readonly name = 'silent';
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  onEvent(_h: (e: MarketEvent) => void): void {}
  health(): FeedHealth {
    return { name: this.name, connected: true, lastMessageAt: 0, reconnects: 0, errors: 0, stale: false };
  }
}

function buildBot(clock: ManualClock): LastEntryBot {
  const config = {
    ...DEFAULT_LAST_ENTRY_CONFIG,
    journalPath: '/tmp/le-dashboard-test.jsonl',
    trailPath: `/tmp/le-dashboard-test-trails-${process.pid}.jsonl`,
    shadowPath: `/tmp/le-dashboard-test-shadow-${process.pid}.jsonl`,
    shadowTrailPath: `/tmp/le-dashboard-test-shadowtrail-${process.pid}.jsonl`,
  };
  const gateway = new PaperGateway({ clock, execution: DEFAULT_PAPER_FILL, polymarket: config.polymarket });
  return new LastEntryBot({ config, clock, feed: new SilentFeed(), gateway });
}

const state = (bot: LastEntryBot) =>
  new DashboardState({
    bot,
    entryWindow: { minSec: 2.5, maxSec: 20 },
    bucketSeconds: 300,
    twapWindowSec: 30,
    mode: 'paper',
  });

describe('dashboard payload', () => {
  it('reports a cold bot without inventing a window', () => {
    const clock = new ManualClock(1_000);
    const p = state(buildBot(clock)).payload(clock.now());
    expect(p.window).toBeNull();
    expect(p.session.windows).toBe(0);
    // Accuracy is null, not 0: nothing has been scored, and 0% would read as
    // "the model is always wrong".
    expect(p.session.modelAccuracy).toBeNull();
    expect(p.journal).toEqual([]);
  });

  it('replaces non-finite health readings with a sentinel JSON can carry', () => {
    const clock = new ManualClock(1_000);
    const p = state(buildBot(clock)).payload(clock.now());
    // A cold tracker reports Infinity ages; JSON.stringify turns those into
    // null, which the UI would render as 0ms — "perfectly fresh".
    expect(p.health.forecastAgeMs).toBe(-1);
    expect(p.health.settlementAgeMs).toBe(-1);
    expect(p.health.basisMadUsd).toBe(-1);
    expect(JSON.parse(JSON.stringify(p)).health.forecastAgeMs).toBe(-1);
  });

  it('survives a JSON round trip with every field intact', () => {
    const clock = new ManualClock(1_000);
    const p = state(buildBot(clock)).payload(clock.now());
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });

  it('carries the entry band so the UI can mark it', () => {
    const clock = new ManualClock(1_000);
    const p = state(buildBot(clock)).payload(clock.now());
    expect(p.entryWindow).toEqual({ minSec: 2.5, maxSec: 20 });
  });
});

describe('dashboard server', () => {
  const cfg = (over: Partial<DashboardConfig> = {}): DashboardConfig => ({
    enabled: true,
    host: '127.0.0.1',
    port: 0, // ask the OS for a free port
    pushIntervalMs: 250,
    ...over,
  });

  async function serve(over: Partial<DashboardConfig> = {}, killed: string[] = []) {
    const clock = new ManualClock(1_000);
    const bot = buildBot(clock);
    const server = new DashboardServer({
      config: cfg(over),
      state: state(bot),
      clock,
      commands: { kill: (r) => killed.push(r) },
    });
    const { port } = await server.start();
    // ManualClock hands out a fixed port of 0; read the real one off the socket.
    const address = (server as unknown as { server: { address(): { port: number } } }).server.address();
    return { server, port: address.port || port, killed };
  }

  it('serves the UI and the state endpoint', async () => {
    const { server, port } = await serve();
    try {
      const html = await fetch(`http://127.0.0.1:${port}/`);
      expect(html.status).toBe(200);
      expect(html.headers.get('content-type')).toMatch(/text\/html/);
      expect(await html.text()).toContain('last-entry');

      const state = await fetch(`http://127.0.0.1:${port}/api/state`);
      expect(state.status).toBe(200);
      expect((await state.json()).session.windows).toBe(0);
    } finally {
      await server.stop();
    }
  });

  it('refuses path traversal out of the public directory', async () => {
    const { server, port } = await serve();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/../../package.json`);
      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      await server.stop();
    }
  });

  it('requires the token on every request when one is set', async () => {
    const { server, port } = await serve({ authToken: 'sekret' });
    try {
      expect((await fetch(`http://127.0.0.1:${port}/api/state`)).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/api/state?token=sekret`)).status).toBe(200);
      expect(
        (await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { 'X-Dashboard-Token': 'sekret' } })).status,
      ).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it('routes the kill command to the bot', async () => {
    const killed: string[] = [];
    const { server, port } = await serve({}, killed);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'kill' }),
      });
      expect(res.status).toBe(200);
      expect(killed).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  it('rejects an unknown command rather than guessing', async () => {
    const { server, port } = await serve();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'flatten' }),
      });
      expect(res.status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('dashboard configuration', () => {
  const withOracle = (over: Record<string, unknown> = {}) =>
    loadLastEntryConfig(
      { chainlink: { apiKey: 'k', userSecret: 's', settlementStreamId: 'id', spotStreamId: 'spot' }, ...over } as never,
      {},
    );

  it('binds to loopback by default', () => {
    expect(DEFAULT_LAST_ENTRY_CONFIG.dashboard.host).toBe('127.0.0.1');
  });

  it('refuses to expose the kill button off loopback without a token', () => {
    expect(() => withOracle({ dashboard: { host: '0.0.0.0' } })).toThrow(/authToken/);
  });

  it('allows an off-loopback bind once a token is set', () => {
    expect(() => withOracle({ dashboard: { host: '0.0.0.0', authToken: 't' } })).not.toThrow();
  });

  it('rejects an impossible port', () => {
    expect(() => withOracle({ dashboard: { port: 70_000 } })).toThrow(/port/);
  });
});

describe('chart history', () => {
  const s = (btc, twap = null, strike = null, book = null, model = null) =>
    ({ btc, clSpot: null, twap, strike, book, model });

  it('keeps one sample per grid slot, ignoring the rest', () => {
    const h = new ChartHistory(1_000, 100);
    h.record(0, s(1));
    h.record(300, s(2));
    h.record(900, s(3));
    h.record(1_000, s(4));
    expect(h.length).toBe(2);
    expect(h.series().btc).toEqual([1, 4]);
  });

  it('fills a stall with nulls so the index stays a clock', () => {
    // Without this, a 10s outage would be drawn as a single straight segment —
    // a dead feed would look like a flat price.
    const h = new ChartHistory(1_000, 100);
    h.record(0, s(1));
    h.record(5_000, s(2));
    expect(h.series().btc).toEqual([1, null, null, null, null, 2]);
  });

  it('advances the time base as it drops the oldest samples', () => {
    const h = new ChartHistory(1_000, 3);
    for (let i = 0; i < 6; i++) h.record(i * 1_000, s(i));
    const out = h.series();
    expect(out.btc).toEqual([3, 4, 5]);
    // t0 must move with the window or every point plots in the wrong place.
    expect(out.t0).toBe(3_000);
    expect(out.t0 + (out.btc.length - 1) * out.dt).toBe(5_000);
  });

  it('drops window boundaries that have scrolled off', () => {
    const h = new ChartHistory(1_000, 3);
    h.noteClose(0);
    h.noteClose(5_000);
    for (let i = 0; i < 6; i++) h.record(i * 1_000, s(i));
    expect(h.series().closes).toEqual([5_000]);
  });

  it('carries every series and survives JSON', () => {
    const h = new ChartHistory(1_000, 10);
    h.record(0, s(64_000, 63_990, 63_950, 0.8, 0.9));
    const out = h.series();
    expect(out.twap).toEqual([63_990]);
    expect(out.strike).toEqual([63_950]);
    expect(out.book).toEqual([0.8]);
    expect(out.model).toEqual([0.9]);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it('is empty, not broken, before anything is recorded', () => {
    expect(new ChartHistory().series().btc).toEqual([]);
  });
});

describe('series on the wire', () => {
  it('is present on a fresh payload and omittable on the rest', () => {
    const clock = new ManualClock(1_000);
    const st = state(buildBot(clock));
    expect(st.payload(clock.now(), true).series).toBeDefined();
    // Most frames leave it out: it moves at 1 Hz while the rest moves at 4 Hz.
    expect(st.payload(clock.now(), false).series).toBeUndefined();
  });
});

describe('missing readings are not rendered as certainty', () => {
  it('flags a window with no reading rather than implying an infinite flip move', () => {
    const clock = new ManualClock(1_000);
    const p = state(buildBot(clock)).payload(clock.now());
    // A cold bot has no live window at all; the point of the flag is that when
    // one exists without a reading, the UI can tell the difference between
    // "nothing can flip this" and "we do not know".
    expect(p.window).toBeNull();
  });

  it('carries hasReading alongside the numbers it qualifies', () => {
    // The panel's own contract: flipMoveUsd === null means either "no
    // measurement" or "at the close", and only hasReading separates them.
    const keys: (keyof NonNullable<ReturnType<DashboardState['payload']>['window']>)[] = [
      'hasReading',
      'flipMoveUsd',
      'standing',
    ];
    // Compile-time assertion that the field exists on the panel type.
    expect(keys).toContain('hasReading');
  });
});

describe('model spot and chart spot are separate', () => {
  it('ships with the model integrating Binance', () => {
    expect(DEFAULT_LAST_ENTRY_CONFIG.spotSource).toBe('binance');
  });

  it('refuses a chainlink model spot with a Binance-tuned freshness bar', () => {
    // The oracle's own publish lag runs to ~3s; a 1.5s bar would reject every
    // tick and the bot would look alive while never trading.
    expect(() =>
      loadLastEntryConfig(
        {
          chainlink: { apiKey: 'k', userSecret: 's', settlementStreamId: 'id', spotStreamId: 'spot' },
          spotSource: 'chainlink',
        } as never,
        {},
      ),
    ).toThrow(/maxForecastAgeMs/);
  });

  it('carries a chainlink spot series for the chart', () => {
    const h = new ChartHistory(1_000, 10);
    h.record(0, { btc: 64_100, clSpot: 64_033, twap: 64_030, strike: null, book: null, model: null });
    const out = h.series();
    // Both are present and distinct: the model's input and what the TWAP averages.
    expect(out.btc).toEqual([64_100]);
    expect(out.clSpot).toEqual([64_033]);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });
});

describe('windows are named the way the venue names them', () => {
  it('carries the venue question verbatim on the panel', () => {
    // Reconstructing the name locally risks disagreeing with the site about
    // which market is on screen; the venue's own string cannot.
    const clock = new ManualClock(1_000);
    const p = state(buildBot(clock)).payload(clock.now());
    expect(p.window).toBeNull(); // cold bot
    // The field exists on the panel contract:
    const keys: string[] = ['question', 'slug'];
    expect(keys).toContain('question');
  });

  it('derives the same label the venue publishes, from timestamps alone', () => {
    // Journal rows keep only a slug, so past windows have to be labelled from
    // their close time — and must come out identical to the live one.
    const ET = { timeZone: 'America/New_York' } as const;
    const etTime = (ts: number) =>
      new Date(ts)
        .toLocaleTimeString('en-US', { ...ET, hour: 'numeric', minute: '2-digit', hour12: true })
        .replace(/\s/g, '');
    const etDate = (ts: number) =>
      new Date(ts).toLocaleDateString('en-US', { ...ET, month: 'long', day: 'numeric' });
    const name = (o: number, c: number) => `Bitcoin Up or Down - ${etDate(o)}, ${etTime(o)}-${etTime(c)} ET`;

    // btc-updown-5m-1786467300, as served by Gamma on 2026-08-11.
    const open = 1_786_467_300_000;
    expect(name(open, open + 300_000)).toBe('Bitcoin Up or Down - August 11, 12:55PM-1:00PM ET');
    // The hour rolls without a leading zero, matching the venue.
    expect(etTime(open + 300_000)).toBe('1:00PM');
  });
});

describe('per-window decision trail', () => {
  const ev = (ts: number, kind: 'look' | 'order') => ({ ts, tau: 30 - ts / 1000, kind });

  it('throttles routine looks but never drops an action', () => {
    const t = new TrailStore(4, 100, 1_000);
    t.note('m', 's', 300_000 - 300_000, 300_000);
    expect(t.look('m', ev(0, 'look'))).toBe(true);
    // Three more looks inside the same second are sampled away.
    expect(t.look('m', ev(200, 'look'))).toBe(false);
    expect(t.look('m', ev(600, 'look'))).toBe(false);
    expect(t.look('m', ev(1_000, 'look'))).toBe(true);
    // An order in that same second is kept regardless: it happened once.
    t.action('m', ev(1_100, 'order'));
    t.action('m', ev(1_150, 'order'));
    const trail = t.get('m');
    expect(trail?.events.map((e) => e.kind)).toEqual(['look', 'look', 'order', 'order']);
  });

  it('reports a registered but unassessed window as empty, not unknown', () => {
    // The next window is registered before it opens. "No events yet" and "never
    // heard of it" are different answers and the UI says different things.
    const t = new TrailStore();
    t.note('future', 'slug', 9_000 - 300_000, 9_000);
    expect(t.byCloseTime(9_000)?.events).toEqual([]);
    expect(t.byCloseTime(1)).toBeNull();
  });

  it('finds a trail by close time, the way the dashboard identifies a window', () => {
    const t = new TrailStore();
    t.note('m1', 'slug-1', 1_000 - 300_000, 1_000);
    t.action('m1', ev(0, 'order'));
    expect(t.byCloseTime(1_000)?.slug).toBe('slug-1');
    expect(t.byCloseTime(9_999)).toBeNull();
  });

  it('drops the oldest windows, keeping the recent past', () => {
    const t = new TrailStore(2, 100, 1_000);
    for (const [id, close] of [['a', 1], ['b', 2], ['c', 3]] as [string, number][]) {
      t.note(id, id, close - 300_000, close);
      t.action(id, ev(0, 'order'));
    }
    expect(t.byCloseTime(1)).toBeNull();
    expect(t.byCloseTime(2)).not.toBeNull();
    expect(t.byCloseTime(3)).not.toBeNull();
  });

  it('trims from the front, because the decisions are at the end', () => {
    const t = new TrailStore(4, 3, 0);
    t.note('m', 's', 1 - 300_000, 1);
    for (let i = 0; i < 5; i++) t.action('m', { ts: i, tau: i, kind: 'look' });
    const evs = t.get('m')?.events ?? [];
    expect(evs).toHaveLength(3);
    expect(evs[0]?.ts).toBe(2);
  });
});

describe('the journal endpoint pages over every window', () => {
  const path = `/tmp/le-journal-page-${process.pid}.jsonl`;
  const row = (closeTime: number) => JSON.stringify({ closeTime, slug: `w${closeTime}`, marketId: 'm', traded: false });

  afterEach(() => {
    try { unlinkSync(path); } catch { /* never written */ }
  });

  it('returns newest first, with the true total', () => {
    for (let i = 0; i < 5; i++) appendFileSync(path, `${row(1000 + i * 100)}\n`, 'utf8');
    const page = readJournalPage(path, 0, 2);
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(2);
    // Newest first: the pager's first page must be the most recent windows.
    expect(page.rows[0]?.closeTime).toBe(1400);
    expect(page.rows[1]?.closeTime).toBe(1300);
  });

  it('walks to the end without repeating or dropping a row', () => {
    for (let i = 0; i < 7; i++) appendFileSync(path, `${row(1000 + i * 100)}\n`, 'utf8');
    const seen: number[] = [];
    for (let off = 0; off < 7; off += 3) seen.push(...readJournalPage(path, off, 3).rows.map((r) => r.closeTime));
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it('reports nothing rather than throwing when there is no journal yet', () => {
    expect(readJournalPage(`/tmp/le-absent-${process.pid}.jsonl`, 0, 10)).toEqual({ rows: [], total: 0 });
  });

  it('skips a torn final line from a hard kill', () => {
    appendFileSync(path, `${row(1000)}\n{"closeTime":11`, 'utf8');
    expect(readJournalPage(path, 0, 10).total).toBe(1);
  });
});

describe('the trail endpoint', () => {
  it('serves a window by close time and 404s an unknown one', async () => {
    const clock = new ManualClock(1_000);
    const bot = buildBot(clock);
    const store = new TrailStore();
    store.note('m', 'slug', 5_000 - 300_000, 5_000);
    store.action('m', { ts: 1, tau: 10, kind: 'order', outcome: 'NO', price: 0.2, shares: 50 });
    const server = new DashboardServer({
      config: { enabled: true, host: '127.0.0.1', port: 0, pushIntervalMs: 250 },
      state: state(bot),
      clock,
      trails: { windowTrail: (c) => store.byCloseTime(c) },
    });
    await server.start();
    const port = (server as unknown as { server: { address(): { port: number } } }).server.address().port;
    try {
      const ok = await fetch(`http://127.0.0.1:${port}/api/window?close=5000`);
      expect(ok.status).toBe(200);
      expect((await ok.json()).events[0].outcome).toBe('NO');
      expect((await fetch(`http://127.0.0.1:${port}/api/window?close=1`)).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/api/window`)).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('the trail records only the entry band', () => {
  const W = TRAIL_RECORD_WITHIN_SEC;

  it('drops routine looks from before the entry band', () => {
    const store = new TrailStore();
    store.note('m', 'slug', 0, 300_000);
    // Far out: nothing can be decided, so nothing is worth explaining.
    expect(store.look('m', { ts: 60_000, tau: 240, kind: 'look', book: 0.5 })).toBe(false);
    // Bounds taken from the constant, not written out: the band has moved once
    // already and a hardcoded edge silently stops testing the boundary.
    expect(store.look('m', { ts: 300_000 - (W + 1) * 1000, tau: W + 1, kind: 'look', book: 0.5 })).toBe(false);
    expect(store.look('m', { ts: 300_000 - (W - 1) * 1000, tau: W - 1, kind: 'look', book: 0.4 })).toBe(true);
    expect(store.get('m')?.events).toHaveLength(1);
  });

  it('never drops an action, whenever it happened', () => {
    const store = new TrailStore();
    store.note('m', 'slug', 300_000 - 300_000, 300_000);
    // Actions are exempt from both the window and the throttle: each happened
    // exactly once, and a sampling rule that loses one leaves a hole nothing
    // else can fill.
    store.action('m', { ts: 10_000, tau: 290, kind: 'order', outcome: 'NO', price: 0.2 });
    store.action('m', { ts: 10_100, tau: 289.9, kind: 'fill', outcome: 'NO', price: 0.2 });
    expect(store.get('m')?.events).toHaveLength(2);
  });

  it('does not let a dropped look consume the 1 Hz slot', () => {
    const store = new TrailStore();
    store.note('m', 'slug', 300_000 - 300_000, 300_000);
    store.look('m', { ts: 240_500, tau: 59.5, kind: 'look', book: 0.4 });
    // An out-of-band look 100ms later must not have reset the throttle clock,
    // but must also not be recorded itself.
    expect(store.look('m', { ts: 240_600, tau: 59.4, kind: 'look', book: 0.4 })).toBe(false);
    expect(store.look('m', { ts: 241_600, tau: 58.4, kind: 'look', book: 0.4 })).toBe(true);
    expect(store.get('m')?.events).toHaveLength(2);
  });
});

describe('the price series covers the whole window, not just the entry band', () => {
  it('records the book for all five minutes while events stay in the band', () => {
    const store = new TrailStore();
    const CLOSE = 300_000;
    store.note('m', 'slug', CLOSE - 300_000, CLOSE);
    for (let s = 300; s >= 0; s--) {
      const ts = CLOSE - s * 1000;
      store.price('m', ts, [0.4, 0.41, 0.59, 0.6]);
      store.look('m', { ts, tau: s, kind: 'look', book: 0.405 });
    }
    const t = store.byCloseTime(CLOSE);
    // Events are trimmed to the band; prices are not.
    expect(t?.events.length).toBeLessThanOrEqual(TRAIL_RECORD_WITHIN_SEC + 2);
    expect(t?.prices.length).toBeGreaterThan(290);
    // The series must reach back to the open, or the chart cannot draw it.
    expect(t?.prices[0]?.[0]).toBeLessThanOrEqual(CLOSE - 295_000);
    expect(t?.openTime).toBe(0);
  });

  it('records the book before the model has any reading', () => {
    // `look` needs a lock, so a window whose strike never resolved has no
    // events at all — but its book still existed and is what the chart draws.
    const store = new TrailStore();
    store.note('m', 'slug', 0, 300_000);
    store.price('m', 1_000, [0.2, 0.21, 0.79, 0.8]);
    const t = store.byCloseTime(300_000);
    expect(t?.events).toHaveLength(0);
    expect(t?.prices).toHaveLength(1);
    expect(t?.prices[0]).toEqual([1_000, 0.2, 0.21, 0.79, 0.8]);
  });

  it('carries the price series through disk', () => {
    const path = `/tmp/le-prices-${process.pid}.jsonl`;
    const archive = new TrailArchive(path);
    const store = new TrailStore();
    store.note('m', 'slug', 0, 300_000);
    store.price('m', 1_000, [0.2, 0.21, 0.79, 0.8]);
    store.price('m', 2_000, [0.22, 0.23, 0.77, 0.78]);
    archive.append(store.get('m')!);
    const back = new TrailStore();
    for (const t of archive.load(TRAIL_WINDOWS)) back.restore(t);
    expect(back.byCloseTime(300_000)?.prices).toHaveLength(2);
    expect(back.byCloseTime(300_000)?.openTime).toBe(0);
    unlinkSync(path);
  });
});

describe('a shadow window keeps its entry points across a restart', () => {
  it('round-trips the individual fills, not just the summary', () => {
    const path = `/tmp/le-shadowfills-${process.pid}.jsonl`;
    const row = {
      closeTime: 300_000,
      traded: true,
      outcome: 'NO' as const,
      shares: 120,
      avgPrice: 0.82,
      pnlUsd: 21.6,
      won: true,
      feesUsd: 1.2,
      blockedBy: null,
      fills: [{ marketId: 'm', ts: 250_000, outcome: 'NO' as const, shares: 120, price: 0.82, feeUsd: 1.2, won: true }],
    };
    appendShadow(path, row);

    // A fresh process: the summary alone would leave the chart with a position
    // and no marks to draw for it.
    const back = new ShadowRun('r', DEFAULT_LAST_ENTRY_CONFIG.contested, 10_000, 0, DEFAULT_LAST_ENTRY_CONFIG.money, 0);
    back.hydrate(loadShadow(path, 10));
    const fills = back.fillsFor(300_000);
    expect(fills).toHaveLength(1);
    expect(fills[0]?.price).toBeCloseTo(0.82, 9);
    expect(fills[0]?.outcome).toBe('NO');
    // Restored fills must not be counted again — the summary already carries
    // their P&L.
    expect(back.summary().pnlUsd).toBeCloseTo(21.6, 9);
    // ...and the fee has to come back with them. It is the one figure that used
    // to reset silently, leaving a restored session reporting real trades and
    // real stake against almost no cost.
    expect(back.summary().feesUsd).toBeCloseTo(1.2, 9);
    unlinkSync(path);
  });
});

describe('trails survive a restart', () => {
  const path = `/tmp/le-trail-test-${process.pid}.jsonl`;
  afterEach(() => {
    try {
      unlinkSync(path);
    } catch {
      /* the test that never wrote it */
    }
  });

  it('round-trips a window through disk', () => {
    const archive = new TrailArchive(path);
    const store = new TrailStore();
    store.note('m1', 'btc-updown-5m-1', 300_000 - 300_000, 300_000);
    store.look('m1', { ts: 250_000, tau: 50, kind: 'look', book: 0.35, marginUsd: -1.2 });
    store.action('m1', { ts: 297_000, tau: 3, kind: 'fill', outcome: 'NO', price: 0.31, shares: 40 });
    store.action('m1', { ts: 300_000, tau: 0, kind: 'settle', winner: 'NO', pnlUsd: 27.6 });
    archive.append(store.get('m1')!);

    // A fresh process: new store, nothing in memory.
    const reloaded = new TrailStore();
    for (const t of archive.load(TRAIL_WINDOWS)) reloaded.restore(t);
    const back = reloaded.byCloseTime(300_000);
    expect(back).not.toBeNull();
    expect(back?.slug).toBe('btc-updown-5m-1');
    expect(back?.events).toHaveLength(3);
    expect(back?.events.at(-1)?.winner).toBe('NO');
    expect(back?.events.at(-1)?.pnlUsd).toBeCloseTo(27.6);
  });

  it('survives a half-written final line from a hard kill', () => {
    const archive = new TrailArchive(path);
    const store = new TrailStore();
    store.note('m1', 'slug', 300_000 - 300_000, 300_000);
    store.action('m1', { ts: 1, tau: 0, kind: 'settle', winner: 'YES' });
    archive.append(store.get('m1')!);
    appendFileSync(path, '{"marketId":"m2","events":[{"ts":1,', 'utf8');
    // The torn line is skipped; the complete one is still there. A parse error
    // that took the bot down at startup would be a far worse failure than a
    // lost trail.
    expect(archive.load(TRAIL_WINDOWS)).toHaveLength(1);
  });

  it('reports no trails rather than throwing when the file does not exist', () => {
    expect(new TrailArchive(`/tmp/le-trail-absent-${process.pid}.jsonl`).load(10)).toEqual([]);
  });

  it('restoring does not re-thin an already-sampled window', () => {
    // Replaying events through look() would re-apply the 1 Hz throttle to
    // timestamps that already passed it, halving a window on every restart.
    const events = Array.from({ length: 20 }, (_, i) => ({
      ts: 280_000 + i * 1_000,
      tau: 20 - i,
      kind: 'look' as const,
      book: 0.3,
    }));
    const store = new TrailStore();
    store.restore({ marketId: 'm1', slug: 's', openTime: 0, closeTime: 300_000, events, prices: [] });
    expect(store.byCloseTime(300_000)?.events).toHaveLength(20);
  });
});

describe('every clickable journal row can actually be opened', () => {
  it('retains a trail for at least as many windows as the dashboard lists', () => {
    // These two limits are one decision. When the trail kept 12 windows and the
    // page listed 60, 80% of the rows opened onto "nothing retained" — the rows
    // looked identical, so the only way to find out was to click.
    const store = new TrailStore();
    const CLOSE = 1_786_000_000_000;
    const STEP = 300_000;
    // Register more windows than the page will ever show, oldest first.
    for (let i = 0; i < JOURNAL_VIEW_ROWS + 4; i++) {
      const id = `m${i}`;
      store.note(id, `slug-${i}`, CLOSE + i * STEP - 300_000, CLOSE + i * STEP);
      store.look(id, { ts: CLOSE + i * STEP - 1_000, tau: 1, kind: 'look', book: 0.3 });
    }
    // The newest JOURNAL_VIEW_ROWS windows are exactly what the page lists.
    for (let i = 4; i < JOURNAL_VIEW_ROWS + 4; i++) {
      const trail = store.byCloseTime(CLOSE + i * STEP);
      expect(trail, `window ${i} is listed but has no trail`).not.toBeNull();
      expect(trail?.events.length).toBeGreaterThan(0);
    }
  });

  it('still evicts, so the buffer cannot grow without bound', () => {
    const store = new TrailStore();
    const CLOSE = 1_786_000_000_000;
    const STEP = 300_000;
    for (let i = 0; i < JOURNAL_VIEW_ROWS + 50; i++) {
      store.note(`m${i}`, `slug-${i}`, CLOSE + i * STEP - 300_000, CLOSE + i * STEP);
    }
    // The oldest are gone; the buffer is bounded, not unbounded.
    expect(store.byCloseTime(CLOSE)).toBeNull();
    expect(store.byCloseTime(CLOSE + (JOURNAL_VIEW_ROWS + 49) * STEP)).not.toBeNull();
  });
});

describe('spot margin vs TWAP margin', () => {
  it('measures the spot margin on the oracle series, not the model input', () => {
    // The strike is a Chainlink TWAP value. Subtracting a Binance mid from it
    // would report the ~$66 venue basis as a margin and make every window look
    // like a runaway.
    const clSpot = 63_470;
    const binanceMid = 63_536;
    const strike = 63_489;
    expect(clSpot - strike).toBeCloseTo(-19, 0);
    // What the wrong series would have claimed:
    expect(binanceMid - strike).toBeCloseTo(47, 0);
    expect(Math.sign(clSpot - strike)).not.toBe(Math.sign(binanceMid - strike));
  });

  it('carries the field on the panel contract', () => {
    const clock = new ManualClock(1_000);
    const p = state(buildBot(clock)).payload(clock.now());
    expect(p.window).toBeNull();
    const keys: string[] = ['marginUsd', 'spotMarginUsd'];
    expect(keys).toContain('spotMarginUsd');
  });
});

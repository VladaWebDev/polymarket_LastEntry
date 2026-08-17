#!/usr/bin/env node
/**
 * Replay recorded tapes through the real bot.
 *
 *   npm run backtest -- --config=config/lastentry.json tapes/live-books-16.jsonl
 *
 * This is a *replay*, not a simulation: the same `LastEntryBot`, the same gates,
 * the same paper gateway and the same journal the live process uses, driven by a
 * manual clock over recorded events. Nothing about the strategy is reimplemented
 * here, because a reimplementation would answer a question about the harness
 * rather than about the bot.
 *
 * **What it can and cannot tell you.** The books are real, so entry prices and
 * the sizes resting at them are real. Two things are still assumptions:
 *
 *  - **No market impact.** Fills come from the recorded ask as though our order
 *    were not there. At the sizes this bot trades against the depth these books
 *    carry that is close, but it is optimistic by construction.
 *  - **The tape is the whole world.** A window whose open predates the tape has
 *    no strike, exactly as after a live restart, and is skipped rather than
 *    guessed at. Those windows are reported separately so the denominator is
 *    honest.
 *
 * Fills, settlement and P&L all come from the recorded book and the recorded
 * oracle, so the win rate and the price paid are measurements. Treat the P&L as
 * an upper bound on what the same config would have made live.
 */

import { createReadStream, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '../core/clock.js';
import { createLogger, nullLogger } from '../core/logger.js';
import type { DeepPartial } from '../config/venues.js';
import type { MarketEvent } from '../core/types.js';
import type { DataFeed, FeedHealth } from '../data/types.js';
import { PaperGateway } from '../execution/paperGateway.js';
import { LastEntryBot } from './bot.js';
import { loadLastEntryConfig, type LastEntryBotConfig } from './config.js';
import { summarise, type JournalEntry } from './journal.js';

/** A feed the replay pushes into, standing in for the live sockets. */
class TapeFeed implements DataFeed {
  readonly name = 'tape';
  private handler: ((e: MarketEvent) => void) | null = null;
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  onEvent(h: (e: MarketEvent) => void): void {
    this.handler = h;
  }
  emit(e: MarketEvent): void {
    this.handler?.(e);
  }
  health(): FeedHealth {
    return { name: this.name, connected: true, lastMessageAt: 0, reconnects: 0, errors: 0, stale: false };
  }
}

/** Matches the entrypoint's paper venue exactly — take-or-skip, 120ms latency. */
const PAPER_EXECUTION = {
  ladderLevels: 1,
  ladderStartTicks: 0,
  ladderStepTicks: 1,
  ladderSizeGrowth: 1,
  repriceTolerance: 0.01,
  maxOrderAgeMs: 5_000,
  maxActionsPerSec: 8,
  maxRetries: 2,
  retryBackoffMs: 200,
  crossPenalty: 0,
  takerOnly: true,
  buyOnly: true,
  paperLatencyMs: 120,
  paperQueueFillRatio: 0.5,
} as const;

function parseArgs(argv: readonly string[]): { flags: Record<string, string>; files: string[] } {
  const flags: Record<string, string> = {};
  const files: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const [k, ...rest] = arg.slice(2).split('=');
      flags[k as string] = rest.length > 0 ? rest.join('=') : 'true';
    } else {
      files.push(arg);
    }
  }
  return { flags, files };
}

async function main(): Promise<void> {
  const { flags, files } = parseArgs(process.argv.slice(2));
  if (files.length === 0) {
    process.stderr.write('usage: npm run backtest -- [--config=path] <tape.jsonl> [more.jsonl ...]\n');
    process.exitCode = 1;
    return;
  }

  const fileOverrides: DeepPartial<LastEntryBotConfig> | undefined =
    flags['config'] && existsSync(flags['config'])
      ? (JSON.parse(readFileSync(flags['config'], 'utf8')) as DeepPartial<LastEntryBotConfig>)
      : undefined;

  // Kept when asked for, so a run can be sliced by entry price, margin or tau
  // afterwards — the summary says whether it made money, the journal says why.
  const dir = flags['out'] ?? mkdtempSync(join(tmpdir(), 'le-backtest-'));
  const config = loadLastEntryConfig({
    ...fileOverrides,
    mode: 'paper',
    // Never the live paths: a backtest that appends to the real journal would
    // corrupt the record of what the bot actually did with money.
    journalPath: join(dir, 'journal.jsonl'),
    trailPath: join(dir, 'trails.jsonl'),
    shadowPath: join(dir, 'shadow.jsonl'),
    shadowTrailPath: join(dir, 'shadow-trails.jsonl'),
    dashboard: { enabled: false },
    // Not contacted — the replay supplies every event — but the config refuses
    // to load without them.
    chainlink: { apiKey: 'replay', userSecret: 'replay', settlementStreamId: 'replay' },
  } as DeepPartial<LastEntryBotConfig>);

  const gates = config.strategyMode === 'contested' ? config.contested : config.strategy;
  const verbose = flags['verbose'] === 'true';
  const logger = verbose ? createLogger({ level: 'info', json: false, scope: 'backtest' }) : nullLogger;

  process.stdout.write(
    `\n  replaying ${files.length} tape${files.length === 1 ? '' : 's'} through the live bot\n` +
      `  strategy ${config.strategyMode} · spot ${config.spotSource} · ` +
      `entry ${gates.minSecondsToExpiry}-${gates.maxSecondsToExpiry}s · ` +
      `max $${gates.maxNotionalUsd}/window · bankroll $${config.money.bankrollUsd}\n\n`,
  );

  // The clock starts at the first event; a ManualClock at 0 would make every
  // feed look infinitely stale on the first tick.
  const clock = new ManualClock(0);
  const feed = new TapeFeed();
  const gateway = new PaperGateway({
    clock,
    execution: { ...PAPER_EXECUTION },
    polymarket: config.polymarket,
    logger: logger.child('paper'),
  });
  const bot = new LastEntryBot({
    config,
    clock,
    feed,
    gateway,
    logger: logger.child('bot'),
    onBookForGateway: (book) => gateway.onBook(book),
  });

  let lines = 0;
  let events = 0;
  let ticks = 0;
  let first = 0;
  let last = 0;
  const TICK_MS = 250; // the live loop's cadence

  for (const file of files) {
    let nextTick = 0;
    const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of rl) {
      lines++;
      if (line.length === 0) continue;
      let e: MarketEvent & { ts?: number };
      try {
        e = JSON.parse(line) as MarketEvent & { ts?: number };
      } catch {
        continue; // a torn final line from a killed recorder
      }
      const ts = e.ts;
      if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;
      if (first === 0) first = ts;
      // The clock advances monotonically; the *event* keeps its own timestamp.
      //
      // These two are not the same and conflating them silently breaks the
      // replay. A tape is in arrival order, but an oracle report is stamped
      // when the oracle observed it — routinely ~2s before it reaches us — so
      // event timestamps step backwards constantly. Dropping those as
      // out-of-order discards most of the settlement stream, which is what
      // establishes every strike, and the run then finds no windows at all.
      // Feeding them with their real timestamps is also what makes the
      // tracker's staleness gates measure the same thing they measure live.
      last = Math.max(last, ts);

      clock.setTime(last);
      feed.emit(e);
      events++;

      if (last >= nextTick) {
        await bot.tick();
        ticks++;
        nextTick = last + TICK_MS;
      }
      if (verbose && events % 500_000 === 0) {
        process.stdout.write(`    ${(events / 1e6).toFixed(1)}M events · ${bot.summary().windows} windows\n`);
      }
    }
    rl.close();
  }

  // Past the last close, so the final window settles rather than being dropped.
  for (let i = 0; i < 8; i++) {
    clock.setTime(last + (i + 1) * 1_000);
    await bot.tick();
  }

  report(bot.journalEntries(), { lines, events, ticks, first, last, gates });
}

interface ReplayStats {
  lines: number;
  events: number;
  ticks: number;
  first: number;
  last: number;
  gates: { maxNotionalUsd: number; minSecondsToExpiry: number; maxSecondsToExpiry: number };
}

function report(entries: readonly JournalEntry[], stats: ReplayStats): void {
  const s = summarise(entries);
  const hours = (stats.last - stats.first) / 3_600_000;
  const out: string[] = [];
  const line = (t = ''): void => void out.push(t);

  line(`  ── replay ──────────────────────────────────────────────`);
  line(`  ${(stats.events / 1e6).toFixed(2)}M events · ${(stats.ticks / 1e3).toFixed(0)}k decisions · ${hours.toFixed(1)}h of tape`);
  line(`  ${new Date(stats.first).toISOString().slice(0, 16)}Z → ${new Date(stats.last).toISOString().slice(0, 16)}Z`);
  line();

  line(`  ── windows ─────────────────────────────────────────────`);
  line(`  resolved with a reading : ${s.windows}`);
  line(`  the model called        : ${s.lockedWindows}`);
  line(`  traded                  : ${s.traded}`);
  line();

  const traded = entries.filter((e) => e.traded && e.shares > 0);
  if (traded.length === 0) {
    line(`  No trades. Every window was refused by a gate — the reasons are in the`);
    line(`  journal's blockedBy field. That is a result, not a failure: it means`);
    line(`  this config would not have entered over this stretch of tape.`);
    line();
    process.stdout.write(out.join('\n') + '\n');
    return;
  }

  const wins = traded.filter((e) => e.tradedSideWon === true).length;
  const losses = traded.filter((e) => e.tradedSideWon === false).length;
  const scored = wins + losses;
  const prices = traded.map((e) => e.avgPrice ?? 0).filter((p) => p > 0);
  const avgPrice = prices.reduce((a, b) => a + b, 0) / Math.max(prices.length, 1);
  const staked = traded.reduce((a, e) => a + (e.avgPrice ?? 0) * e.shares, 0);

  line(`  ── positions ───────────────────────────────────────────`);
  line(`  trades                  : ${traded.length}`);
  line(`  won / lost              : ${wins}W / ${losses}L`);
  line(`  win rate                : ${scored === 0 ? '—' : `${((wins / scored) * 100).toFixed(1)}%`}`);
  // In contested mode the price paid *is* the break-even accuracy: a side
  // bought at 0.30 must win 30% of the time to break even before fees.
  line(`  average price paid      : ${avgPrice.toFixed(3)}  ← break-even win rate`);
  line(`  edge over break-even    : ${scored === 0 ? '—' : `${((wins / scored - avgPrice) * 100).toFixed(1)} pts`}`);
  line();

  line(`  ── money ───────────────────────────────────────────────`);
  line(`  staked                  : $${staked.toFixed(2)}`);
  line(`  fees                    : $${s.feesUsd.toFixed(2)}`);
  line(`  gross P&L               : ${s.pnlUsd < 0 ? '−' : '+'}$${Math.abs(s.pnlUsd).toFixed(2)}`);
  line(`  net P&L (after fees)    : ${s.netPnlUsd < 0 ? '−' : '+'}$${Math.abs(s.netPnlUsd).toFixed(2)}`);
  line(`  return on stake         : ${staked > 0 ? ((s.netPnlUsd / staked) * 100).toFixed(1) : '—'}%`);
  line(`  per window traded       : ${s.netPnlUsd < 0 ? '−' : '+'}$${Math.abs(s.netPnlUsd / traded.length).toFixed(2)}`);
  line();

  // A win rate on a handful of trades says almost nothing, and the interval is
  // the honest way to say so.
  if (scored > 0) {
    const [lo, hi] = wilson(wins, scored);
    line(`  ── is it real? ─────────────────────────────────────────`);
    line(`  95% CI on the win rate  : ${(lo * 100).toFixed(1)}% – ${(hi * 100).toFixed(1)}%`);
    line(
      `  break-even (${(avgPrice * 100).toFixed(1)}%) is ${
        lo > avgPrice ? 'BELOW the interval — profitable at 95%' :
        hi < avgPrice ? 'ABOVE the interval — losing at 95%' :
        'INSIDE the interval — not resolved by this sample'
      }`,
    );
    line();
  }

  process.stdout.write(out.join('\n') + '\n');
}

/** Wilson score interval — behaves at small n, where normal approximation does not. */
function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt(p * (1 - p) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - spread) / d), Math.min(1, (c + spread) / d)];
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${String(err)}\n`);
  process.exitCode = 1;
});

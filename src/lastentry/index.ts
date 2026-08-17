#!/usr/bin/env node
/**
 * Last-entry bot — entrypoint.
 *
 *   npm run bot        paper fills against real books and the real oracle
 *   npm run bot:live   real orders (requires a configured OrderSigner)
 *
 * Glue only: load config, wire the three feeds and a gateway, start the bot,
 * print a status line, install signal handlers.
 *
 * The status line is deliberately a countdown rather than a scrolling log. This
 * strategy makes one decision per five-minute window in a span of a few
 * seconds, so what an operator needs is *what is about to happen*, not a record
 * of what already did. The record goes to the journal.
 */

import { existsSync, readFileSync } from 'node:fs';
import { SystemClock } from '../core/clock.js';
import { createLogger } from '../core/logger.js';
import type { DeepPartial } from '../config/venues.js';
import { BinanceFeed, nodeWebSocketFactory, type FetchLike } from '../data/binance/binanceFeed.js';
import { ChainlinkFeed } from '../data/chainlink/chainlinkFeed.js';
import { GammaMarketDiscovery, PolymarketFeed } from '../data/polymarket/polymarketFeed.js';
import type { DataFeed } from '../data/types.js';
import { CompositeFeed } from '../data/tape.js';

import type { MarketRegistry } from '../data/marketRegistry.js';
import { ClobGateway } from '../execution/clobGateway.js';
import { createClobSigner } from '../execution/clobSigner.js';
import { PaperGateway } from '../execution/paperGateway.js';
import type { ExchangeGateway } from '../execution/types.js';
import { DashboardServer } from '../dashboard/server.js';
import { DashboardState } from '../dashboard/state.js';
import { LastEntryBot, SPOT_SOURCE } from './bot.js';
import { liveModeBlockers, loadLastEntryConfig, type LastEntryBotConfig } from './config.js';

function parseArgs(argv: readonly string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const [key, ...rest] = arg.slice(2).split('=');
    out[key as string] = rest.length > 0 ? rest.join('=') : true;
  }
  return out;
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile('.env');
  } catch {
    // No .env is fine as long as the oracle credentials come from elsewhere;
    // `validateLastEntryConfig` refuses to start without them either way.
  }

  const args = parseArgs(process.argv.slice(2));
  const fileOverrides: DeepPartial<LastEntryBotConfig> | undefined =
    typeof args['config'] === 'string' && existsSync(args['config'])
      ? (JSON.parse(readFileSync(args['config'], 'utf8')) as DeepPartial<LastEntryBotConfig>)
      : undefined;

  const config = loadLastEntryConfig({
    ...fileOverrides,
    ...(typeof args['mode'] === 'string' ? { mode: args['mode'] as LastEntryBotConfig['mode'] } : {}),
    // Only ever from the command line or the environment, never from a config
    // file: a stale file must not be able to authorise spending on its own.
    ...(args['confirm-live'] === true || process.env['LE_CONFIRM_LIVE'] === '1'
      ? { liveConfirmed: true }
      : {}),
  });

  const logger = createLogger({ level: config.logLevel, json: config.jsonLogs, scope: 'lastentry' });
  const clock = new SystemClock();
  const gates = config.strategyMode === 'contested' ? config.contested : config.strategy;

  logger.info('last-entry bot', {
    mode: config.mode,
    bankroll: config.money.bankrollUsd,
    strategy: config.strategyMode,
    spot: config.spotSource,
    maxPerWindow: `$${(config.strategyMode === 'contested' ? config.contested : config.strategy).maxNotionalUsd}`,
  });
  if (config.mode === 'live') {
    // Refuse rather than warn. A warning scrolls past; this is the last point
    // at which a misconfigured live session can be stopped for free.
    const blockers = liveModeBlockers(config);
    if (blockers.length > 0) {
      process.stderr.write(
        `\n  Refusing to start in live mode:\n${blockers.map((b) => `    - ${b}`).join('\n')}\n\n`,
      );
      process.exitCode = 1;
      return;
    }
    logger.warn('LIVE MODE — real orders, held to settlement, no hedge', {
      maxPerWindow: `$${(config.strategyMode === 'contested' ? config.contested : config.strategy).maxNotionalUsd}`,
      liveCap: `$${config.money.maxLiveNotionalUsd}`,
      dailyStop: `$${config.money.maxDailyLossUsd}`,
    });
  }

  // --- feeds ---------------------------------------------------------------
  const socketFactory = await nodeWebSocketFactory();
  const fetchFn = globalThis.fetch as unknown as FetchLike;

  const discovery = new GammaMarketDiscovery(config.polymarket, clock, fetchFn, logger.child('discovery'));
  const polymarket = new PolymarketFeed({
    config: config.polymarket,
    clock,
    logger: logger.child('polymarket'),
    socketFactory,
    discovery,
  });
  const chainlink = new ChainlinkFeed({
    config: config.chainlink,
    clock,
    logger: logger.child('chainlink'),
  });

  // Spot — the series the settlement TWAP averages. Taking it from Chainlink
  // puts both on one issuer, so the realised integral needs no basis
  // correction; Binance is only started when explicitly selected, and then it
  // is the only spot source, because mixing two venues' levels into one
  // integral would be worse than either alone.
  const feeds: DataFeed[] = [polymarket, chainlink];
  // Binance supplies the model's spot under the default wiring — 100ms depth,
  // against the oracle's 1 Hz. Started whenever it is the model's series.
  if (config.spotSource === 'binance') {
    feeds.push(
      new BinanceFeed({ config: config.binance, clock, logger: logger.child('binance'), socketFactory }),
    );
  }
  // Chainlink spot is subscribed whenever it is configured, whichever series
  // the model uses: it is the thing the settlement TWAP averages, so drawing it
  // is what makes the lag legible on the chart.
  if (config.chainlink.spotStreamId) {
    feeds.push(
      new ChainlinkFeed({
        config: { ...config.chainlink, settlementStreamId: config.chainlink.spotStreamId },
        clock,
        logger: logger.child('chainlink-spot'),
        sourceLabel: SPOT_SOURCE,
      }),
    );
  }
  const feed = new CompositeFeed(feeds, clock);

  // --- gateway -------------------------------------------------------------
  let registryRef: MarketRegistry | null = null;
  const gateway: ExchangeGateway =
    config.mode === 'live'
      ? new ClobGateway({
          config: config.polymarket,
          clock,
          logger: logger.child('clob'),
          // Built here and nowhere else: the key stays inside the signer, and
          // `liveModeBlockers` has already refused the run if it is missing.
          signer: createClobSigner({
            privateKey: config.polymarket.privateKey as string,
            funderAddress: config.polymarket.funderAddress,
            signatureType: config.polymarket.signatureType,
            tickSize: String(config.polymarket.tickSize) as '0.01',
          }),
          resolveToken: (marketId, outcome) => {
            const record = registryRef?.get(marketId);
            return outcome === 'YES' ? record?.market.yesTokenId : record?.market.noTokenId;
          },
          resolveOutcome: (assetId) => {
            for (const record of registryRef?.all() ?? []) {
              if (record.market.yesTokenId === assetId) return { marketId: record.market.id, outcome: 'YES' };
              if (record.market.noTokenId === assetId) return { marketId: record.market.id, outcome: 'NO' };
            }
            return undefined;
          },
        })
      : new PaperGateway({
          clock,
          // Take-or-skip only: this bot never rests an order, so the ladder and
          // reprice settings the paper gateway shares with the hedge bot are
          // irrelevant here and are pinned rather than inherited.
          execution: { ...DEFAULT_PAPER_EXECUTION },
          polymarket: config.polymarket,
          logger: logger.child('paper'),
        });

  const paper = gateway instanceof PaperGateway ? gateway : null;

  const bot = new LastEntryBot({
    config,
    clock,
    feed,
    gateway,
    logger: logger.child('bot'),
    // The same Chainlink stream, queried by timestamp. This is what lets a
    // restart join a window already in progress rather than sitting out until
    // the next one — the strike is a past value of a published series, so it is
    // recoverable even though we were not listening when it printed.
    resolveStrikeAt: async (tsMs) => (await chainlink.reportAt(tsMs / 1000))?.price ?? null,
    ...(paper ? { onBookForGateway: (book) => paper.onBook(book) } : {}),
  });
  registryRef = bot.registry;

  if (gateway instanceof ClobGateway) gateway.start();
  await bot.start();

  // --- dashboard -----------------------------------------------------------
  let dashboard: DashboardServer | null = null;
  if (config.dashboard.enabled) {
    dashboard = new DashboardServer({
      config: config.dashboard,
      state: new DashboardState({
        bot,
        journalLimit: config.dashboard.journalLimit,
        // The band the *active* mode can act in — contested runs wider than
        // decided, and marking the wrong one would shade the chart misleadingly.
        entryWindow: {
          minSec: gates.minSecondsToExpiry,
          maxSec: gates.maxSecondsToExpiry,
        },
        bucketSeconds: config.polymarket.bucketSeconds,
        twapWindowSec: config.twapWindowSec,
        mode: config.mode,
        liveLabel: config.strategyMode === 'contested' && config.contested.invertSide
          ? 'live — inverted (buys the opposite leg)'
          : 'live',
      }),
      clock,
      logger: logger.child('dashboard'),
      commands: { kill: (reason) => bot.kill(reason) },
      trails: {
        windowTrail: (close) => bot.windowTrail(close),
        shadowFills: (close) => bot.shadowFills(close),
        shadowTrail: (close) => bot.shadowWindowTrail(close),
        journalPage: (offset, limit) => bot.journalPage(offset, limit),
      },
    });
    // The dashboard is an observer, not a dependency. If it cannot bind, say so
    // loudly and keep trading — killing a live position because a UI port is
    // taken would be a far worse outcome than running blind.
    try {
      const { host, port } = await dashboard.start();
      const suffix = config.dashboard.authToken ? `/?token=${config.dashboard.authToken}` : '';
      process.stdout.write(`\n  Dashboard → http://${host}:${port}${suffix}\n\n`);
    } catch (err) {
      logger.error('dashboard failed to start — continuing without it', { error: String(err) });
      dashboard = null;
    }
  }

  // --- status line ---------------------------------------------------------
  const statusTimer = clock.setInterval(() => printStatus(bot, clock.now()), 1_000);

  // --- shutdown ------------------------------------------------------------
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write('\n');
    logger.warn('shutting down', { signal });
    clock.clearTimer(statusTimer);
    try {
      await bot.stop();
      await dashboard?.stop();
    } catch (err) {
      logger.error('shutdown error', { error: String(err) });
    }
    const s = bot.summary();
    process.stdout.write(
      `\n  ${s.windows} windows · ${s.traded} traded · ${s.wins}W/${s.losses}L · ` +
        `P&L $${s.netPnlUsd.toFixed(2)} after fees (fees $${s.feesUsd.toFixed(2)})\n` +
        `  model called ${s.lockedWindows} windows` +
        `${s.modelAccuracy === null ? '' : ` at ${(s.modelAccuracy * 100).toFixed(1)}% accuracy`}\n` +
        `  journal: ${config.journalPath}\n\n`,
    );
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error('unhandled rejection', { reason: String(reason) }));
  process.on('uncaughtException', (err) => {
    logger.error('uncaught exception', { error: String(err) });
    void shutdown('uncaughtException');
  });
}

/**
 * Execution settings for the paper venue.
 *
 * Pinned rather than taken from config because this bot only ever sends
 * crossing orders: the ladder, reprice and maker-fill knobs describe a
 * behaviour it does not have, and exposing them would suggest otherwise.
 */
const DEFAULT_PAPER_EXECUTION = {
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

/** One line, rewritten in place: what is about to happen. */
function printStatus(bot: LastEntryBot, now: number): void {
  const views = bot.currentViews();
  const risk = bot.riskStatus(now);
  const health = bot.trackerHealth(now);

  const parts: string[] = [];
  if (!health.ready) {
    parts.push('warming up (basis)');
  } else if (!bot.volatilityReady()) {
    parts.push('warming up (vol)');
  }

  const soonest = [...views].sort((a, b) => a.secondsToExpiry - b.secondsToExpiry)[0];
  if (soonest) {
    const t = `${soonest.secondsToExpiry.toFixed(0)}s`;
    if (soonest.lock) {
      const l = soonest.lock;
      const side = l.pUp >= 0.5 ? 'UP' : 'DOWN';
      parts.push(
        `${t} · ${(l.lockedFraction * 100).toFixed(0)}% banked · ${side} ` +
          `(margin $${l.marginUsd.toFixed(1)}, flip $${Math.abs(l.flipMoveUsd).toFixed(0)}) ` +
          `model ${(l.pUp * 100).toFixed(0)}% vs book ${soonest.marketImplied === null ? '--' : (soonest.marketImplied * 100).toFixed(0)}%`,
      );
      const blocked = soonest.decision?.blockedBy;
      if (soonest.heldShares > 0) parts.push(`HOLDING ${soonest.heldShares} ${soonest.heldOutcome}`);
      else if (blocked) parts.push(`— ${blocked}`);
    } else {
      parts.push(`${t} · no reading`);
    }
  } else {
    parts.push('no live window');
  }

  const s = bot.summary();
  const tail =
    `  |  ${s.traded}/${s.windows} traded · $${s.pnlUsd.toFixed(2)}` +
    (s.modelAccuracy === null ? '' : ` · model ${(s.modelAccuracy * 100).toFixed(0)}%`) +
    (risk.pausedMs > 0 ? ` · PAUSED ${Math.ceil(risk.pausedMs / 60_000)}m` : '');

  const line = `  ${parts.join(' ')}${tail}`;
  process.stdout.write(`\r\x1b[2K${line.slice(0, 200)}`);
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${String(err)}\n`);
  process.exitCode = 1;
});

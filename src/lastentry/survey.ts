#!/usr/bin/env node
/**
 * Survey past windows for near-ties — and measure whether the book gets caught.
 *
 *   npm run survey -- --hours=12 --near=5
 *
 * ### What this answers
 *
 * The strategy's premise is that when the settlement TWAP finishes close to
 * where it started, the outcome is decided by a hair — and the book, which
 * watches *spot*, is looking at a different number and reprices the wrong way.
 * Two things have to be true for that to be worth trading, and neither is
 * obvious in advance:
 *
 *  1. **Near-ties have to be common enough.** If `|X(T) - X(0)|` is almost
 *     always hundreds of dollars, every window is decided early, the book knows
 *     it, and there is nothing to take.
 *  2. **Spot has to disagree with the TWAP about the sign.** This is the actual
 *     edge. A window where spot says Up and the 30-second average settles Down
 *     is a window where anyone pricing off spot is wrong at the close.
 *
 * Both are measured here against real history rather than assumed.
 *
 * ### Both series come from Chainlink
 *
 * Spot is Chainlink's BTC/USD **spot** stream, not Binance. Same issuer, same
 * composition, same clock — one averaged over 30 seconds and one not — so the
 * difference between them is the TWAP's **lag** and nothing else. Measured
 * against Binance instead, the ~$67 venue basis swamps the comparison: an
 * earlier version of this tool did exactly that and reported "spot said UP" on
 * every window in the sample, including ones that settled $34 down.
 *
 * ### How
 *
 * A window's close instant **is** the next window's open instant, so N windows
 * need only N+1 boundary queries per stream rather than 2N. Queries run
 * concurrently: serially they cost ~172ms each, which makes a multi-day survey
 * an hour; at a concurrency of 16 the effective cost is ~16ms and the same
 * survey takes under a minute.
 *
 * Everything is point-in-time and exact — not a reconstruction, but the same
 * two series the venue and its participants were looking at.
 */

import { SystemClock } from '../core/clock.js';
import { createLogger } from '../core/logger.js';
import { ChainlinkFeed } from '../data/chainlink/chainlinkFeed.js';
import { loadLastEntryConfig } from './config.js';

interface WindowRow {
  readonly open: number;
  readonly close: number;
  /** X(0) — the strike. */
  readonly twapOpen: number;
  /** X(T) — the settlement value. */
  readonly twapClose: number;
  /** X(T) - X(0). Positive settles Up. */
  readonly marginUsd: number;
  /** Chainlink BTC/USD spot at the open and close instants. */
  readonly spotOpen: number | null;
  readonly spotClose: number | null;
  /**
   * What a spot-watcher would have concluded: `spot(T) - spot(0)`.
   *
   * Both terms are on the same series, so no basis enters. Comparing spot
   * against the *TWAP's* open looks like the same question but is not.
   */
  readonly spotMarginUsd: number | null;
  /** `spot(T) - X(T)` — how far the average was trailing at the close. */
  readonly lagUsd: number | null;
}

function parseArgs(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const [k, ...rest] = arg.slice(2).split('=');
    if (k) out[k] = rest.join('=') || 'true';
  }
  return out;
}

/**
 * Fetch one stream's value at every boundary, `concurrency` requests in flight.
 *
 * A hole in the stream becomes `null` rather than an exception: a multi-day
 * survey should report a gap, not abort on one.
 */
async function boundaryValues(
  feed: ChainlinkFeed,
  boundaries: readonly number[],
  concurrency: number,
  onProgress: (done: number) => void,
): Promise<(number | null)[]> {
  const out = new Array<number | null>(boundaries.length).fill(null);
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= boundaries.length) return;
      try {
        out[i] = (await feed.reportAt((boundaries[i] as number) / 1000))?.price ?? null;
      } catch {
        out[i] = null;
      }
      onProgress(++done);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out;
}

/**
 * First window that settled under the 30-second TWAP policy.
 *
 * `btc-updown-5m-1786060800` (2026-08-07 00:00:00 UTC) is the first market
 * carrying `cryptoMarketConfig.id = btc-5m-twap-30`; the window before it
 * resolves against Chainlink BTC/USD **spot**. Anything earlier is a different
 * contract and does not belong in this sample.
 */
const TWAP_POLICY_START_MS = 1_786_060_800_000;

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const usd = (x: number): string => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;

async function main(): Promise<void> {
  try {
    process.loadEnvFile('.env');
  } catch {
    // Credentials may come from the environment instead.
  }
  const args = parseArgs(process.argv.slice(2));
  const near = Number(args['near'] ?? 5);
  const concurrency = Number(args['concurrency'] ?? 16);
  const config = loadLastEntryConfig({ dashboard: { enabled: false } } as never);

  const clock = new SystemClock();
  const logger = createLogger({ level: 'error', json: false, scope: 'survey' });

  const spotStreamId = config.chainlink.spotStreamId ?? process.env.CHAINLINK_BTC_STREAM_ID ?? '';
  if (!spotStreamId) {
    process.stderr.write(
      '  CHAINLINK_BTC_STREAM_ID is not set — the spot stream is what makes this\n' +
        '  comparison basis-free. Set it, or the lag cannot be measured.\n',
    );
    process.exitCode = 1;
    return;
  }
  const twapFeed = new ChainlinkFeed({ config: config.chainlink, clock, logger });
  const spotFeed = new ChainlinkFeed({
    config: { ...config.chainlink, settlementStreamId: spotStreamId },
    clock,
    logger,
  });

  const bucketMs = config.polymarket.bucketSeconds * 1000;
  // End one window in the past: the current one has not closed, and the oracle
  // has no report for an instant it has not reached.
  const end = Math.floor((clock.now() - bucketMs) / bucketMs) * bucketMs;
  // Default to the entire TWAP-policy era; --hours or --since narrow it.
  let start = TWAP_POLICY_START_MS;
  if (args['hours']) start = end - Number(args['hours']) * 3600_000;
  if (args['since']) {
    const parsed = Date.parse(args['since'] as string);
    if (Number.isFinite(parsed)) start = parsed;
  }
  start = Math.max(start, TWAP_POLICY_START_MS);
  start = Math.floor(start / bucketMs) * bucketMs;

  const count = Math.max(1, Math.round((end - start) / bucketMs));
  const boundaries = Array.from({ length: count + 1 }, (_, i) => start + i * bucketMs);

  process.stdout.write(
    `\n  Surveying ${count} windows under the 30s-TWAP settlement policy\n` +
      `  ${new Date(start).toISOString()} → ${new Date(end).toISOString()}` +
      `  (${((end - start) / 86_400_000).toFixed(1)} days)\n` +
      `  ${(count + 1) * 2} oracle queries across two Chainlink streams, ${concurrency} in flight.\n\n`,
  );

  const total = (count + 1) * 2;
  let done = 0;
  const tick = (): void => {
    done++;
    if (done % 100 === 0 || done === total) {
      process.stdout.write(`\r  fetched ${done}/${total}…`);
    }
  };

  const [twapAt, spotAt] = await Promise.all([
    boundaryValues(twapFeed, boundaries, concurrency, tick),
    boundaryValues(spotFeed, boundaries, concurrency, tick),
  ]);
  process.stdout.write('\r' + ' '.repeat(48) + '\r');

  const rows: WindowRow[] = [];
  for (let i = 0; i < count; i++) {
    const twapOpen = twapAt[i];
    const twapClose = twapAt[i + 1];
    if (twapOpen === null || twapOpen === undefined) continue;
    if (twapClose === null || twapClose === undefined) continue;
    const spotOpen = spotAt[i] ?? null;
    const spotClose = spotAt[i + 1] ?? null;
    const open = boundaries[i] as number;
    rows.push({
      open,
      close: open + bucketMs,
      twapOpen,
      twapClose,
      marginUsd: twapClose - twapOpen,
      spotOpen,
      spotClose,
      spotMarginUsd: spotClose === null || spotOpen === null ? null : spotClose - spotOpen,
      lagUsd: spotClose === null ? null : spotClose - twapClose,
    });
  }

  if (rows.length === 0) {
    process.stdout.write('  no windows recovered — check the oracle credentials\n\n');
    return;
  }
  report(rows, near);
}

function report(rows: readonly WindowRow[], near: number): void {
  const out: string[] = [];
  const abs = rows.map((r) => Math.abs(r.marginUsd)).sort((a, b) => a - b);
  const q = (p: number): number => abs[Math.min(abs.length - 1, Math.floor(p * abs.length))] ?? 0;

  out.push(`  ${rows.length} windows recovered\n`);

  // -- 1. how decided is a typical window? ----------------------------------
  out.push('  SETTLEMENT MARGIN  |X(T) − X(0)|  — how close each window finished');
  out.push(`    median ${usd(q(0.5))}   p25 ${usd(q(0.25))}   p75 ${usd(q(0.75))}   max ${usd(q(1))}`);
  for (const t of [2, 5, 10, 20, 50]) {
    const n = abs.filter((x) => x <= t).length;
    const bar = '█'.repeat(Math.round((n / rows.length) * 40));
    out.push(`    within $${String(t).padStart(2)}:  ${String(n).padStart(4)}  ${pct(n / rows.length).padStart(6)}  ${bar}`);
  }
  out.push('');

  // -- 2. does spot disagree with the TWAP? ---------------------------------
  // This is the edge. A disagreement means anyone pricing off spot at the close
  // had the wrong side, and the settlement series did not follow them.
  const withSpot = rows.filter((r) => r.spotMarginUsd !== null);
  const flips = withSpot.filter((r) => Math.sign(r.marginUsd) !== Math.sign(r.spotMarginUsd as number));
  const lags = rows.map((r) => r.lagUsd).filter((x): x is number => x !== null).map(Math.abs).sort((a, b) => a - b);
  if (lags.length > 0) {
    const lq = (p: number): number => lags[Math.min(lags.length - 1, Math.floor(p * lags.length))] ?? 0;
    out.push('  TWAP LAG  |spot(T) − X(T)|  — both Chainlink, so this is lag, not basis');
    out.push(`    median ${usd(lq(0.5))}   p75 ${usd(lq(0.75))}   p95 ${usd(lq(0.95))}   max ${usd(lq(1))}`);
    out.push('');
  }

  out.push('  SPOT vs SETTLEMENT — Chainlink spot vs Chainlink 30s TWAP, each open-to-close');
  if (withSpot.length === 0) {
    out.push('    no spot data recovered');
  } else {
    out.push(`    ${flips.length}/${withSpot.length} = ${pct(flips.length / withSpot.length)} of windows settled against spot`);
    const nearRows = withSpot.filter((r) => Math.abs(r.marginUsd) <= near);
    const nearFlips = nearRows.filter((r) => Math.sign(r.marginUsd) !== Math.sign(r.spotMarginUsd as number));
    if (nearRows.length > 0) {
      out.push(
        `    inside $${near} of a tie: ${nearFlips.length}/${nearRows.length} = ` +
          `${pct(nearFlips.length / nearRows.length)} settled against spot`,
      );
    }
    const wideRows = withSpot.filter((r) => Math.abs(r.marginUsd) > near);
    const wideFlips = wideRows.filter((r) => Math.sign(r.marginUsd) !== Math.sign(r.spotMarginUsd as number));
    if (wideRows.length > 0) {
      out.push(
        `    beyond $${near}:          ${wideFlips.length}/${wideRows.length} = ` +
          `${pct(wideFlips.length / wideRows.length)} settled against spot`,
      );
    }
  }
  out.push('');

  // -- 3. the near-ties themselves ------------------------------------------
  const nearest = [...rows].sort((a, b) => Math.abs(a.marginUsd) - Math.abs(b.marginUsd)).slice(0, 12);
  out.push(`  CLOSEST WINDOWS  (smallest |X(T) − X(0)|)`);
  out.push('    close (UTC)        X(0)         X(T)       margin   settled   spot said');
  for (const r of nearest) {
    const settled = r.marginUsd >= 0 ? 'UP  ' : 'DOWN';
    const said = r.spotMarginUsd === null ? '—' : r.spotMarginUsd >= 0 ? 'UP' : 'DOWN';
    const disagree =
      r.spotMarginUsd !== null && Math.sign(r.marginUsd) !== Math.sign(r.spotMarginUsd) ? '  ← flip' : '';
    out.push(
      `    ${new Date(r.close).toISOString().slice(11, 19)}   ` +
        `${r.twapOpen.toFixed(2).padStart(10)}  ${r.twapClose.toFixed(2).padStart(10)}  ` +
        `${usd(r.marginUsd).padStart(8)}   ${settled}   ` +
        `${(r.spotMarginUsd === null ? '—' : usd(r.spotMarginUsd)).padStart(9)}  ${said}${disagree}`,
    );
  }
  out.push('');
  out.push(
    `  A near-tie is where the book is least sure and the lock-in resolves latest —\n` +
      `  the flip move is |margin| × h/tau, so even a ${usd(2)} margin needs a ${usd(20)}\n` +
      `  average reversal with 3 seconds left.`,
  );
  out.push('');
  process.stdout.write(`${out.join('\n')}\n`);
}

void main().catch((err: unknown) => {
  process.stderr.write(`survey failed: ${String(err)}\n`);
  process.exitCode = 1;
});

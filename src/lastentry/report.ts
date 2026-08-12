#!/usr/bin/env node
/**
 * Score a last-entry journal.
 *
 *   npm run lastentry:report -- --journal=./out/lastentry-journal.jsonl
 *
 * The journal is the only evidence that will ever exist about whether this
 * strategy works (the venue deletes each window's book at resolution), so this
 * reads it back and asks the three questions that matter, in order:
 *
 *  1. **Is the model right?** Directional accuracy over every window it
 *     committed on, traded or not. This is a property of the lock-in maths and
 *     the settlement reconstruction alone.
 *  2. **Is it calibrated?** Bucketed model probability against realised
 *     frequency. A model that says 97% and is right 80% of the time is not
 *     slightly wrong — at these prices it is ruinous, because entries fill near
 *     0.90 and a loss is 10-20x a win.
 *  3. **Did trading it make money?** Realised P&L after fees, which is a
 *     different question again: the model can be right on windows where the
 *     book never offered a price worth taking.
 *
 * The gap between (1) and (3) is the strategy's real subject. A high accuracy
 * with no trades means the book is efficient and there is nothing here; a high
 * accuracy with trades and negative P&L means the losses are landing on the
 * expensive side, which no win rate can offset on its own.
 */

import { existsSync, readFileSync } from 'node:fs';
import type { JournalEntry } from './journal.js';

function parseArgs(argv: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const [key, ...rest] = arg.slice(2).split('=');
    if (key) out[key] = rest.join('=') || 'true';
  }
  return out;
}

function load(path: string): JournalEntry[] {
  if (!existsSync(path)) {
    process.stderr.write(`no journal at ${path}\n`);
    process.exit(1);
  }
  const out: JournalEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as JournalEntry);
    } catch {
      // A truncated final line is normal if the process was killed mid-write.
      process.stderr.write('skipping malformed journal line\n');
    }
  }
  return out;
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const usd = (x: number): string => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;

/**
 * Wilson score interval — a normal approximation is not usable here.
 *
 * Sample sizes are small (a five-minute market yields ~288 windows a day, and
 * only a fraction are locked) and the proportions sit near 1, exactly where the
 * normal interval runs past 100% and understates the downside.
 */
function wilson(successes: number, n: number, z = 1.96): [number, number] {
  if (n === 0) return [0, 1];
  const p = successes / n;
  const d = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (centre - spread) / d), Math.min(1, (centre + spread) / d)];
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const path = args['journal'] ?? './out/lastentry-journal.jsonl';
  const entries = load(path);

  if (entries.length === 0) {
    process.stdout.write('journal is empty — nothing to score yet\n');
    return;
  }

  const committed = entries.filter((e) => e.modelCorrect !== null);
  const correct = committed.filter((e) => e.modelCorrect === true).length;
  const traded = entries.filter((e) => e.traded);
  const wins = traded.filter((e) => e.pnlUsd > 0);
  const losses = traded.filter((e) => e.pnlUsd < 0);
  const pnl = traded.reduce((a, e) => a + e.pnlUsd, 0);
  const fees = traded.reduce((a, e) => a + e.feesUsd, 0);

  const first = entries[0];
  const last = entries[entries.length - 1];
  const span =
    first && last ? `${first.closedAt} → ${last.closedAt}` : 'n/a';

  const out: string[] = [];
  out.push('');
  out.push(`  Last-entry journal — ${path}`);
  out.push(`  ${entries.length} windows · ${span}`);
  out.push('');

  // -- 1. is the model right? ------------------------------------------------
  // Note this scores the model's *directional call*, which is the right metric
  // only when the bot buys the side the model favours. In contested mode it
  // buys whichever side is cheap, so a window can appear here as "correct"
  // while the position lost — the POSITIONS block below is the one that counts.
  out.push('  MODEL — direction, over every window it committed on');
  if (committed.length === 0) {
    out.push('    never committed to a side — no lock-in cleared the gates');
  } else {
    const [lo, hi] = wilson(correct, committed.length);
    out.push(`    ${correct}/${committed.length} correct = ${pct(correct / committed.length)}   95% CI [${pct(lo)}, ${pct(hi)}]`);
    // The bar is not 50%. Entries fill near 0.90, so break-even accuracy is
    // roughly the entry price — being right 85% of the time while paying 0.90
    // loses money steadily.

  }
  out.push('');

  // -- 2. is it calibrated? --------------------------------------------------
  out.push('  CALIBRATION — model probability vs realised frequency');
  const buckets: { lo: number; hi: number; n: number; hit: number }[] = [
    { lo: 0.5, hi: 0.8, n: 0, hit: 0 },
    { lo: 0.8, hi: 0.9, n: 0, hit: 0 },
    { lo: 0.9, hi: 0.95, n: 0, hit: 0 },
    { lo: 0.95, hi: 1.01, n: 0, hit: 0 },
  ];
  for (const e of committed) {
    if (e.pUp === null) continue;
    // Fold both sides onto "probability the model assigned to its own call".
    const conviction = Math.max(e.pUp, 1 - e.pUp);
    const b = buckets.find((x) => conviction >= x.lo && conviction < x.hi);
    if (!b) continue;
    b.n++;
    if (e.modelCorrect) b.hit++;
  }
  const any = buckets.some((b) => b.n > 0);
  if (!any) {
    out.push('    not enough committed windows to bucket');
  } else {
    for (const b of buckets) {
      if (b.n === 0) continue;
      const realised = b.hit / b.n;
      const [lo, hi] = wilson(b.hit, b.n);
      const flag = realised < b.lo ? '  <-- overconfident' : '';
      out.push(
        `    model ${pct(b.lo)}-${pct(Math.min(b.hi, 1))}:  ${b.hit}/${b.n} = ${pct(realised)}` +
          `  CI [${pct(lo)}, ${pct(hi)}]${flag}`,
      );
    }
  }
  out.push('');

  // -- 3. did the positions beat their own price? ---------------------------
  // The decisive number, and the one that is meaningless without its bar: a
  // 40% win rate is excellent at an entry of 0.20 and ruinous at 0.85.
  const scored = traded.filter((e) => e.tradedSideWon !== null);
  const won = scored.filter((e) => e.tradedSideWon === true).length;
  const cost = traded.reduce((a, e) => a + (e.avgPrice ?? 0) * e.shares, 0);
  const sharesTotal = traded.reduce((a, e) => a + e.shares, 0);
  const breakEven = sharesTotal === 0 ? null : cost / sharesTotal;
  out.push('  POSITIONS — win rate against the price paid');
  if (scored.length === 0) {
    out.push('    no positions have settled yet');
  } else {
    const rate = won / scored.length;
    const [lo, hi] = wilson(won, scored.length);
    out.push(`    ${won}/${scored.length} settled true = ${pct(rate)}   95% CI [${pct(lo)}, ${pct(hi)}]`);
    if (breakEven !== null) {
      const verdict =
        lo > breakEven ? 'ahead of break-even with confidence'
          : hi < breakEven ? 'BEHIND break-even with confidence'
          : 'inconclusive — the interval straddles break-even';
      out.push(`    break-even is the average entry price: ${pct(breakEven)}`);
      out.push(`    ${verdict}`);
    }
  }
  out.push('');

  out.push('  TRADING');
  out.push(`    traded ${traded.length}/${entries.length} windows · ${wins.length}W / ${losses.length}L`);
  if (traded.length > 0) {
    const avgWin = wins.length > 0 ? wins.reduce((a, e) => a + e.pnlUsd, 0) / wins.length : 0;
    const avgLoss = losses.length > 0 ? losses.reduce((a, e) => a + e.pnlUsd, 0) / losses.length : 0;
    out.push(`    P&L ${usd(pnl)} net · fees ${usd(fees)} · gross ${usd(pnl + fees)}`);
    out.push(`    average win ${usd(avgWin)} · average loss ${usd(avgLoss)}`);
    if (losses.length > 0 && avgWin > 0) {
      out.push(`    a loss costs ${(Math.abs(avgLoss) / avgWin).toFixed(1)}x a win`);
    }
  }
  out.push('');

  // -- why it stood down -----------------------------------------------------
  const blocked = new Map<string, number>();
  for (const e of entries) {
    if (e.traded || !e.blockedBy) continue;
    // Collapse the numbers out so reasons group.
    const key = e.blockedBy.replace(/-?[0-9]+\.?[0-9]*/g, 'N');
    blocked.set(key, (blocked.get(key) ?? 0) + 1);
  }
  if (blocked.size > 0) {
    out.push('  DECLINED — why no trade');
    for (const [reason, n] of [...blocked.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      out.push(`    ${String(n).padStart(4)}  ${reason}`);
    }
    out.push('');
  }

  const suspect = entries.filter((e) => e.suspect).length;
  if (suspect > 0) {
    out.push(`  ${suspect} window(s) refused as implausible — check the strike source on those`);
    out.push('');
  }

  process.stdout.write(`${out.join('\n')}\n`);
}

main();

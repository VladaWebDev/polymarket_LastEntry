/**
 * Configuration for the last-entry bot.
 *
 * Separate from `src/config` on purpose. That one describes a market-neutral
 * hedging bot and carries ~90 knobs for feature weights, ladders, drift blends,
 * quote repricing and inventory targets — none of which this bot has, because
 * it does not forecast, quote, or hedge. Sharing the file would mean shipping a
 * config where most fields are inert and an operator cannot tell which.
 *
 * What *is* shared is the transport layer — the Binance, Polymarket and
 * Chainlink client configs — because those describe the venues, not the
 * strategy, and there is exactly one correct value for each.
 *
 * Precedence: defaults < JSON file (`--config`) < environment variables.
 */

import {
  DEFAULT_BINANCE,
  DEFAULT_CHAINLINK,
  DEFAULT_POLYMARKET,
  mergeConfig,
  unknownKeys,
  type BinanceConfig,
  type ChainlinkConfig,
  type DeepPartial,
  type PolymarketConfig,
} from '../config/venues.js';
import type { ContestedEntryConfig } from '../strategy/contestedEntry.js';
import type { ShadowMode } from './shadow.js';
import type { LateEntryConfig } from '../strategy/lateEntry.js';

/** Volatility estimation. The model needs one number; this produces it. */
export interface VolatilityConfig {
  /** Half-life of the realised-variance EWMA, in seconds. */
  readonly halfLifeSec: number;
  /** Sampling interval for log returns, in ms. */
  readonly sampleMs: number;
  readonly minPerSqrtSec: number;
  readonly maxPerSqrtSec: number;
  /**
   * Multiplier on the estimate before it is used.
   *
   * `z` scales as `1/sigma`, so an underestimate manufactures confidence and
   * trades against a correctly priced book, while an overestimate only costs
   * missed entries. Lean to the side that loses money slowly.
   */
  readonly safetyMultiplier: number;
}

/** Money at risk, and what stops it. */
export interface MoneyConfig {
  readonly bankrollUsd: number;
  /**
   * Hard ceiling on per-window notional when trading real money.
   *
   * Deliberately separate from the strategy's own `maxNotionalUsd`, and much
   * smaller: that one is tuned against whatever the backtest last said, and a
   * tuning session should not be able to raise the amount of real money at
   * risk as a side effect. Live mode refuses to start if the strategy's cap
   * exceeds this.
   */
  readonly maxLiveNotionalUsd: number;
  /**
   * Fallback Kelly fraction, used when `strategy.kellyFraction` is 0.
   *
   * The per-window caps live on `strategy` with the rest of the trade's
   * parameters; what stays here is session-level — how much the whole day may
   * lose before the bot stops.
   */
  readonly kellyFraction: number;
  /** Stop opening new positions once the session is down this much. */
  readonly maxDailyLossUsd: number;
  /**
   * Consecutive losing windows that trigger a pause.
   *
   * This strategy's losses arrive in runs, not singly: the thing that makes it
   * wrong — a bad strike, a broken basis, a venue rule change — is persistent,
   * not random. A streak is the earliest observable signal of that.
   */
  readonly maxConsecutiveLosses: number;
  /** How long new entries are paused after a streak, in ms. */
  readonly lossCooldownMs: number;
}

/**
 * The operator console.
 *
 * Bound to loopback by default and gated by an optional shared token, because
 * the page carries a control that stops a live trading bot. `enabled: false`
 * runs the bot headless with the terminal status line only.
 */
export interface DashboardSettings {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
  /** Snapshot push interval, in ms. Matches the decision loop by default. */
  readonly pushIntervalMs: number;
  /** Resolved windows retained in the payload. */
  readonly journalLimit: number;
  /** Optional shared secret, required as `?token=` on every request. */
  readonly authToken?: string;
}

export interface LastEntryBotConfig {
  readonly mode: 'paper' | 'live';
  /** Decision loop interval, in ms. */
  readonly loopIntervalMs: number;
  /**
   * `h` — the averaging window of the settlement series, in seconds.
   *
   * A property of the Chainlink stream, not a preference: it must match the
   * feed `chainlink.settlementStreamId` points at, or every realised integral
   * is taken over the wrong interval.
   */
  readonly twapWindowSec: number;
  /**
   * How long the intent to enter must stand before an order is allowed out.
   *
   * The model re-derives its view 4x a second from a reconstructed average,
   * and that reconstruction carries ~$1 of noise at the median and $5.90 at
   * the 95th percentile — enough for a window to qualify on one tick and stop
   * qualifying on the next. Without a settling period the bot acts on whichever
   * tick happened to cross the line, which is the tick most likely to have been
   * noise rather than signal.
   *
   * The clock runs on the *side* as well as the state: if the intended outcome
   * flips, the view did not hold, and the timer restarts from zero.
   */
  readonly minStableMs: number;
  /**
   * Explicit acknowledgement that this run may spend real money.
   *
   * Required by {@link liveModeBlockers} in live mode and ignored otherwise.
   * `mode` alone is not enough: it is settable from a config file, and a stale
   * one should not be able to start a live session on its own.
   */
  readonly liveConfirmed: boolean;
  /**
   * A second contested configuration, evaluated on every tick but never traded.
   *
   * The overrides are merged over the live `contested` block, so the shadow
   * differs from the live strategy in exactly the fields named here and in no
   * others — which is what makes a difference in their results attributable to
   * those fields rather than to two configurations that drifted apart.
   */
  readonly shadow: {
    readonly enabled: boolean;
    /** Shown on the dashboard beside the live figures. */
    readonly label: string;
    /**
     * `config` runs the planner with `overrides`; `mirror` takes the other
     * side of every live entry. They answer different questions — see
     * {@link ShadowMode}.
     */
    readonly mode: ShadowMode;
    /**
     * Whether the shadow's gates track the live strategy's.
     *
     * True merges `overrides` over whatever `contested` currently holds, so a
     * change to the live gates moves the shadow with it. That is right when
     * the shadow is a *variant* of live and the point is to isolate one field.
     *
     * False merges them over the shipped defaults instead, leaving the shadow
     * fixed while the live side is retuned. That is what a **baseline** needs:
     * a comparison is worthless if both sides move whenever one is adjusted.
     */
    readonly inheritLive: boolean;
    /** Only consulted in `config` mode. */
    readonly overrides: Partial<ContestedEntryConfig>;
  };
  /**
   * Which series the **model** integrates as spot — the underlying the
   * settlement TWAP averages.
   *
   *  - `binance` (default) — the reference exchange's depth mid, arriving every
   *    100ms. Far denser than the oracle's 1 Hz poll, which matters because the
   *    realised integral is a time integral: resolution is information. It sits
   *    ~$67 from the Chainlink level, so `SettlementTracker` measures that basis
   *    against a trailing mean and subtracts it continuously.
   *  - `chainlink` — the oracle's own spot stream. No basis to correct, but 1 Hz
   *    and ~2s behind, so the integral is coarser and the freshness gate has to
   *    be loosened to match.
   *
   * Chainlink spot is subscribed either way whenever `spotStreamId` is set: it
   * is drawn on the chart so the TWAP's lag is visible against the series it
   * actually averages, and that display role is independent of which series
   * feeds the model.
   */
  readonly spotSource: 'chainlink' | 'binance';
  /**
   * Fat-tail mixture: weight and width of the wide component.
   *
   * A Gaussian is most overconfident exactly where this bot operates — far out
   * in `z` — so a two-component mixture pulls extreme probabilities back toward
   * 0.5. It is a second line behind `strategy.maxProbability`, which is a hard
   * cap rather than a distributional correction.
   */
  readonly tailWeight: number;
  readonly tailWidth: number;
  /**
   * Which trade the bot runs.
   *
   *  - `contested` — buy the side the book abandoned while the outcome is still
   *    a coin flip. Entries fill at 0.15–0.35, break-even accuracy is the entry
   *    price, and a win pays several times a loss.
   *  - `decided` — buy the outcome the settlement average has already committed
   *    to, when the book has not repriced. Entries fill at 0.85–0.95 and need
   *    ~90% accuracy to break even.
   *
   * They are opposite bets on the same measurement and must not run together:
   * one wants `|z|` large, the other wants it small, and a market cannot be
   * both. Defaults to `contested` — the better payoff shape, and the one the
   * near-tie data supports.
   */
  readonly strategyMode: 'contested' | 'decided';
  /** Gates for `strategyMode: 'contested'`. */
  readonly contested: ContestedEntryConfig;
  /** Gates for `strategyMode: 'decided'`. */
  readonly strategy: LateEntryConfig;
  readonly volatility: VolatilityConfig;
  readonly money: MoneyConfig;
  /**
   * Where each window's decision and outcome is appended, as JSONL.
   *
   * Not optional telemetry: a window's book is deleted at resolution and the
   * decision is made in a few seconds, so if it is not written down as it
   * happens there is no way to score the strategy afterwards. This file is the
   * only evidence that will ever exist about whether the thing works.
   */
  readonly journalPath: string;
  /**
   * Where the per-window decision trail is kept.
   *
   * Separate from the journal because it is bulky, is only ever read back
   * whole, and is expendable: losing it costs an explanation of one window,
   * not the ability to score the session.
   */
  readonly trailPath: string;
  /**
   * Where the shadow's per-window results are kept.
   *
   * Its own file because it is a hypothetical: mixing it into the journal
   * would put trades that never happened into the record of trades that did.
   */
  readonly shadowPath: string;
  /**
   * Where the shadow's per-second decision trail is kept.
   *
   * Its own file for the same reason `trailPath` is separate from the journal:
   * bulky, read back only for the one window being inspected, and expendable.
   * Without it a restart leaves every earlier window showing the live side's
   * ticks and nothing for the shadow.
   */
  readonly shadowTrailPath: string;
  readonly dashboard: DashboardSettings;
  /** Transport — these describe the venues, not the strategy. */
  readonly binance: BinanceConfig;
  readonly polymarket: PolymarketConfig;
  readonly chainlink: ChainlinkConfig;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly jsonLogs: boolean;
}

export const DEFAULT_LAST_ENTRY_CONFIG: LastEntryBotConfig = Object.freeze({
  mode: 'paper',
  loopIntervalMs: 250,
  // 30s: a property of the Chainlink stream the venue settles on, established
  // by scoring both candidate rules against ten resolved markets (10/10 for
  // "TWAP at close >= TWAP at open" vs 7/10 for the window-average rule).
  twapWindowSec: 60,
  minStableMs: 0,
  liveConfirmed: false,
  shadow: {
    enabled: true,
    // Over 71h of recorded tape this was the difference between -$2,599 and
    // +$3,624: an unreachable surcharge for trading against the model's own
    // margin, which forbids those entries outright. Running it as a shadow is
    // how that gets confirmed forward rather than on the tape that suggested it.
    // The direct test of the live strategy: if it is worse than a coin flip,
    // its exact inverse should beat one — after paying the spread and the fee
    // on the other leg, which is what makes this a real question rather than
    // an arithmetic identity.
    label: 'reverse of live',
    mode: 'mirror',
    inheritLive: true,
    overrides: {},
  },
  spotSource: 'binance',
  tailWeight: 0.12,
  tailWidth: 2.2,
  strategyMode: 'contested',
  contested: {
    enabled: true,
    minSecondsToExpiry: 20,
    // The last minute, not just the averaging window.
    //
    // Beyond `twapWindowSec` nothing of X(T) is realised yet, so `E[X(T)]`
    // reduces to `S(t)` — but that is a *legitimate forecast*, not ignorance:
    // at 60s out with spot $20 above the strike the model reports 97% and
    // agrees with a confident book. So `maxLockZ` still selects genuinely
    // undecided windows out here, and it selects more of them, because the
    // standard deviation is larger ($8.03 at 60s vs the $2.50 floor inside the
    // window) and a wider band of margins counts as a coin flip.
    //
    // What this does *not* inherit is the lock-in advantage: with no realised
    // part, the model has no information the book lacks beyond pricing the
    // right contract. The edge out here is that the book compares spot to
    // spot-at-open while the contract compares the TWAP to TWAP-at-open.
    maxSecondsToExpiry: 65,
    // Nothing needs to be banked: outside the averaging window the model is a
    // forecast, and requiring a realised fraction would exclude the whole band.
    minLockedFraction: 0,
    minCoverage: 0.98,
    // |z| <= 1.2 keeps the model's own probability inside roughly 0.12-0.88 —
    // undecided enough that the book pricing a side at 0.15 is a claim the
    // measurement does not support.
    maxLockZ: 1.2,
    maxMarginUsd: 1,
    minMarginUsd: 0,
    invertSide: false,
    // Above this the standing side would need a move large enough to be
    // unlikely, and the window is not really contested.
    maxFlipMoveUsd: 40,
    minEdge: 0.10,
    // Buying the side the settlement average is leaning away from is a stronger
    // claim than buying the side it already favours, so it costs 5c more edge.
    againstMarginExtraEdge: 0.05,
    // Break-even accuracy equals the entry price, so this caps how often the
    // model has to be right — and caps the loss per share at the same time.
    maxEntryPrice: 0.40,
    maxSpread: 0.12,
    // Tuned for Binance's 100ms depth stream, where a 1.5s hole really is a
    // dead feed. The Chainlink spot stream cannot meet this — measured median
    // age 2.07s, p90 3.05s — so `validateLastEntryConfig` refuses that pairing
    // rather than letting it silently reject every tick.
    maxForecastAgeMs: 1_500,
    maxSettlementAgeMs: 5_000,
    // Both series now come from one issuer, so this should sit near zero; it is
    // a check that they really are the same index, not a venue correction.
    maxBasisDriftUsd: 3,
    sdFloorUsd: 2.5,
    maxProbability: 0.97,
    minReentryMs: 1_500,
    kellyFraction: 0.10,
    // Sized in dollars, not shares: at 0.15 a share cap tuned for 0.90 entries
    // would permit six times the risk.
    maxSharesPerMarket: 1_500,
    maxNotionalUsd: 150,
    holdToSettlement: true,
  },
  strategy: {
    // This bot exists only to run this trade; a disabled default would be a
    // program that does nothing. The safety is `mode: paper`, not a dead flag.
    enabled: true,
    requireTwapSettlement: true,
    minSecondsToExpiry: 2.5,
    // 20s left of a 30s window means a third of the average is already banked;
    // `minLockedFraction` agrees so the two gates bind together.
    maxSecondsToExpiry: 20,
    minLockedFraction: 0.33,
    minCoverage: 0.98,
    minLockZ: 3,
    minMarginUsd: 5,
    minFlipMoveUsd: 15,
    minEdge: 0.05,
    maxBelievableEdge: 0.35,
    maxSpread: 0.12,
    maxForecastAgeMs: 1_500,
    // The oracle only carries the basis and the strike, both slow or fixed,
    // while Binance carries the path — so it tolerates more staleness. Measured
    // live, the Chainlink poll gaps past 3s occasionally.
    maxSettlementAgeMs: 5_000,
    // ~20x the worst single observation in 576 live samples (p99 $0.14).
    maxBasisDriftUsd: 3,
    sdFloorUsd: 2.5,
    maxProbability: 0.97,
    minReentryMs: 1_500,
    kellyFraction: 0.15,
    maxSharesPerMarket: 60,
    maxNotionalUsd: 300,
    holdToSettlement: true,
  },
  volatility: {
    halfLifeSec: 120,
    sampleMs: 1_000,
    minPerSqrtSec: 2e-5,
    maxPerSqrtSec: 3e-3,
    safetyMultiplier: 1.35,
  },
  money: {
    bankrollUsd: 10_000,
    kellyFraction: 0.15,
    maxDailyLossUsd: 500,
    maxLiveNotionalUsd: 5,
    maxConsecutiveLosses: 4,
    lossCooldownMs: 900_000,
  },
  journalPath: './out/lastentry-journal.jsonl',
  trailPath: './out/lastentry-trails.jsonl',
  shadowPath: './out/lastentry-shadow.jsonl',
  shadowTrailPath: './out/lastentry-shadow-trails.jsonl',
  dashboard: {
    enabled: true,
    host: '127.0.0.1',
    port: 8899,
    pushIntervalMs: 250,
    journalLimit: 60,
    // Present-but-undefined so `unknownKeys` accepts it; see venues.ts.
    authToken: undefined,
  },
  binance: DEFAULT_BINANCE,
  polymarket: DEFAULT_POLYMARKET,
  chainlink: DEFAULT_CHAINLINK,
  logLevel: 'info',
  jsonLogs: false,
} satisfies LastEntryBotConfig);

const bool = (v: string | undefined): boolean | undefined =>
  v === undefined ? undefined : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

const num = (v: string | undefined): number | undefined => {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

export function lastEntryConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DeepPartial<LastEntryBotConfig> {
  return {
    mode: env.LE_MODE as LastEntryBotConfig['mode'] | undefined,
    logLevel: env.LOG_LEVEL as LastEntryBotConfig['logLevel'] | undefined,
    journalPath: env.LE_JOURNAL_PATH,
    trailPath: env.LE_TRAIL_PATH,
    shadowPath: env.LE_SHADOW_PATH,
    shadowTrailPath: env.LE_SHADOW_TRAIL_PATH,
    dashboard: {
      enabled: bool(env.DASHBOARD_ENABLED),
      host: env.DASHBOARD_HOST,
      port: num(env.DASHBOARD_PORT),
      authToken: env.DASHBOARD_TOKEN,
    },
    strategy: {
      minEdge: num(env.LE_MIN_EDGE),
      minFlipMoveUsd: num(env.LE_MIN_FLIP_USD),
      minMarginUsd: num(env.LE_MIN_MARGIN_USD),
      minLockZ: num(env.LE_MIN_LOCK_Z),
      maxNotionalUsd: num(env.LE_MAX_NOTIONAL_USD),
      maxSharesPerMarket: num(env.LE_MAX_SHARES),
    },
    money: {
      bankrollUsd: num(env.LE_BANKROLL_USD),
      maxDailyLossUsd: num(env.LE_MAX_DAILY_LOSS_USD),
    },
    binance: { symbol: env.BINANCE_SYMBOL },
    polymarket: {
      seriesSlug: env.PM_SERIES_SLUG,
      apiKey: env.PM_API_KEY,
      apiSecret: env.PM_API_SECRET,
      apiPassphrase: env.PM_API_PASSPHRASE,
      privateKey: env.PM_PRIVATE_KEY,
      funderAddress: env.PM_FUNDER_ADDRESS,
      signatureType: num(env.PM_SIGNATURE_TYPE),
    },
    chainlink: {
      restUrl: env.CHAINLINK_REST_URL,
      wsUrl: env.CHAINLINK_WS_URL,
      apiKey: env.CHAINLINK_API_KEY,
      userSecret: env.CHAINLINK_USER_SECRET,
      // The 60s stream, because that is what the venue settles on. Its own
      // market description names the source: `btc-usd-twap-60s-streams`.
      // Running the 30s stream instead disagreed with the venue on 5 of 45
      // recent windows — all of them near-ties, which is the only regime this
      // bot trades, so it scored 23% of its own positions backwards.
      settlementStreamId: env.CHAINLINK_BTC_TWAP60S_STREAM_ID ?? env.CHAINLINK_BTC_TWAP30S_STREAM_ID,
      spotStreamId: env.CHAINLINK_BTC_STREAM_ID,
      pollMs: num(env.CHAINLINK_POLL_MS),
    },
  };
}

/**
 * Validate the invariants that would otherwise fail confusingly at runtime, or
 * — worse — not fail at all and simply never trade.
 */
/**
 * Everything that must be true before this bot may spend real money.
 *
 * Separate from {@link validateLastEntryConfig} because the cost of being
 * wrong is different in kind: a bad paper config wastes a session, a bad live
 * config spends the bankroll. Returns the reasons it must not start, so the
 * caller can print all of them rather than one per restart.
 */
export function liveModeBlockers(cfg: LastEntryBotConfig): string[] {
  const errors: string[] = [];
  if (cfg.mode !== 'live') return errors;

  const pm = cfg.polymarket;

  // Presence is not enough. `.env.example` ships every one of these as the
  // literal string `<value>`, and a copied-but-unedited file satisfies a
  // truthiness check while producing auth failures at the venue and a signer
  // that throws on its first order. These are shape checks only — no value is
  // ever read into a message.
  const PLACEHOLDER = '<value>';
  const placeholder = (v?: string): boolean => v === PLACEHOLDER;

  if (!pm.privateKey) {
    errors.push('polymarket.privateKey is required to sign orders (PM_PRIVATE_KEY)');
  } else if (placeholder(pm.privateKey)) {
    errors.push('polymarket.privateKey is still the `<value>` placeholder from .env.example');
  } else if (!/^0x[0-9a-fA-F]{64}$/.test(pm.privateKey)) {
    errors.push(
      `polymarket.privateKey is malformed: expected 0x followed by 64 hex characters, got ${pm.privateKey.length} characters`,
    );
  }

  for (const [name, value] of [
    ['apiKey', pm.apiKey],
    ['apiSecret', pm.apiSecret],
    ['apiPassphrase', pm.apiPassphrase],
  ] as const) {
    if (!value) errors.push(`polymarket.${name} is required (PM_${name.replace(/([A-Z])/g, '_$1').toUpperCase()})`);
    else if (placeholder(value)) errors.push(`polymarket.${name} is still the \`<value>\` placeholder from .env.example`);
  }

  if (!pm.funderAddress) {
    errors.push('polymarket.funderAddress is required — the wallet fills settle against (PM_FUNDER_ADDRESS)');
  } else if (placeholder(pm.funderAddress)) {
    errors.push('polymarket.funderAddress is still the `<value>` placeholder from .env.example');
  } else if (!/^0x[0-9a-fA-F]{40}$/.test(pm.funderAddress)) {
    errors.push('polymarket.funderAddress is not a 20-byte hex address');
  }

  // An explicit, per-run acknowledgement. The mode flag alone is one typo away
  // from a live session, and `npm run bot:live` is one shell-history arrow key
  // away from it.
  if (!cfg.liveConfirmed) {
    errors.push(
      'live mode requires --confirm-live (or LE_CONFIRM_LIVE=1): trading real money must be deliberate, not a flag away',
    );
  }

  // A ceiling that does not depend on the strategy being right about anything.
  const gates = cfg.strategyMode === 'contested' ? cfg.contested : cfg.strategy;
  if (gates.maxNotionalUsd > cfg.money.maxLiveNotionalUsd) {
    errors.push(
      `per-window notional $${gates.maxNotionalUsd} exceeds the live cap of ` +
        `$${cfg.money.maxLiveNotionalUsd} (money.maxLiveNotionalUsd)`,
    );
  }
  if (cfg.money.maxDailyLossUsd > cfg.money.bankrollUsd) {
    errors.push(
      `maxDailyLossUsd $${cfg.money.maxDailyLossUsd} exceeds the bankroll ` +
        `$${cfg.money.bankrollUsd} — the daily stop can never fire`,
    );
  }
  return errors;
}

export function validateLastEntryConfig(cfg: LastEntryBotConfig): string[] {
  const errors: string[] = [];
  const contested = cfg.strategyMode === 'contested';
  const s = cfg.strategy;
  const m = cfg.money;

  if (contested) {
    const c = cfg.contested;
    if (c.minSecondsToExpiry <= 0) errors.push('contested.minSecondsToExpiry must be > 0');
    if (c.minSecondsToExpiry >= c.maxSecondsToExpiry) {
      errors.push('contested.minSecondsToExpiry must be < maxSecondsToExpiry');
    }
    // Unlike the decided-outcome trade, this one may run outside the averaging
    // window: with nothing realised `E[X(T)] = S(t)`, which is a proper
    // forecast rather than an absence of information. The bound is the market
    // itself — before its open there is no strike to measure against.
    if (c.maxSecondsToExpiry > cfg.polymarket.bucketSeconds) {
      errors.push(
        `contested.maxSecondsToExpiry (${c.maxSecondsToExpiry}) must be <= the window length` +
          ` (${cfg.polymarket.bucketSeconds}s); before the open there is no strike`,
      );
    }
    if (c.maxLockZ < 0) errors.push('contested.maxLockZ must be >= 0 (0 disables the ceiling)');
    if (c.maxMarginUsd < 0) errors.push('contested.maxMarginUsd must be >= 0 (0 disables the ceiling)');
    if (c.minMarginUsd < 0) errors.push('contested.minMarginUsd must be >= 0 (0 disables the floor)');
    if (c.maxMarginUsd > 0 && c.minMarginUsd >= c.maxMarginUsd) {
      errors.push(
        `contested.minMarginUsd ($${c.minMarginUsd}) must be below maxMarginUsd ($${c.maxMarginUsd}), ` +
          'or no margin can satisfy both',
      );
    }
    if (c.invertSide && cfg.shadow.enabled && cfg.shadow.mode === 'mirror') {
      errors.push(
        'contested.invertSide with a mirror shadow is circular: the shadow would ' +
          'mirror an already-inverted side, i.e. re-run the original strategy. ' +
          "Set shadow.mode to 'config' or disable the shadow.",
      );
    }
    if (c.maxFlipMoveUsd <= 0) errors.push('contested.maxFlipMoveUsd must be > 0');
    if (c.minEdge <= 0) errors.push('contested.minEdge must be > 0');
    if (c.againstMarginExtraEdge < 0) errors.push('contested.againstMarginExtraEdge must be >= 0');
    if (!(c.maxEntryPrice > 0 && c.maxEntryPrice < 1)) errors.push('contested.maxEntryPrice must be in (0,1)');
    // The whole risk model is "break-even accuracy is the entry price". Paying
    // above half turns that into a coin flip you need to win, which is the
    // shape this mode exists to avoid.
    // Only meaningful when the chosen side is the one bought. With
    // `invertSide` the asymmetry is deliberately the other way round, and the
    // cap does not gate anything the bot pays.
    if (!c.invertSide && c.maxEntryPrice > 0.5) {
      errors.push('contested.maxEntryPrice must be <= 0.5, or the payoff asymmetry inverts');
    }
    if (c.minCoverage < 0 || c.minCoverage > 1) errors.push('contested.minCoverage must be in [0,1]');
    if (c.maxNotionalUsd <= 0) errors.push('contested.maxNotionalUsd must be > 0');
    if (c.maxSharesPerMarket < cfg.polymarket.minOrderShares) {
      errors.push('contested.maxSharesPerMarket must be >= polymarket.minOrderShares');
    }
    if (c.kellyFraction < 0 || c.kellyFraction > 1) errors.push('contested.kellyFraction must be in [0,1]');
    if (c.sdFloorUsd < 0) errors.push('contested.sdFloorUsd must be >= 0');
    return errors.concat(sharedErrors(cfg));
  }

  errors.push(...sharedErrors(cfg));
  if (s.minSecondsToExpiry <= 0) errors.push('strategy.minSecondsToExpiry must be > 0');
  if (s.minSecondsToExpiry >= s.maxSecondsToExpiry) {
    errors.push('strategy.minSecondsToExpiry must be < maxSecondsToExpiry');
  }
  // Past the averaging window nothing is realised, so there is no lock-in to
  // trade — only a forecast, which is a different bot.
  if (cfg.twapWindowSec <= 0) errors.push('twapWindowSec must be > 0');
  if (cfg.minStableMs < 0) errors.push('minStableMs must be >= 0');
  if (s.maxSecondsToExpiry > cfg.twapWindowSec) {
    errors.push(
      `strategy.maxSecondsToExpiry (${s.maxSecondsToExpiry}) must be <= twapWindowSec (${cfg.twapWindowSec});` +
        ' before that the settlement average has not started and nothing is locked in',
    );
  }
  if (s.minLockedFraction < 0 || s.minLockedFraction > 1) errors.push('strategy.minLockedFraction must be in [0,1]');
  if (s.minCoverage < 0 || s.minCoverage > 1) errors.push('strategy.minCoverage must be in [0,1]');
  if (!(s.maxProbability > 0.5 && s.maxProbability < 1)) errors.push('strategy.maxProbability must be in (0.5, 1)');
  if (s.sdFloorUsd < 0) errors.push('strategy.sdFloorUsd must be >= 0');
  if (s.minEdge <= 0) errors.push('strategy.minEdge must be > 0');
  if (s.maxBelievableEdge <= s.minEdge) errors.push('strategy.maxBelievableEdge must be > minEdge');
  if (s.minReentryMs < 0) errors.push('strategy.minReentryMs must be >= 0');

  if (m.bankrollUsd <= 0) errors.push('money.bankrollUsd must be > 0');
  if (m.kellyFraction < 0 || m.kellyFraction > 1) errors.push('money.kellyFraction must be in [0,1]');
  if (s.maxSharesPerMarket < cfg.polymarket.minOrderShares) {
    errors.push(`strategy.maxSharesPerMarket must be >= polymarket.minOrderShares (${cfg.polymarket.minOrderShares})`);
  }
  if (s.maxNotionalUsd <= 0) errors.push('strategy.maxNotionalUsd must be > 0');
  if (m.maxDailyLossUsd <= 0) errors.push('money.maxDailyLossUsd must be > 0');
  if (m.maxConsecutiveLosses <= 0) errors.push('money.maxConsecutiveLosses must be > 0');
  if (m.lossCooldownMs <= 0) errors.push('money.lossCooldownMs must be > 0');

  const v = cfg.volatility;
  if (v.halfLifeSec <= 0) errors.push('volatility.halfLifeSec must be > 0');
  if (v.sampleMs <= 0) errors.push('volatility.sampleMs must be > 0');
  if (v.safetyMultiplier <= 0) errors.push('volatility.safetyMultiplier must be > 0');
  if (v.minPerSqrtSec > v.maxPerSqrtSec) errors.push('volatility.minPerSqrtSec must be <= maxPerSqrtSec');

  if (cfg.mode === 'live' && !cfg.polymarket.privateKey) {
    errors.push('live mode requires polymarket.privateKey');
  }
  if (!cfg.journalPath) errors.push('journalPath is required — an unrecorded session cannot be scored');

  const d = cfg.dashboard;
  if (d.enabled) {
    if (!(d.port > 0 && d.port < 65536)) errors.push('dashboard.port must be in (0, 65536)');
    if (d.pushIntervalMs <= 0) errors.push('dashboard.pushIntervalMs must be > 0');
    if (d.journalLimit <= 0) errors.push('dashboard.journalLimit must be > 0');
    // The page can stop a live bot. Off-loopback without a token would put that
    // control on the network for anyone who can reach the port.
    if (d.host !== '127.0.0.1' && d.host !== 'localhost' && !d.authToken) {
      errors.push(
        `dashboard.host ${d.host} is not loopback and no dashboard.authToken is set —` +
          ' the page carries a control that stops a live bot',
      );
    }
  }
  return errors;
}

/** Checks that apply whichever trade is running. */
function sharedErrors(cfg: LastEntryBotConfig): string[] {
  const errors: string[] = [];
  const m = cfg.money;
  // The oracle is not optional. Without it there is no settlement series to
  // measure, and the bot would price the strike off Binance and call the
  // resulting basis an edge.
  if (!cfg.chainlink.apiKey || !cfg.chainlink.userSecret) {
    errors.push('chainlink.apiKey and chainlink.userSecret are required — the settlement series is not optional');
  }
  if (!cfg.chainlink.settlementStreamId) {
    errors.push('chainlink.settlementStreamId is required (the BTC/USD 60s-TWAP stream)');
  }
  // Without the spot stream there is no underlying to integrate.
  if (cfg.spotSource === 'chainlink' && !cfg.chainlink.spotStreamId) {
    errors.push(
      'spotSource=chainlink requires chainlink.spotStreamId (CHAINLINK_BTC_STREAM_ID) —' +
        ' the series the settlement TWAP averages',
    );
  }
  // The oracle publishes at 1 Hz with ~2s of its own lag (measured: median
  // 2.07s, p90 3.05s). A freshness bar tuned for Binance's 100ms depth would
  // reject essentially every tick, and the bot would look alive while never
  // trading.
  const gates = cfg.strategyMode === 'contested' ? cfg.contested : cfg.strategy;
  if (cfg.spotSource === 'chainlink' && gates.maxForecastAgeMs < 4_000) {
    errors.push(
      `spotSource=chainlink needs maxForecastAgeMs >= 4000 (is ${gates.maxForecastAgeMs});` +
        " the oracle's own publish lag alone runs to ~3s",
    );
  }
  if (cfg.twapWindowSec <= 0) errors.push('twapWindowSec must be > 0');
  if (cfg.minStableMs < 0) errors.push('minStableMs must be >= 0');
  if (m.bankrollUsd <= 0) errors.push('money.bankrollUsd must be > 0');
  if (m.maxDailyLossUsd <= 0) errors.push('money.maxDailyLossUsd must be > 0');
  if (m.maxConsecutiveLosses <= 0) errors.push('money.maxConsecutiveLosses must be > 0');
  if (m.lossCooldownMs <= 0) errors.push('money.lossCooldownMs must be > 0');
  if (cfg.mode === 'live' && !cfg.polymarket.privateKey) errors.push('live mode requires polymarket.privateKey');
  if (!cfg.journalPath) errors.push('journalPath is required — an unrecorded session cannot be scored');

  const d = cfg.dashboard;
  if (d.enabled) {
    if (!(d.port > 0 && d.port < 65536)) errors.push('dashboard.port must be in (0, 65536)');
    if (d.pushIntervalMs <= 0) errors.push('dashboard.pushIntervalMs must be > 0');
    if (d.journalLimit <= 0) errors.push('dashboard.journalLimit must be > 0');
    if (d.host !== '127.0.0.1' && d.host !== 'localhost' && !d.authToken) {
      errors.push(
        `dashboard.host ${d.host} is not loopback and no dashboard.authToken is set —` +
          ' the page carries a control that stops a live bot',
      );
    }
  }
  return errors;
}

/**
 * `out/foo.jsonl` -> `out/foo.live.jsonl`.
 *
 * The suffix goes before the extension so the two sit side by side in a
 * listing and keep their type.
 */
function liveVariant(path: string): string {
  const dot = path.lastIndexOf('.');
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return dot > slash ? `${path.slice(0, dot)}.live${path.slice(dot)}` : `${path}.live`;
}

/**
 * Give a live session its own record files.
 *
 * Paper and live otherwise write to one journal, one trail archive and one
 * shadow history, interleaved with nothing to tell them apart — and the
 * journal is recovered on startup, so a live run would also inherit paper's
 * P&L as its own opening balance. Two resets have already been needed for
 * exactly this class of mix-up, and both times the records had to be thrown
 * away rather than untangled.
 *
 * Derived rather than configured: a second set of paths an operator has to
 * remember to change is a second set they can forget.
 */
function withLiveRecordPaths(cfg: LastEntryBotConfig): LastEntryBotConfig {
  return {
    ...cfg,
    journalPath: liveVariant(cfg.journalPath),
    trailPath: liveVariant(cfg.trailPath),
    shadowPath: liveVariant(cfg.shadowPath),
    shadowTrailPath: liveVariant(cfg.shadowTrailPath),
  };
}

export function loadLastEntryConfig(
  fileOverrides?: DeepPartial<LastEntryBotConfig>,
  env: NodeJS.ProcessEnv = process.env,
): LastEntryBotConfig {
  // A mistyped key in a JSON config would otherwise be ignored in silence, and
  // the operator would believe a limit was applied when it was not.
  const stray = unknownKeys(fileOverrides ?? {}, DEFAULT_LAST_ENTRY_CONFIG);
  if (stray.length > 0) throw new Error(`Unknown configuration key(s): ${stray.join(', ')}`);
  const base = mergeConfig(
    mergeConfig(DEFAULT_LAST_ENTRY_CONFIG, fileOverrides),
    lastEntryConfigFromEnv(env),
  );
  const merged = base.mode === 'live' ? withLiveRecordPaths(base) : base;
  const errors = validateLastEntryConfig(merged);
  if (errors.length > 0) throw new Error(`Invalid configuration:\n  - ${errors.join('\n  - ')}`);
  return Object.freeze(merged);
}

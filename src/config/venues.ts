/**
 * Venue configuration.
 *
 * These describe the **exchanges**, not the strategy: connection details, fee
 * schedules, tick sizes, and the identity of the settlement stream. There is
 * one correct value for each, so they live apart from
 * `src/lastentry/config.ts`, which is where the trade's own opinions go.
 *
 * Every parameter below was read off a live market, not assumed. See
 * `docs/LASTENTRY.md` for the derivation of the settlement rule itself.
 */

export interface BinanceConfig {
  readonly symbol: string;
  readonly wsBase: string;
  readonly restBase: string;
  /** Depth stream levels (5 | 10 | 20) and update speed. */
  readonly depthLevels: 5 | 10 | 20;
  readonly depthSpeedMs: 100 | 1000;
  /** How often to poll funding / open interest, in ms. 0 disables. */
  readonly derivativesPollMs: number;
  readonly reconnectMinMs: number;
  readonly reconnectMaxMs: number;
  /** Consider the feed stale after this long without a message. */
  readonly stalenessMs: number;
}

export interface PolymarketConfig {
  readonly clobBase: string;
  readonly gammaBase: string;
  readonly wsBase: string;
  /** Slug prefix / series used to discover the rolling 5-minute BTC markets. */
  readonly seriesSlug: string;
  /**
   * Window length of one market, in seconds.
   *
   * The venue's slug is `<seriesSlug>-<windowStartEpochSeconds>` on an exact
   * multiple of this, which lets discovery address the live market directly
   * instead of searching for it.
   */
  readonly bucketSeconds: number;
  /** How many future buckets to subscribe to alongside the current one. */
  readonly lookaheadBuckets: number;
  /**
   * Price grid, in probability units.
   *
   * **A resolved market misreports this.** Every *open* window serves
   * `orderPriceMinTickSize: 0.01`; every *closed* one serves `0.001` for the
   * same field. Two independent sources say the live grid is 1¢: 99.96% of
   * 1,576,562 recorded book levels and 91.56% of 68,104 trade prints sit on it.
   */
  readonly tickSize: number;
  /** Minimum order size in **shares** (the venue's `orderMinSize`), not dollars. */
  readonly minOrderShares: number;
  /**
   * Taker fee rate in the venue's crypto fee formula
   * `fee = shares x rate x p x (1 - p)`. 0.07 for crypto markets, so the fee
   * peaks at 1.75c/share at 50/50 and vanishes toward both extremes.
   *
   * Getting the *shape* right matters as much as the level: a flat fee would
   * overstate the cost of the deep-in-the-wings entries this bot takes.
   */
  readonly takerFeeRate: number;
  /** Makers are not charged. Kept configurable in case that changes. */
  readonly makerFeeRate: number;
  /** Maker rebate as a fraction of the taker fee, on matched size. */
  readonly makerRebateRate: number;
  /**
   * `feeRateBps` written into the signed order struct.
   *
   * A protocol field the exchange validates against its own schedule — it is
   * NOT the economic fee (that is `takerFeeRate`). Verify against a real
   * accepted order before trading size.
   */
  readonly orderFeeRateBps: number;
  /** Book poll interval when the websocket is unavailable. */
  readonly bookPollMs: number;
  /** Age at which one book is re-fetched over REST despite a healthy socket. */
  readonly bookStaleMs?: number;
  /**
   * Age beyond which a book is no longer treated as a tradable price.
   *
   * A stale book is not a missing one, it is a *plausible* one: the venue's
   * pre-open placeholder reads as a confident 50/50, and trading against it
   * means trading against a quote nobody is standing behind.
   */
  readonly maxBookAgeMs?: number;
  readonly reconnectMinMs: number;
  readonly reconnectMaxMs: number;
  readonly stalenessMs: number;
  /** Credentials — only needed for live trading. */
  readonly apiKey?: string;
  readonly apiSecret?: string;
  readonly apiPassphrase?: string;
  readonly privateKey?: string;
  readonly funderAddress?: string;
  readonly signatureType?: number;
}

export interface ChainlinkConfig {
  /** Data Streams REST base, e.g. https://api.dataengine.chain.link */
  readonly restUrl: string;
  readonly wsUrl: string;
  readonly apiKey: string;
  readonly userSecret: string;
  /**
   * Feed id of the series the venue settles on — the BTC/USD **30-second TWAP**
   * stream. This is not interchangeable with the spot stream: the contract
   * compares the TWAP at the window close against its value at the open.
   */
  readonly settlementStreamId: string;
  /** Optional spot stream, for monitoring the basis against Binance. */
  readonly spotStreamId?: string;
  readonly pollMs: number;
  readonly stalenessMs: number;
}

/**
 * The simulated venue's fill model.
 *
 * Only two knobs, because the paper gateway's job here is narrow: this bot
 * sends crossing FAK orders and never rests one, so queue position and
 * repricing do not arise.
 */
export interface PaperFillConfig {
  /** Simulated round trip to the venue, in ms. */
  readonly paperLatencyMs: number;
  /** Fraction of resting size filled when a print trades through it. */
  readonly paperQueueFillRatio: number;
}

export const DEFAULT_BINANCE: BinanceConfig = Object.freeze({
  symbol: 'BTCUSDT',
  wsBase: 'wss://stream.binance.com:9443/stream',
  restBase: 'https://api.binance.com',
  depthLevels: 20,
  depthSpeedMs: 100,
  derivativesPollMs: 60_000,
  reconnectMinMs: 500,
  reconnectMaxMs: 30_000,
  stalenessMs: 5_000,
} satisfies BinanceConfig);

export const DEFAULT_POLYMARKET: PolymarketConfig = Object.freeze({
  clobBase: 'https://clob.polymarket.com',
  gammaBase: 'https://gamma-api.polymarket.com',
  wsBase: 'wss://ws-subscriptions-clob.polymarket.com/ws',
  // Live series is `btc-updown-5m-<epoch>`; siblings exist for eth/xrp/doge/bnb/hype.
  seriesSlug: 'btc-updown-5m',
  bucketSeconds: 300,
  lookaheadBuckets: 1,
  tickSize: 0.01,
  minOrderShares: 5,
  takerFeeRate: 0.07,
  makerFeeRate: 0,
  makerRebateRate: 0.2,
  orderFeeRateBps: 0,
  bookPollMs: 1_000,
  bookStaleMs: 3_000,
  maxBookAgeMs: 10_000,
  reconnectMinMs: 500,
  reconnectMaxMs: 30_000,
  stalenessMs: 10_000,
  // Optional keys are listed explicitly, set to undefined, because
  // `unknownKeys` decides by key *presence* in this schema. Omitting them would
  // make a config that sets `privateKey` fail to load as a typo.
  apiKey: undefined,
  apiSecret: undefined,
  apiPassphrase: undefined,
  privateKey: undefined,
  funderAddress: undefined,
  signatureType: undefined,
} satisfies PolymarketConfig);

export const DEFAULT_CHAINLINK: ChainlinkConfig = Object.freeze({
  restUrl: 'https://api.dataengine.chain.link',
  wsUrl: 'wss://ws.dataengine.chain.link',
  apiKey: '',
  userSecret: '',
  settlementStreamId: '',
  spotStreamId: undefined,
  pollMs: 1_000,
  stalenessMs: 10_000,
} satisfies ChainlinkConfig);

export const DEFAULT_PAPER_FILL: PaperFillConfig = Object.freeze({
  paperLatencyMs: 120,
  paperQueueFillRatio: 0.5,
} satisfies PaperFillConfig);

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/** Recursive merge that treats arrays as atomic values. */
export function mergeConfig<T>(base: T, override: DeepPartial<T> | undefined): T {
  if (!override) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    if (value === undefined) continue;
    const current = out[key];
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      current !== null &&
      typeof current === 'object' &&
      !Array.isArray(current)
    ) {
      out[key] = mergeConfig(current, value as DeepPartial<unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

/**
 * Report keys present in `candidate` but not in `schema`.
 *
 * A mistyped key in a JSON config would otherwise be silently ignored and the
 * operator would believe a limit was applied when it was not. Keys starting
 * with `_` are treated as comments, since JSON has none.
 */
/**
 * Paths whose contents are free-form and must not be key-checked.
 *
 * `shadow.overrides` is a `Partial<ContestedEntryConfig>` whose default is `{}`,
 * so every key an operator writes there looks unknown against the schema — the
 * check refused to start the bot over a config that was entirely valid. The
 * keys are still typed at compile time; what is waived is only the runtime
 * comparison against an empty default.
 */
const FREE_FORM_PATHS: ReadonlySet<string> = new Set(['shadow.overrides']);

export function unknownKeys(candidate: unknown, schema: unknown, path = ''): string[] {
  if (FREE_FORM_PATHS.has(path)) return [];
  if (
    candidate === null ||
    typeof candidate !== 'object' ||
    Array.isArray(candidate) ||
    schema === null ||
    typeof schema !== 'object' ||
    Array.isArray(schema)
  ) {
    return [];
  }
  const out: string[] = [];
  const schemaRecord = schema as Record<string, unknown>;
  for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) {
    if (key.startsWith('_')) continue;
    const here = path ? `${path}.${key}` : key;
    if (!(key in schemaRecord)) {
      out.push(here);
      continue;
    }
    out.push(...unknownKeys(value, schemaRecord[key], here));
  }
  return out;
}

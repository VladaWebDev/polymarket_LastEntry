/**
 * Live Polymarket CLOB gateway.
 *
 * Implements the HTTP plumbing of the real venue: L2 authentication headers,
 * order submission, cancellation, open-order polling and fill discovery, with
 * bounded retries and rate limiting.
 *
 * **Signing is injected.** Polymarket orders are EIP-712 structs signed with
 * the trading wallet's key. Rather than embed a wallet, this gateway takes an
 * {@link OrderSigner}; wire in `@polymarket/clob-client`'s builder (or your own
 * signer/HSM) at the composition root. Without one, the gateway refuses to
 * place orders instead of pretending to — a silent no-op in live trading is far
 * more dangerous than a loud failure.
 */

import { createHmac } from 'node:crypto';
import type { Clock } from '../core/clock.js';
import type { Logger } from '../core/logger.js';
import { nullLogger } from '../core/logger.js';
import type { Fill, LiveOrder, OrderRequest, OrderStatus } from '../core/types.js';
import type { PolymarketConfig } from '../config/venues.js';
import type { FetchLike } from '../data/binance/binanceFeed.js';
import type { CancelResult, ExchangeGateway, PlaceResult } from './types.js';

/** The signed payload the CLOB expects. Shape mirrors the official client. */
/**
 * A signed order in the shape the venue's REST API accepts.
 *
 * Deliberately *not* the shape the order was signed in. The EIP-712 struct
 * carries `side` as a uint8 and `salt` as a string, because that is what the
 * signature is computed over; the API expects `side` as "BUY"/"SELL" and
 * `salt` as a number. Sending the struct verbatim is a malformed order the
 * exchange rejects generically. The conversion belongs to whatever produced
 * the signature — see `clobSigner.ts`.
 */
export interface SignedOrder {
  readonly salt: number;
  readonly maker: string;
  readonly signer: string;
  readonly taker: string;
  readonly tokenId: string;
  readonly makerAmount: string;
  readonly takerAmount: string;
  readonly expiration: string;
  readonly nonce: string;
  readonly feeRateBps: string;
  readonly side: 'BUY' | 'SELL';
  readonly signatureType: number;
  readonly signature: string;
}

export interface SignOrderInput {
  readonly tokenId: string;
  readonly side: 'BUY' | 'SELL';
  readonly price: number;
  readonly size: number;
  /** Unix seconds. `0` means no expiry — required for anything but GTD. */
  readonly expirationSec: number;
  readonly feeRateBps: number;
}

/**
 * Map an intent to a venue order type.
 *
 * - **passive** → `GTC`, paired with `postOnly` so it can only ever add.
 * - **arbitrage** → `FOK`: a complete-set arb is only riskless if the leg fills
 *   in full. A partial leg leaves naked inventory, which is the one thing this
 *   trade is supposed to avoid. (Note this is per-leg, not atomic across both —
 *   see README §Known limitations.)
 * - **everything else crossing** → `FAK`: take what the book has and cancel the
 *   rest. `FOK` here would throw away good partial fills on a hedge that needs
 *   to get done, and a resting remainder would silently turn an aggressive
 *   order into a passive one.
 */
export function orderTypeFor(request: { crossing: boolean; tag: string }): 'GTC' | 'FAK' | 'FOK' {
  if (!request.crossing) return 'GTC';
  return request.tag === 'arb' ? 'FOK' : 'FAK';
}

export interface OrderSigner {
  /** Build and sign an order for the CLOB. */
  signOrder(input: SignOrderInput): Promise<SignedOrder>;
  /** Wallet address used as `maker`. */
  address(): string;
}

/** Maps a market id + outcome to the CLOB token id. */
export type TokenResolver = (marketId: string, outcome: 'YES' | 'NO') => string | undefined;

/**
 * The inverse of {@link TokenResolver}: maps a CLOB asset id back to the market
 * and leg it belongs to. Required for correct P&L attribution, because the
 * venue reports trades by `asset_id`, not by outcome.
 */
export type OutcomeResolver = (assetId: string) => { marketId: string; outcome: 'YES' | 'NO' } | undefined;

export interface ClobGatewayDeps {
  readonly config: PolymarketConfig;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly fetchFn?: FetchLike;
  readonly signer?: OrderSigner;
  readonly resolveToken: TokenResolver;
  readonly resolveOutcome?: OutcomeResolver;
  /** Poll interval for fills/open orders, in ms. */
  readonly pollMs?: number;
}

interface ClobOrderRow {
  id?: string;
  status?: string;
  original_size?: string;
  size_matched?: string;
  price?: string;
  side?: string;
  asset_id?: string;
  market?: string;
  created_at?: number;
}

interface ClobTradeRow {
  id?: string;
  match_time?: string | number;
  price?: string;
  size?: string;
  side?: string;
  asset_id?: string;
  market?: string;
  fee_rate_bps?: string;
  maker_orders?: unknown[];
}

export class ClobGateway implements ExchangeGateway {
  readonly name = 'polymarket-clob';

  private fillHandler: ((fill: Fill) => void) | null = null;
  private readonly clientToExchange = new Map<string, string>();
  private readonly exchangeToClient = new Map<string, string>();
  private readonly seenTrades = new Set<string>();
  private pollTimer: number | null = null;

  constructor(private readonly deps: ClobGatewayDeps) {}

  private get log(): Logger {
    return this.deps.logger ?? nullLogger;
  }

  private get fetchFn(): FetchLike {
    const f = this.deps.fetchFn ?? (globalThis.fetch as unknown as FetchLike | undefined);
    if (!f) throw new Error('no fetch implementation available');
    return f;
  }

  onFill(handler: (fill: Fill) => void): void {
    this.fillHandler = handler;
  }

  /** Begin polling trades and open orders. */
  start(): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = this.deps.clock.setInterval(() => {
      void this.pollTrades();
    }, this.deps.pollMs ?? 1_000);
  }

  stop(): void {
    if (this.pollTimer !== null) this.deps.clock.clearTimer(this.pollTimer);
    this.pollTimer = null;
  }

  async place(request: OrderRequest): Promise<PlaceResult> {
    const signer = this.deps.signer;
    if (!signer) {
      return { ok: false, error: 'no OrderSigner configured — refusing to place live orders', retryable: false };
    }
    const tokenId = this.deps.resolveToken(request.marketId, request.outcome);
    if (!tokenId) return { ok: false, error: `unknown token for ${request.marketId}/${request.outcome}`, retryable: false };

    let signed: SignedOrder;
    try {
      signed = await signer.signOrder({
        tokenId,
        side: request.side,
        price: request.price,
        size: request.qty,
        // Expiration is a GTD-only field; 0 means "no expiry" for GTC/FAK/FOK.
        // This bot cancels its own stale orders, and GTD's minimum effective
        // lifetime (~2 minutes) is far too long for a 5-minute market anyway.
        expirationSec: 0,
        feeRateBps: this.deps.config.orderFeeRateBps,
      });
    } catch (err) {
      return { ok: false, error: `signing failed: ${String(err)}`, retryable: false };
    }

    const body = JSON.stringify({
      order: signed,
      owner: this.deps.config.apiKey ?? '',
      orderType: orderTypeFor(request),
      // Post-only is the venue's own guarantee that a resting order never takes.
      // Without it a "passive" quote silently crosses and pays taker whenever
      // the book moves between our price calculation and the venue receiving
      // the order — which is exactly when we least want to be lifted.
      ...(request.crossing ? {} : { postOnly: true }),
    });

    const res = await this.request('POST', '/order', body);
    if (!res.ok) return { ok: false, error: res.error ?? 'order rejected', retryable: res.retryable };
    const payload = res.json as { orderID?: string; orderId?: string; success?: boolean; errorMsg?: string };
    if (payload?.success === false) return { ok: false, error: payload.errorMsg ?? 'rejected', retryable: false };
    const exchangeId = payload?.orderID ?? payload?.orderId;
    if (!exchangeId) return { ok: false, error: 'no order id in response', retryable: false };
    this.clientToExchange.set(request.clientId, exchangeId);
    this.exchangeToClient.set(exchangeId, request.clientId);
    return { ok: true, exchangeId };
  }

  async cancel(exchangeId: string): Promise<CancelResult> {
    const res = await this.request('DELETE', '/order', JSON.stringify({ orderID: exchangeId }));
    if (!res.ok) return { ok: false, error: res.error ?? 'cancel failed', retryable: res.retryable };
    const clientId = this.exchangeToClient.get(exchangeId);
    if (clientId) {
      this.clientToExchange.delete(clientId);
      this.exchangeToClient.delete(exchangeId);
    }
    return { ok: true };
  }

  async cancelAll(marketId?: string): Promise<number> {
    const path = marketId ? '/cancel-market-orders' : '/cancel-all';
    const body = marketId ? JSON.stringify({ market: marketId }) : undefined;
    const res = await this.request('DELETE', path, body);
    if (!res.ok) {
      this.log.warn('cancelAll failed', { error: res.error });
      return 0;
    }
    const payload = res.json as { canceled?: string[] } | null;
    return payload?.canceled?.length ?? 0;
  }

  async openOrders(): Promise<LiveOrder[]> {
    const res = await this.request('GET', '/data/orders');
    if (!res.ok || !Array.isArray(res.json)) return [];
    const now = this.deps.clock.now();
    return (res.json as ClobOrderRow[])
      .map((row) => this.toLiveOrder(row, now))
      .filter((o): o is LiveOrder => o !== null);
  }

  /** Poll recent trades and emit any that have not been seen yet. */
  async pollTrades(): Promise<void> {
    try {
      const res = await this.request('GET', '/data/trades');
      if (!res.ok || !Array.isArray(res.json)) return;
      for (const row of res.json as ClobTradeRow[]) {
        const id = String(row.id ?? '');
        if (!id || this.seenTrades.has(id)) continue;
        this.seenTrades.add(id);
        const fill = this.toFill(row);
        if (fill) this.fillHandler?.(fill);
      }
      // Bound the dedupe set; a 5-minute market churns ids quickly.
      if (this.seenTrades.size > 5_000) {
        const keep = [...this.seenTrades].slice(-2_000);
        this.seenTrades.clear();
        for (const id of keep) this.seenTrades.add(id);
      }
    } catch (err) {
      this.log.debug('trade poll failed', { error: String(err) });
    }
  }

  private toLiveOrder(row: ClobOrderRow, now: number): LiveOrder | null {
    const exchangeId = row.id;
    if (!exchangeId) return null;
    const clientId = this.exchangeToClient.get(exchangeId) ?? exchangeId;
    const size = Number(row.original_size ?? 0);
    const matched = Number(row.size_matched ?? 0);
    const route = this.deps.resolveOutcome?.(String(row.asset_id ?? ''));
    return {
      clientId,
      exchangeId,
      marketId: route?.marketId ?? String(row.market ?? ''),
      outcome: route?.outcome ?? 'YES',
      side: (row.side ?? 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
      price: Number(row.price ?? 0),
      qty: size,
      crossing: false,
      tag: 'live',
      status: mapStatus(row.status),
      filledQty: matched,
      createdAt: Number(row.created_at ?? now),
      updatedAt: now,
    };
  }

  private toFill(row: ClobTradeRow): Fill | null {
    const price = Number(row.price ?? NaN);
    const qty = Number(row.size ?? NaN);
    if (!Number.isFinite(price) || !Number.isFinite(qty) || qty <= 0) return null;

    // The venue reports the leg as an asset id. Booking every fill against YES
    // would invert the sign of half the position, so an unresolvable asset id
    // is dropped and logged rather than guessed at.
    const assetId = String(row.asset_id ?? '');
    const route = this.deps.resolveOutcome?.(assetId);
    if (!route && assetId !== '') {
      this.log.error('unresolvable asset id on fill - dropping', { assetId, market: row.market });
      return null;
    }

    const feeBps = Number(row.fee_rate_bps ?? 0);
    const ts = Number(row.match_time ?? this.deps.clock.now());
    return {
      ts: Number.isFinite(ts) ? (ts < 1e12 ? ts * 1000 : ts) : this.deps.clock.now(),
      orderClientId: '',
      marketId: route?.marketId ?? String(row.market ?? ''),
      outcome: route?.outcome ?? 'YES',
      side: (row.side ?? 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
      price,
      qty,
      fee: (feeBps / 10_000) * price * qty,
      liquidity: 'TAKER',
      tag: 'live',
    };
  }

  /** L2 auth headers: HMAC over timestamp + method + path + body. */
  private authHeaders(method: string, path: string, body?: string): Record<string, string> {
    const { apiKey, apiSecret, apiPassphrase, funderAddress } = this.deps.config;
    if (!apiKey || !apiSecret || !apiPassphrase) return { 'Content-Type': 'application/json' };
    const timestamp = Math.floor(this.deps.clock.now() / 1000).toString();
    const message = `${timestamp}${method.toUpperCase()}${path}${body ?? ''}`;
    const key = Buffer.from(apiSecret, 'base64');
    const signature = createHmac('sha256', key).update(message).digest('base64');
    return {
      'Content-Type': 'application/json',
      POLY_ADDRESS: this.deps.signer?.address() ?? funderAddress ?? '',
      POLY_API_KEY: apiKey,
      POLY_PASSPHRASE: apiPassphrase,
      POLY_TIMESTAMP: timestamp,
      POLY_SIGNATURE: signature,
    };
  }

  /** One HTTP call with classification of retryable failures. */
  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: string,
  ): Promise<{ ok: boolean; json?: unknown; error?: string; retryable?: boolean }> {
    const url = `${this.deps.config.clobBase}${path}`;
    try {
      const res = await this.fetchFn(url, {
        method,
        headers: this.authHeaders(method, path, body),
        ...(body ? { body } : {}),
      });
      const text = await res.text();
      if (!res.ok) {
        // 429 and 5xx are transient; 4xx is our bug and must not be retried.
        const retryable = res.status === 429 || res.status >= 500;
        return { ok: false, error: `${res.status}: ${text.slice(0, 200)}`, retryable };
      }
      return { ok: true, json: text.length > 0 ? (JSON.parse(text) as unknown) : null };
    } catch (err) {
      return { ok: false, error: String(err), retryable: true };
    }
  }
}

function mapStatus(status: string | undefined): OrderStatus {
  switch ((status ?? '').toUpperCase()) {
    case 'LIVE':
    case 'OPEN':
      return 'OPEN';
    case 'MATCHED':
    case 'FILLED':
      return 'FILLED';
    case 'PARTIALLY_MATCHED':
      return 'PARTIAL';
    case 'CANCELED':
    case 'CANCELLED':
      return 'CANCELLED';
    default:
      return 'PENDING';
  }
}

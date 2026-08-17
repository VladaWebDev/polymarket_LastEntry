/**
 * The order signer for live trading.
 *
 * {@link ClobGateway} deliberately takes signing as a dependency and refuses to
 * place orders without one, so that the code path holding the private key is a
 * single small file rather than a capability spread through the gateway. This
 * is that file.
 *
 * **What holds the key.** `privateKeyToAccount` keeps it in this process's
 * memory for the life of the run; nothing here logs it, serialises it, or puts
 * it in an error message. It is the wallet: anything that can read it can spend
 * the funds. If that is not acceptable, the same {@link OrderSigner} interface
 * is satisfiable by an HSM or a remote signing service, and this file is the
 * only thing that would change.
 *
 * **Why the venue's SDK.** The order struct, its EIP-712 domain and the
 * rounding of price and size into integer maker/taker amounts are the venue's
 * schema, not a standard — a hand-rolled version is wrong in ways the exchange
 * reports as a generic rejection, which is an expensive thing to debug against
 * a live book. `createOrder` is their own path for all of it.
 */

// Two different `Side` enums, and using the wrong one is silent: `Side` is the
// string form the order *input* takes ("BUY"), while `OrderSide` is the uint8
// the signed struct carries (BUY = 0). Comparing the struct's numeric side
// against the string enum is always false, which mislabels every buy as a sell.
import {
  Chain,
  OrderBuilder,
  OrderSide,
  Side,
  SignatureType,
  type UserOrder,
} from '@polymarket/clob-client';
import { createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { polygon, polygonAmoy } from 'viem/chains';
import type { OrderSigner, SignOrderInput, SignedOrder } from './clobGateway.js';

export interface ClobSignerOptions {
  /** Hex, `0x`-prefixed. The wallet that signs — see the note above. */
  readonly privateKey: string;
  /**
   * The address the fills settle against.
   *
   * Distinct from the signer for a proxy or Safe wallet, where the key signs on
   * behalf of an account it does not equal. Left undefined for a plain EOA.
   */
  readonly funderAddress?: string;
  /**
   * How the venue should verify the signature: EOA, Polymarket proxy, or Gnosis
   * Safe. Wrong value here is a rejection at the exchange, not a bad trade.
   */
  readonly signatureType?: number;
  /** Chain id. Polygon mainnet unless testing against Amoy. */
  readonly chainId?: number;
  /** The market's tick size, which sets how price and size are rounded. */
  readonly tickSize?: '0.1' | '0.01' | '0.001' | '0.0001';
  /** Negative-risk markets use a different exchange contract. */
  readonly negRisk?: boolean;
}

/**
 * Build an {@link OrderSigner} from a private key.
 *
 * Throws on a malformed key rather than returning a signer that fails later:
 * the first sign attempt happens seconds before a close, which is the worst
 * possible moment to discover the wallet was never usable.
 */
export function createClobSigner(options: ClobSignerOptions): OrderSigner {
  const key = options.privateKey.startsWith('0x') ? options.privateKey : `0x${options.privateKey}`;
  const account = privateKeyToAccount(key as `0x${string}`);

  const chainId = (options.chainId ?? Chain.POLYGON) as Chain;
  const signatureType = (options.signatureType ?? SignatureType.EOA) as SignatureType;
  const tickSize = options.tickSize ?? '0.01';

  // Wrapped in a wallet client because that is the shape the SDK's signer
  // contract accepts — a bare account has `.address` but neither `getAddress()`
  // nor `.account.address`, and the SDK rejects it with "wallet client is
  // missing account address".
  //
  // The transport is never used: signing typed data with a local account is
  // offline arithmetic, so the bot needs no RPC node in order to trade. The URL
  // exists only because `createWalletClient` requires a transport.
  const wallet = createWalletClient({
    account,
    chain: chainId === Chain.AMOY ? polygonAmoy : polygon,
    transport: http(),
  });
  const builder = new OrderBuilder(wallet as never, chainId, signatureType, options.funderAddress);

  return {
    address(): string {
      return account.address;
    },

    async signOrder(input: SignOrderInput): Promise<SignedOrder> {
      const order: UserOrder = {
        tokenID: input.tokenId,
        price: input.price,
        size: input.size,
        side: input.side === 'BUY' ? Side.BUY : Side.SELL,
        feeRateBps: input.feeRateBps,
        // 0 means no expiry, which is what every order type but GTD wants.
        expiration: input.expirationSec,
      };

      const signed = await builder.buildOrder(order, { tickSize, negRisk: options.negRisk ?? false });

      // Converted into the API's shape, which differs from the signed struct in
      // two places. `side` is a uint8 in the EIP-712 message — that is what the
      // signature covers — but a "BUY"/"SELL" string in the JSON body, and
      // `salt` is a string in the struct and a number in the body. This mirrors
      // the SDK's own `orderToJson`; passing the struct through verbatim
      // produces an order the exchange rejects without saying why.
      return {
        salt: Number.parseInt(String(signed.salt), 10),
        maker: signed.maker,
        signer: signed.signer,
        taker: signed.taker,
        tokenId: signed.tokenId,
        makerAmount: signed.makerAmount,
        takerAmount: signed.takerAmount,
        expiration: signed.expiration,
        nonce: signed.nonce,
        feeRateBps: signed.feeRateBps,
        side: Number(signed.side) === OrderSide.BUY ? 'BUY' : 'SELL',
        signatureType: signed.signatureType,
        signature: signed.signature,
      };
    },
  };
}

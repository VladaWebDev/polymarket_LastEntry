/**
 * Signing is verified against a throwaway key generated here — never a funded
 * wallet, and never a key from the environment. What matters is the *shape*
 * and determinism of what the venue receives, which does not depend on the
 * account holding anything.
 */
import { describe, expect, it } from 'vitest';
import { createClobSigner } from '../src/execution/clobSigner.js';

// A fixed, published test key. It holds nothing and never will; using a
// constant keeps the signature assertions reproducible.
const THROWAWAY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

describe('CLOB order signer', () => {
  const signer = createClobSigner({ privateKey: THROWAWAY, tickSize: '0.01' });

  it('derives the wallet address from the key', () => {
    expect(signer.address()).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('accepts a key without the 0x prefix', () => {
    const bare = createClobSigner({ privateKey: THROWAWAY.slice(2) });
    expect(bare.address()).toBe(signer.address());
  });

  it('rejects a malformed key at construction, not at the first order', () => {
    // The first signature happens seconds before a close; discovering the
    // wallet was never usable at that moment is the worst case.
    expect(() => createClobSigner({ privateKey: '0xnot-a-key' })).toThrow();
  });

  it('produces a complete, signed order the exchange can verify', async () => {
    const order = await signer.signOrder({
      tokenId: '71321045679252212594626385532706912750332728571942532289631379312455583992563',
      side: 'BUY',
      price: 0.42,
      size: 100,
      expirationSec: 0,
      feeRateBps: 0,
    });
    for (const field of [
      'salt', 'maker', 'signer', 'taker', 'tokenId', 'makerAmount',
      'takerAmount', 'expiration', 'nonce', 'feeRateBps', 'side', 'signatureType', 'signature',
    ] as const) {
      expect(order[field], `missing ${field}`).toBeDefined();
    }
    expect(order.signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
    expect(order.maker.toLowerCase()).toBe(signer.address().toLowerCase());
    expect(order.side).toBe('BUY');
    // 100 shares at 0.42 is $42 of collateral, in 6-decimal USDC units.
    expect(order.makerAmount).toBe('42000000');
    expect(order.takerAmount).toBe('100000000');
  });

  it('signs a SELL from the same key without swapping the amounts', async () => {
    const order = await signer.signOrder({
      tokenId: '7132104567925221259462638553270691275033272857194253228963137931245558399256',
      side: 'SELL',
      price: 0.42,
      size: 100,
      expirationSec: 0,
      feeRateBps: 0,
    });
    expect(order.side).toBe('SELL');
    // Selling gives up the shares to receive the collateral, so the amounts
    // are the mirror of the buy — getting this backwards sells at the wrong
    // price without the venue objecting.
    expect(order.makerAmount).toBe('100000000');
    expect(order.takerAmount).toBe('42000000');
  });

  it('emits the API shape, not the signed struct', async () => {
    // The EIP-712 message carries `side` as a uint8 and `salt` as a string;
    // the REST body wants "BUY"/"SELL" and a numeric salt. Sending the struct
    // verbatim is an order the exchange rejects without explaining why.
    const order = await signer.signOrder({
      tokenId: '1', side: 'BUY', price: 0.5, size: 10, expirationSec: 0, feeRateBps: 0,
    });
    expect(typeof order.salt).toBe('number');
    expect(typeof order.side).toBe('string');
    // And it survives serialisation as the venue will receive it.
    const body = JSON.parse(JSON.stringify({ order })) as { order: Record<string, unknown> };
    expect(body.order['side']).toBe('BUY');
    expect(typeof body.order['salt']).toBe('number');
  });

  it('never puts the private key in the signed order', async () => {
    const order = await signer.signOrder({
      tokenId: '1', side: 'BUY', price: 0.5, size: 10, expirationSec: 0, feeRateBps: 0,
    });
    expect(JSON.stringify(order)).not.toContain(THROWAWAY.slice(2));
  });
});

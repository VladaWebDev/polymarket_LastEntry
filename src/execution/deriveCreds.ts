#!/usr/bin/env node
/**
 * Derive the CLOB API credentials from the wallet key.
 *
 *   npm run derive-creds
 *
 * Polymarket's API uses two levels of authentication. **L1** is a signature
 * from the wallet itself, which is what proves ownership; **L2** is an API
 * key, secret and passphrase used to sign ordinary requests. The L2 set is not
 * something you invent — it is derived from an L1 signature, deterministically,
 * so the same wallet always yields the same credentials.
 *
 * That is why `.env` cannot simply be filled in by hand: those three values
 * have to come from the venue.
 *
 * **What this does to your files.** It rewrites exactly the three credential
 * lines in `.env`, leaving everything else byte-for-byte. Nothing is printed
 * but lengths — a secret echoed to a terminal is a secret in a scrollback
 * buffer, a screenshot and a support ticket.
 *
 * **What it does on the network.** One authenticated request to the venue.
 * Deriving credentials moves no funds and places no orders; it is the step
 * that makes trading *possible*, not a trade.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { Chain, ClobClient } from '@polymarket/clob-client';
import { createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { polygon, polygonAmoy } from 'viem/chains';
import { loadLastEntryConfig } from '../lastentry/config.js';

const ENV_PATH = '.env';
const PLACEHOLDER = '<value>';

/** Replace one `KEY=...` line, or append it when the file has no such line. */
function setEnvLine(text: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  return re.test(text) ? text.replace(re, line) : `${text.replace(/\n*$/, '')}\n${line}\n`;
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(ENV_PATH);
  } catch {
    process.stderr.write(`\n  No ${ENV_PATH} found. Copy .env.example and set PM_PRIVATE_KEY first.\n\n`);
    process.exitCode = 1;
    return;
  }

  const config = loadLastEntryConfig({});
  const pm = config.polymarket;
  const key = pm.privateKey;

  // The same shape check the live preflight applies, run here so the failure
  // arrives before a network round trip rather than after it.
  if (!key || key === PLACEHOLDER) {
    process.stderr.write('\n  PM_PRIVATE_KEY is not set. It is the wallet this derives credentials for.\n\n');
    process.exitCode = 1;
    return;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    process.stderr.write(
      `\n  PM_PRIVATE_KEY is malformed: expected 0x followed by 64 hex characters, got ${key.length}.\n\n`,
    );
    process.exitCode = 1;
    return;
  }

  const account = privateKeyToAccount(key as `0x${string}`);
  // Polygon unless PM_CHAIN_ID says otherwise; the config has no chain field
  // because everything else in the bot is chain-agnostic.
  const chainId = (Number(process.env['PM_CHAIN_ID']) || Chain.POLYGON) as Chain;
  const wallet = createWalletClient({
    account,
    chain: chainId === Chain.AMOY ? polygonAmoy : polygon,
    transport: http(),
  });

  process.stdout.write(`\n  wallet  ${account.address}\n  host    ${pm.clobBase}\n\n  deriving…\n`);

  const client = new ClobClient(pm.clobBase, chainId, wallet as never);
  const creds = await client.createOrDeriveApiKey();

  if (!creds?.key || !creds?.secret || !creds?.passphrase) {
    process.stderr.write('\n  The venue returned an incomplete credential set; nothing written.\n\n');
    process.exitCode = 1;
    return;
  }

  let text = readFileSync(ENV_PATH, 'utf8');
  text = setEnvLine(text, 'PM_API_KEY', creds.key);
  text = setEnvLine(text, 'PM_API_SECRET', creds.secret);
  text = setEnvLine(text, 'PM_API_PASSPHRASE', creds.passphrase);
  writeFileSync(ENV_PATH, text, 'utf8');

  // Lengths only. These are the values that let something trade as you.
  process.stdout.write(
    `\n  written to ${ENV_PATH}:\n` +
      `    PM_API_KEY          ${creds.key.length} chars\n` +
      `    PM_API_SECRET       ${creds.secret.length} chars\n` +
      `    PM_API_PASSPHRASE   ${creds.passphrase.length} chars\n\n` +
      '  Derivation is deterministic: the same wallet yields this same set again,\n' +
      '  so losing them costs a re-run rather than access.\n\n',
  );
}

main().catch((err: unknown) => {
  // The message may quote a request body, so only the error *type* is shown.
  const name = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error';
  process.stderr.write(`\n  Could not derive credentials — ${name}\n\n`);
  process.exitCode = 1;
});

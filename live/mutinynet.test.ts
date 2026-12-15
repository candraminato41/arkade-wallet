// Live check against the real Mutinynet Ark server: send, receive, asset send
// and settle with the wallet's own WalletManager and SDK, no fakes. Run on
// demand with `bun run e2e:live`; it is not part of `test` or `e2e` because it
// needs a funded wallet and a reachable server.
//
// Wallet A is yours: put its 12 words in .env.local (gitignored, which bun
// loads by itself) as LIVE_MUTINYNET_MNEMONIC and fund it from
// https://faucet.mutinynet.com/ (the faucet needs a login, so no script can).
// Wallet B is a fresh throwaway key that pays back what it got at the end.
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  InMemoryBatchRegistrationRepository,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  SingleKey,
  Wallet,
} from '@arkade-os/sdk';
import { NETWORK_PRESETS, saveNetworkSettings } from '../packages/core/src/network-settings.js';
import { inMemoryStore } from '../packages/core/src/test-helpers.js';
import { WalletManager } from '../packages/core/src/wallet-manager.js';

const MUTINYNET = NETWORK_PRESETS.find((preset) => preset.network === 'mutinynet')!;
const PASSWORD = 'live-mutinynet-test';
// Enough for the sends below plus settlement fees, with room for a few runs.
const MIN_FUNDS_SATS = 10_000;
const SEND_SATS = 2_000;
const RETURN_SATS = 1_000;
const ASSET_SUPPLY = 1_000;
const ASSET_SENT = 100;

const POLL_MS = 3_000;
const ARRIVAL_TIMEOUT_MS = 120_000;
const SETTLE_TIMEOUT_MS = 10 * 60_000;

let walletA: WalletManager;
let walletB: Wallet;
let addressA: string;
let addressB: string;
let issuedAssetId: string | undefined;
let isFunded = false;

beforeAll(async () => {
  const mnemonic = process.env.LIVE_MUTINYNET_MNEMONIC;
  if (!mnemonic) {
    throw new Error(
      'LIVE_MUTINYNET_MNEMONIC is not set. Create a Mutinynet wallet (or use a test one), add its 12 words to .env.local as LIVE_MUTINYNET_MNEMONIC="...", fund it from https://faucet.mutinynet.com/ and run again.',
    );
  }
  const store = inMemoryStore();
  await saveNetworkSettings(store, { arkServerUrl: MUTINYNET.arkServerUrl, esploraUrl: MUTINYNET.esploraUrl });
  walletA = new WalletManager(store);
  await walletA.restore(mnemonic, PASSWORD);
  addressA = await walletA.getAddress();

  walletB = await Wallet.create({
    identity: SingleKey.fromRandomBytes(),
    service: { operatorUrl: MUTINYNET.arkServerUrl },
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
      intentRepository: new InMemoryBatchRegistrationRepository(),
    },
  });
  addressB = await walletB.getAddress();
}, 120_000);

afterAll(async () => {
  if (!walletB) return;
  await returnEverythingFromB().catch((e: unknown) => console.warn(`B could not pay its leftovers back to A: ${String(e)}`));
}, 120_000);

describe('live Mutinynet', () => {
  test('wallet A has enough to run, moving boarding funds in first', async () => {
    let balance = await walletA.getBalance();
    if (balance.available < MIN_FUNDS_SATS && balance.boarding.confirmed > 0) {
      await walletA.settle();
      balance = await walletA.getBalance();
    }
    if (balance.available < MIN_FUNDS_SATS) {
      throw new Error(
        `Wallet A has ${balance.available} sats spendable and ${balance.boarding.unconfirmed} unconfirmed boarding; needs ${MIN_FUNDS_SATS}. ` +
          `Send faucet sats to its boarding address ${await walletA.getBoardingAddress()} and wait for 1 confirmation, then run again.`,
      );
    }
    isFunded = true;
  }, SETTLE_TIMEOUT_MS);

  test('send: A pays B, and B receives it', async () => {
    requireFunded();
    const txid = await walletA.send(addressB, SEND_SATS);
    expect(txid).toMatch(/^[0-9a-f]{64}$/);
    await waitFor('B to receive the payment', async () => (await walletB.getBalance()).available >= SEND_SATS);
  }, ARRIVAL_TIMEOUT_MS + 30_000);

  test('receive: B pays A back, and A lists it as received', async () => {
    requireFunded();
    const txid = await walletB.send({ recipients: [{ address: addressA, amount: RETURN_SATS }] });
    await waitFor('A to list the incoming payment', async () =>
      (await walletA.getTransactionHistory()).some((entry) => entry.txid === txid && entry.type === 'receive' && entry.amount === RETURN_SATS),
    );
  }, ARRIVAL_TIMEOUT_MS + 30_000);

  test('asset: A issues an asset, sends part to B, and B sends it back', async () => {
    requireFunded();
    const issued = await walletA.issueAsset({ amount: ASSET_SUPPLY, metadata: { name: 'Live test', ticker: 'LIVE' } });
    issuedAssetId = issued.assetId;
    await waitFor('A to hold the issued asset', async () => (await assetAmountOfA(issued.assetId)) === ASSET_SUPPLY);

    await walletA.sendAsset(addressB, [{ assetId: issued.assetId, amount: ASSET_SENT }]);
    await waitFor('B to hold the asset', async () => (await assetAmountOfB(issued.assetId)) === ASSET_SENT);
    await waitFor('A to show the rest of the supply', async () => (await assetAmountOfA(issued.assetId)) === ASSET_SUPPLY - ASSET_SENT);

    await walletB.send({ recipients: [{ address: addressA, assets: [{ assetId: issued.assetId, amount: BigInt(ASSET_SENT) }] }] });
    await waitFor('A to hold the whole supply again', async () => (await assetAmountOfA(issued.assetId)) === ASSET_SUPPLY);
  }, 4 * ARRIVAL_TIMEOUT_MS);

  test('settle: A renews its coins in a batch, and history labels it a renewal', async () => {
    requireFunded();
    const commitmentTxid = await walletA.settle();
    expect(commitmentTxid).toMatch(/^[0-9a-f]{64}$/);
    await waitFor('the batch to show in A history as a renewal', async () =>
      (await walletA.getTransactionHistory()).some(
        (entry) => (entry.txid === commitmentTxid || entry.onchainTxid === commitmentTxid) && entry.renewal === true,
      ),
    );
    const balance = await walletA.getBalance();
    expect(balance.preconfirmed).toBe(0);
  }, SETTLE_TIMEOUT_MS);
});

function requireFunded(): void {
  if (!isFunded) throw new Error('not run: wallet A is not funded, see the first test');
}

async function assetAmountOfA(assetId: string): Promise<number> {
  const asset = (await walletA.getBalance()).assets.find((a) => a.assetId === assetId);
  return asset ? Number(asset.amount) : 0;
}

async function assetAmountOfB(assetId: string): Promise<number> {
  const asset = (await walletB.getBalance()).assets.find((a) => a.assetId === assetId);
  return asset ? Number(asset.amount) : 0;
}

async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = ARRIVAL_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Timed out after ${timeoutMs / 1000} s waiting for ${what}`);
}

// A test that failed half-way can leave the asset or sats on B; send them back
// so the funded wallet does not drain run after run.
async function returnEverythingFromB(): Promise<void> {
  if (issuedAssetId) {
    const assetLeft = await assetAmountOfB(issuedAssetId);
    if (assetLeft > 0) {
      await walletB.send({ recipients: [{ address: addressA, assets: [{ assetId: issuedAssetId, amount: BigInt(assetLeft) }] }] });
    }
  }
  const satsLeft = (await walletB.getBalance()).available;
  if (satsLeft > 0) await walletB.send({ recipients: [{ address: addressA, amount: satsLeft }] });
}

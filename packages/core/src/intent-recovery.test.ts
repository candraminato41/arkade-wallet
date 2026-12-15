import { describe, expect, test } from 'bun:test';
import type { BatchRegistration, BatchRegistrationRepository, VirtualCoin } from '@arkade-os/sdk';
import { releaseStaleIntents, renewalCommitmentTxids, reservedAsset, STALE_INTENT_MS, unfinishedIntents } from './intent-recovery.js';

const NOW = 10_000_000_000;
const ASSET = 'ab'.repeat(34);

function intent(id: string, state: BatchRegistration['state'], updatedAt: number): BatchRegistration {
  return {
    proofTxId: id,
    state,
    createdAt: updatedAt,
    updatedAt,
    registerProof: 'r',
    registerProofMessage: '{}',
    deleteProof: 'p',
    deleteProofMessage: '{"type":"delete","expire_at":0}',
    partialForfeits: [],
    proofInputs: [{ txid: id.repeat(64).slice(0, 64), vout: 0 }],
  };
}

// Keeps updatedAt as given (the SDK's in-memory repo stamps it with the real clock).
function fakeRepo(): BatchRegistrationRepository {
  const all = new Map<string, BatchRegistration>();
  return {
    getBatchRegistrationsPage: async () => ({ items: [...all.values()] }),
    saveBatchRegistration: async (i: BatchRegistration) => void all.set(i.proofTxId, i),
  } as unknown as BatchRegistrationRepository;
}

describe('stale settlement intents (O-12)', () => {
  test('releases only unfinished intents with no progress for 15 minutes, asking the server to drop them', async () => {
    const repo = fakeRepo();
    await repo.saveBatchRegistration(intent('a', 'batch_in_progress', NOW - STALE_INTENT_MS - 1));
    await repo.saveBatchRegistration(intent('b', 'waiting_for_batch', NOW - 60_000));
    await repo.saveBatchRegistration(intent('c', 'batch_succeeded', NOW - STALE_INTENT_MS - 1));
    const deleted: unknown[] = [];
    const released = await releaseStaleIntents(repo, { deleteIntent: async (i) => void deleted.push(i) }, NOW);
    expect(released).toBe(1);
    expect(deleted).toEqual([{ proof: 'p', message: { type: 'delete', expire_at: 0 } }]);
    expect((await unfinishedIntents(repo)).map((i) => i.proofTxId)).toEqual(['b']);
  });

  test('a server that refuses the delete still leaves the coins freed locally', async () => {
    const repo = fakeRepo();
    await repo.saveBatchRegistration(intent('a', 'waiting_for_batch', NOW - STALE_INTENT_MS - 1));
    await releaseStaleIntents(repo, { deleteIntent: async () => { throw new Error('not found'); } }, NOW);
    expect(await unfinishedIntents(repo)).toEqual([]);
  });

  test('reservedAsset sums the asset an intent holds and says when the oldest can be freed', () => {
    const held = intent('a', 'waiting_for_batch', NOW);
    const coin = { txid: held.proofInputs[0].txid, vout: 0, assets: [{ assetId: ASSET, amount: 140n }] } as unknown as VirtualCoin;
    expect(reservedAsset([held], [coin], ASSET)).toEqual({ amount: 140n, releasableAt: NOW + STALE_INTENT_MS });
    expect(reservedAsset([held], [coin], 'cd'.repeat(34)).amount).toBe(0n);
  });
});

describe('renewal batches', () => {
  function committed(id: string, onchainOutputIndexes: number[] | 'unreadable'): BatchRegistration {
    return {
      ...intent(id, 'batch_succeeded', NOW),
      commitmentTransactionId: `commit-${id}`,
      registerProofMessage:
        onchainOutputIndexes === 'unreadable'
          ? 'not json'
          : JSON.stringify({ type: 'register', onchain_output_indexes: onchainOutputIndexes, valid_at: 0, expire_at: 0 }),
    };
  }

  test('a batch with no onchain output is a renewal; an offboard is not', async () => {
    const repo = fakeRepo();
    await repo.saveBatchRegistration(committed('renew', []));
    await repo.saveBatchRegistration(committed('offboard', [0]));
    expect(await renewalCommitmentTxids(repo)).toEqual(new Set(['commit-renew']));
  });

  test('intents without a commitment or with an unreadable message are skipped', async () => {
    const repo = fakeRepo();
    await repo.saveBatchRegistration({ ...committed('pending', []), commitmentTransactionId: undefined });
    await repo.saveBatchRegistration(committed('broken', 'unreadable'));
    expect((await renewalCommitmentTxids(repo)).size).toBe(0);
  });
});

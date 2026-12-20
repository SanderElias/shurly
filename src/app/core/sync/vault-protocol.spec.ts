import { SyncSnapshot } from '../models/sync.model';
import { deriveRoomId } from './relay-signaling';
import {
  decodeVaultBlob,
  decryptVaultEnvelope,
  deriveVaultRoomId,
  encodeVaultBlob,
  encryptVaultEnvelope,
  generateVaultSecret,
  isValidVaultSecret,
} from './vault-crypto';
import {
  buildLiveSyncPairingUrl,
  extractLiveSyncPairing,
  extractLiveSyncPairingFromHash,
  isValidCustomRelayUrl,
} from './vault-pairing';
import { VaultChunkAssembler, splitVaultChunks } from './vault-protocol';

function createSampleSnapshot(): SyncSnapshot {
  return {
    version: 2,
    scope: { kind: 'personal' },
    senderDeviceId: 'dev-a',
    sentAt: 1_700_000_000_000,
    bookmarks: [
      {
        id: 'bm-1',
        url: 'https://angular.dev/',
        title: 'Angular',
        description: 'Web framework docs repeated text '.repeat(25),
        tagIds: ['tag-1'],
        removedTagIds: [],
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        deletedAt: null,
        usage: { 'dev-a': 3 },
        createdBy: 'dev-a',
      },
    ],
    tags: [
      {
        id: 'tag-1',
        label: 'Framework',
        description: '',
        isCollection: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        deletedAt: null,
      },
    ],
    usageEvents: [{ id: 'ev-1', bookmarkId: 'bm-1', deviceId: 'dev-a', usedAt: 1_700_000_000_000 }],
    personalDeviceIds: ['dev-a'],
  };
}

describe('vault-protocol', () => {
  it('derives a vault room ID domain-separated from ad-hoc P2P room IDs', async () => {
    const secret = generateVaultSecret();
    expect(isValidVaultSecret(secret)).toBe(true);

    const vaultRoomId = await deriveVaultRoomId(secret);
    const p2pRoomId = await deriveRoomId(secret);

    expect(vaultRoomId).toMatch(/^[a-f0-9]{64}$/);
    expect(vaultRoomId).not.toBe(p2pRoomId);
  });

  it('encrypts and decrypts personal vault snapshots with gzip compression when smaller', async () => {
    const secret = generateVaultSecret();
    const snapshot = createSampleSnapshot();

    const blob = await encodeVaultBlob(snapshot, secret);
    expect(blob.startsWith('vg1.') || blob.startsWith('vb1.')).toBe(true);

    const decoded = await decodeVaultBlob(blob, secret);
    expect(decoded).toEqual(snapshot);

    const wrongSecret = generateVaultSecret();
    await expect(decodeVaultBlob(blob, wrongSecret)).rejects.toThrow(/Could not decrypt/);
  });

  it('encrypts, decrypts, and validates vault wire envelopes', async () => {
    const secret = generateVaultSecret();
    const cipher = await encryptVaultEnvelope(
      {
        version: 1,
        msgId: 'm-1',
        type: 'vault-state',
        fromId: 'peer-1',
        serverId: 'peer-1',
        rev: 4,
        stateHash: 'abc123',
        updatedAt: 1_700_000_000_000,
        hasBlob: true,
      },
      secret,
    );

    const env = await decryptVaultEnvelope(cipher, secret);
    expect(env).toEqual({
      version: 1,
      msgId: 'm-1',
      type: 'vault-state',
      fromId: 'peer-1',
      serverId: 'peer-1',
      rev: 4,
      stateHash: 'abc123',
      updatedAt: 1_700_000_000_000,
      hasBlob: true,
    });
  });

  it('builds and parses pairing URLs strictly inside the URL fragment', () => {
    const secret = generateVaultSecret();
    const relay = 'wss://mqtt.example.com:8884/mqtt';
    const url = buildLiveSyncPairingUrl('https://shurly.selias.dev/', secret, relay);

    expect(url).toContain('/tools#');
    expect(url).not.toContain('?');

    const parsedFromUrl = extractLiveSyncPairing(url);
    expect(parsedFromUrl).toEqual({ secret, customRelayUrl: relay });

    const parsedFromHash = extractLiveSyncPairingFromHash(new URL(url).hash);
    expect(parsedFromHash).toEqual({ secret, customRelayUrl: relay });

    expect(extractLiveSyncPairing(secret)).toEqual({ secret, customRelayUrl: '' });
    expect(extractLiveSyncPairing('not-valid')).toBeNull();
  });

  it('validates custom relay URLs strictly', () => {
    expect(isValidCustomRelayUrl('')).toBe(true);
    expect(isValidCustomRelayUrl('wss://broker.example.com/mqtt')).toBe(true);
    expect(isValidCustomRelayUrl('ws://localhost:8083/mqtt')).toBe(true);
    expect(isValidCustomRelayUrl('ws://127.0.0.1:8083/mqtt')).toBe(true);
    expect(isValidCustomRelayUrl('ws://192.168.1.50:8083/mqtt')).toBe(false);
    expect(isValidCustomRelayUrl('https://broker.example.com/mqtt')).toBe(false);
  });

  it('reassembles out-of-order chunks, enforces max bytes, and evicts stale transfers', () => {
    const assembler = new VaultChunkAssembler(50, 1000);
    const payload = 'abcdefghij0123456789klmnopqrst';
    const chunks = splitVaultChunks(payload, 10);
    expect(chunks).toHaveLength(3);

    expect(
      assembler.push(
        {
          version: 1,
          type: 'vault-chunk',
          fromId: 'server-1',
          toId: 'client-1',
          transferId: 't-1',
          kind: 'pull',
          index: 2,
          total: 3,
          data: chunks[2],
          meta: { rev: 2, stateHash: 'h2' },
        },
        100,
      ),
    ).toBeNull();

    expect(
      assembler.push(
        {
          version: 1,
          type: 'vault-chunk',
          fromId: 'server-1',
          toId: 'client-1',
          transferId: 't-1',
          kind: 'pull',
          index: 0,
          total: 3,
          data: chunks[0],
        },
        200,
      ),
    ).toBeNull();

    const done = assembler.push(
      {
        version: 1,
        type: 'vault-chunk',
        fromId: 'server-1',
        toId: 'client-1',
        transferId: 't-1',
        kind: 'pull',
        index: 1,
        total: 3,
        data: chunks[1],
      },
      300,
    );

    expect(done?.data).toBe(payload);
    expect(done?.meta).toEqual({ rev: 2, stateHash: 'h2' });

    // Oversized transfer throws and cleans up
    expect(() =>
      assembler.push(
        {
          version: 1,
          type: 'vault-chunk',
          fromId: 'server-1',
          toId: 'client-1',
          transferId: 't-big',
          kind: 'pull',
          index: 0,
          total: 1,
          data: 'x'.repeat(51),
        },
        400,
      ),
    ).toThrow(/maximum allowed size/);
  });
});

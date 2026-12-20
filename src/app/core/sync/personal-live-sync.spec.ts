import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { LibraryStore } from '../library-store';
import { SettingsStore } from '../settings-store';
import {
  LIVE_SYNC_DEBOUNCE_MS,
  LIVE_SYNC_HELLO_RETRY_DELAYS_MS,
  PersonalLiveSyncService,
  VAULT_RELAY_POOL_FACTORY,
  VaultRelayPoolHandle,
} from './personal-live-sync';
import { RelayEndpoint } from './relay-adapter';
import { computeScopeStateHash } from './sync-engine';
import {
  decryptVaultEnvelope,
  encodeVaultBlob,
  encryptVaultEnvelope,
  generateVaultSecret,
} from './vault-crypto';
import { VaultChunkAssembler, VaultEnvelope, splitVaultChunks } from './vault-protocol';

interface MockPoolRecord {
  readonly roomId: string;
  readonly endpoints: readonly RelayEndpoint[];
  readonly deliver: (payload: string) => void;
  readonly published: string[];
  closed: boolean;
}

class MockVaultBus {
  readonly pools: MockPoolRecord[] = [];
  readonly assembler = new VaultChunkAssembler();
  rev = 0;
  stateHash = '';
  blob: string | null = null;
  serverId = 'home-peer-1';
  secret = '';
  conflictNextPush = false;
  helloCount = 0;
  ignoreHellosRemaining = 0;

  createFactory() {
    return (
      endpoints: readonly RelayEndpoint[],
      roomId: string,
      onMessage: (payload: string) => void,
    ): VaultRelayPoolHandle => {
      const record: MockPoolRecord = {
        roomId,
        endpoints,
        deliver: onMessage,
        published: [],
        closed: false,
      };
      this.pools.push(record);
      return {
        ready: Promise.resolve(),
        connectedUrls: endpoints.map((e) => e.url),
        publish: (payload: string) => {
          if (record.closed) return;
          record.published.push(payload);
          void this.handleClientPublish(record, payload);
        },
        close: () => {
          record.closed = true;
        },
      };
    };
  }

  async broadcastToActive(env: VaultEnvelope): Promise<void> {
    const cipher = await encryptVaultEnvelope(env, this.secret);
    for (const pool of this.pools) {
      if (!pool.closed) {
        pool.deliver(cipher);
      }
    }
  }

  private async handleClientPublish(pool: MockPoolRecord, cipher: string): Promise<void> {
    const env = await decryptVaultEnvelope(cipher, this.secret);
    if (env.type === 'vault-hello') {
      this.helloCount += 1;
      if (this.ignoreHellosRemaining > 0) {
        this.ignoreHellosRemaining -= 1;
        return;
      }
      await this.sendToPool(pool, {
        version: 1,
        msgId: `state-${Date.now()}-${Math.random()}`,
        type: 'vault-state',
        fromId: this.serverId,
        serverId: this.serverId,
        rev: this.rev,
        stateHash: this.stateHash,
        updatedAt: Date.now(),
        hasBlob: this.blob !== null,
      });
      return;
    }

    if (env.type === 'vault-pull-req') {
      await this.streamBlob(pool, env.fromId, env.requestId);
      return;
    }

    if (env.type === 'vault-chunk' && env.kind === 'push') {
      const completed = this.assembler.push(env);
      if (!completed) return;

      const requestId = completed.meta.requestId ?? 'req';
      const baseRev = completed.meta.baseRev ?? -1;

      if (this.conflictNextPush || baseRev !== this.rev) {
        this.conflictNextPush = false;
        await this.sendToPool(pool, {
          version: 1,
          msgId: `conflict-${Date.now()}-${Math.random()}`,
          type: 'vault-push-conflict',
          fromId: this.serverId,
          toId: env.fromId,
          requestId,
          rev: this.rev,
          stateHash: this.stateHash,
          updatedAt: Date.now(),
        });
        await this.streamBlob(pool, env.fromId, requestId);
        return;
      }

      this.rev += 1;
      this.stateHash = completed.meta.stateHash ?? '';
      this.blob = completed.data;

      await this.sendToPool(pool, {
        version: 1,
        msgId: `ack-${Date.now()}-${Math.random()}`,
        type: 'vault-push-ack',
        fromId: this.serverId,
        toId: env.fromId,
        requestId,
        rev: this.rev,
        stateHash: this.stateHash,
        updatedAt: Date.now(),
      });
    }
  }

  private async streamBlob(pool: MockPoolRecord, toId: string, requestId: string): Promise<void> {
    if (!this.blob) return;
    const chunks = splitVaultChunks(this.blob, 500);
    const transferId = `tx-${Date.now()}-${Math.random()}`;
    for (let i = 0; i < chunks.length; i++) {
      await this.sendToPool(pool, {
        version: 1,
        msgId: `chunk-${transferId}-${i}`,
        type: 'vault-chunk',
        fromId: this.serverId,
        toId,
        transferId,
        kind: 'pull',
        index: i,
        total: chunks.length,
        data: chunks[i],
        meta: {
          requestId,
          rev: this.rev,
          stateHash: this.stateHash,
          updatedAt: Date.now(),
        },
      });
    }
  }

  private async sendToPool(pool: MockPoolRecord, env: VaultEnvelope): Promise<void> {
    if (pool.closed) return;
    const cipher = await encryptVaultEnvelope(env, this.secret);
    pool.deliver(cipher);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition.');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe('PersonalLiveSyncService', () => {
  let bus: MockVaultBus;
  let settings: SettingsStore;
  let store: LibraryStore;
  let service: PersonalLiveSyncService;
  let doc: Document;

  beforeEach(() => {
    globalThis.localStorage?.clear();
    bus = new MockVaultBus();
    bus.secret = generateVaultSecret();

    TestBed.configureTestingModule({
      providers: [
        { provide: VAULT_RELAY_POOL_FACTORY, useValue: bus.createFactory() },
        { provide: LIVE_SYNC_DEBOUNCE_MS, useValue: 25 },
        { provide: LIVE_SYNC_HELLO_RETRY_DELAYS_MS, useValue: [40, 80, 120] },
      ],
    });

    doc = TestBed.inject(DOCUMENT);
    settings = TestBed.inject(SettingsStore);
    store = TestBed.inject(LibraryStore);
    service = TestBed.inject(PersonalLiveSyncService);
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('stays completely dormant with zero relay connections when unconfigured', async () => {
    TestBed.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(service.status()).toBe('disabled');
    expect(bus.pools).toHaveLength(0);
  });

  it('seeds an empty home vault and pushes subsequent debounced local edits', async () => {
    await store.addBookmark({
      url: 'https://angular.dev',
      title: 'Angular',
      description: '',
      tags: ['web'],
    });

    settings.savePersonalLiveSync({ enabled: true, secret: bus.secret });
    TestBed.tick();

    await waitFor(() => service.status() === 'synced' && bus.rev === 1);
    expect(service.serverOnline()).toBe(true);
    expect(service.serverRev()).toBe(1);

    // Local edit triggers a debounced push (rev 1 -> 2)
    await store.addBookmark({
      url: 'https://vitest.dev',
      title: 'Vitest',
      description: '',
      tags: ['testing'],
    });
    TestBed.tick();

    await waitFor(() => bus.rev === 2 && service.status() === 'synced');
    expect(service.serverRev()).toBe(2);
  });

  it('pulls from an existing home vault, merges without echo loops, and resolves CAS conflicts', async () => {
    // Seed server with a snapshot from another device
    const remoteSnapshot = {
      version: 2 as const,
      scope: { kind: 'personal' as const },
      senderDeviceId: 'laptop-device',
      sentAt: Date.now(),
      bookmarks: [
        {
          id: 'remote-bm-1',
          url: 'https://open-props.style/',
          title: 'Open Props',
          description: 'CSS tokens',
          tagIds: [],
          removedTagIds: [],
          createdAt: Date.now() - 1000,
          updatedAt: Date.now() - 1000,
          deletedAt: null,
          usage: {},
          createdBy: 'laptop-device',
        },
      ],
      tags: [],
      usageEvents: [],
      personalDeviceIds: ['laptop-device'],
    };
    bus.rev = 3;
    bus.stateHash = 'remote-hash-v3';
    bus.blob = await encodeVaultBlob(remoteSnapshot, bus.secret);

    // Local device also has a bookmark created offline
    await store.addBookmark({
      url: 'https://shurly.selias.dev/',
      title: 'ShURLy',
      description: '',
      tags: [],
    });

    // Simulate a concurrent push conflict on the first push attempt
    bus.conflictNextPush = true;

    settings.savePersonalLiveSync({ enabled: true, secret: bus.secret });
    TestBed.tick();

    await waitFor(
      () =>
        service.status() === 'synced' &&
        store.bookmarks().some((b) => b.title === 'Open Props') &&
        store.bookmarks().some((b) => b.title === 'ShURLy') &&
        bus.rev === 4,
    );

    const revAfterConverge = bus.rev;
    await new Promise((r) => setTimeout(r, 80));
    // Verify no echo push loop occurred after convergence
    expect(bus.rev).toBe(revAfterConverge);
  });

  it('disconnects immediately when document becomes hidden and reconnects on visible (battery safety)', async () => {
    settings.savePersonalLiveSync({ enabled: true, secret: bus.secret });
    TestBed.tick();
    await waitFor(() => service.status() === 'synced');

    expect(bus.pools).toHaveLength(1);
    expect(bus.pools[0].closed).toBe(false);

    // Simulate backgrounding the PWA/tab
    Object.defineProperty(doc, 'visibilityState', { value: 'hidden', configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => bus.pools[0].closed && service.status() === 'idle');

    // Simulate returning to foreground
    Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => bus.pools.length === 2 && service.status() === 'synced');
  });

  it('retries vault-hello with bounded backoff when initial hello is missed, discovers server, and stops retrying', async () => {
    // Drop the first hello (e.g. faster broker connected before a shared broker was ready)
    bus.ignoreHellosRemaining = 1;

    settings.savePersonalLiveSync({ enabled: true, secret: bus.secret });
    TestBed.tick();

    await waitFor(() => service.status() === 'synced' && service.serverOnline());
    expect(bus.helloCount).toBe(2);

    // Wait beyond the remaining backoff delays to confirm retries stopped once server replied
    await new Promise((r) => setTimeout(r, 220));
    expect(bus.helloCount).toBe(2);
  });

  it('bounds hello retries when server is offline and cancels immediately when backgrounded', async () => {
    bus.ignoreHellosRemaining = 99;

    settings.savePersonalLiveSync({ enabled: true, secret: bus.secret });
    TestBed.tick();

    // Initial hello fires, then background immediately before retries fire
    await waitFor(() => bus.helloCount === 1);
    Object.defineProperty(doc, 'visibilityState', { value: 'hidden', configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => service.status() === 'idle');

    // Wait beyond retry schedule to confirm pending retry timer was cancelled
    await new Promise((r) => setTimeout(r, 150));
    expect(bus.helloCount).toBe(1);

    // Return to foreground: expect 1 initial hello + 3 bounded retries (total 5) and then stop
    Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => bus.helloCount === 5);
    expect(service.status()).toBe('waiting-server');

    // Wait past the largest delay to ensure zero continuous polling
    await new Promise((r) => setTimeout(r, 180));
    expect(bus.helloCount).toBe(5);
  });

  it('pulls and reconciles when remote vault differs only in LWW metadata despite identical visible fields', async () => {
    await store.addBookmark({
      url: 'https://angular.dev/',
      title: 'Angular',
      description: 'Framework docs',
      tags: ['web'],
    });
    const localSnapshot = await store.buildSyncSnapshot({ kind: 'personal' });
    const baseBm = localSnapshot.bookmarks[0];
    const remoteSnapshot = {
      ...localSnapshot,
      bookmarks: [
        {
          ...baseBm,
          removedTagIds: ['tag-removed-elsewhere'],
          tagUpdatedAt: {
            ...(baseBm.tagUpdatedAt ?? {}),
            'tag-removed-elsewhere': baseBm.updatedAt,
          },
        },
      ],
    };

    const localHash = await store.computeStateHash({ kind: 'personal' });
    const remoteHash = computeScopeStateHash(
      {
        bookmarks: remoteSnapshot.bookmarks,
        tags: remoteSnapshot.tags,
        usageEvents: remoteSnapshot.usageEvents,
        personalDeviceIds: remoteSnapshot.personalDeviceIds,
      },
      { kind: 'personal' },
    );
    expect(remoteHash).not.toBe(localHash);

    bus.rev = 2;
    bus.stateHash = remoteHash;
    bus.blob = await encodeVaultBlob(remoteSnapshot, bus.secret);

    settings.savePersonalLiveSync({ enabled: true, secret: bus.secret });
    TestBed.tick();

    await waitFor(
      () =>
        service.status() === 'synced' &&
        (store.bookmarks().find((b) => b.id === baseBm.id)?.removedTagIds ?? []).includes(
          'tag-removed-elsewhere',
        ),
    );
    // Converged cleanly to the server's state hash without an unnecessary push
    expect(bus.rev).toBe(2);
    expect(await store.computeStateHash({ kind: 'personal' })).toBe(remoteHash);
  });
});

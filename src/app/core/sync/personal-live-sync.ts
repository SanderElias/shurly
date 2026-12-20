import { DOCUMENT } from '@angular/common';
import {
  DestroyRef,
  InjectionToken,
  Service,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { LibraryStore } from '../library-store';
import { LiveSyncProfile, SettingsStore } from '../settings-store';
import { MqttRelayAdapter } from './mqtt-relay';
import { DEFAULT_RELAY_ENDPOINTS, RelayEndpoint, RelayPool } from './relay-adapter';
import { SyncSession } from './sync-session';
import { bindBrowserLifecycle, createTabLeader } from './tab-leader';
import {
  decodeVaultBlob,
  decryptVaultEnvelope,
  deriveVaultRoomId,
  encodeVaultBlob,
  encryptVaultEnvelope,
  randomVaultNonce,
} from './vault-crypto';
import {
  VAULT_CHUNK_CHARS,
  VAULT_CHUNK_DELAY_MS,
  VaultChunkAssembler,
  VaultEnvelope,
  splitVaultChunks,
} from './vault-protocol';

export type PersonalLiveSyncStatus =
  | 'disabled'
  | 'idle'
  | 'connecting'
  | 'waiting-server'
  | 'syncing'
  | 'synced'
  | 'offline'
  | 'error';

export interface VaultRelayPoolHandle {
  readonly ready: Promise<void>;
  readonly connectedUrls: string[];
  publish(payload: string): void;
  close(): void;
}

export type VaultRelayPoolFactory = (
  endpoints: readonly RelayEndpoint[],
  roomId: string,
  onMessage: (payload: string) => void,
) => VaultRelayPoolHandle;

export const VAULT_RELAY_POOL_FACTORY = new InjectionToken<VaultRelayPoolFactory>(
  'VAULT_RELAY_POOL_FACTORY',
  {
    providedIn: 'root',
    factory: () => (endpoints, roomId, onMessage) =>
      new RelayPool(endpoints, [new MqttRelayAdapter()], roomId, onMessage),
  },
);

export const LIVE_SYNC_DEBOUNCE_MS = new InjectionToken<number>('LIVE_SYNC_DEBOUNCE_MS', {
  providedIn: 'root',
  factory: () => 1_800,
});

export const LIVE_SYNC_HELLO_RETRY_DELAYS_MS = new InjectionToken<readonly number[]>(
  'LIVE_SYNC_HELLO_RETRY_DELAYS_MS',
  {
    providedIn: 'root',
    factory: () => [1_500, 4_000, 10_000],
  },
);

interface MirroredSyncStatus {
  readonly status: PersonalLiveSyncStatus;
  readonly serverOnline: boolean;
  readonly serverRev: number;
  readonly lastSyncedAt: number | null;
  readonly lastError: string;
}

const STATUS_CHANNEL_NAME = 'shurly-live-sync-status';
const LEADER_LOCK_NAME = 'shurly-personal-live-sync-leader';
const PERSONAL_SCOPE = { kind: 'personal' } as const;
const OP_TIMEOUT_MS = 15_000;
const MAX_CONFLICT_RETRIES = 3;
const SEEN_MSG_LIMIT = 300;

/**
 * Battery-friendly, foreground-only Personal Live Sync client.
 *
 * Connects to the user's E2EE personal vault room only when enabled, visible, and online;
 * disconnects immediately on backgrounding/offline; uses Web Locks + BroadcastChannel
 * so multiple open tabs share a single relay connection.
 */
@Service()
export class PersonalLiveSyncService {
  private readonly settings = inject(SettingsStore);
  private readonly store = inject(LibraryStore);
  private readonly manualSync = inject(SyncSession);
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly poolFactory = inject(VAULT_RELAY_POOL_FACTORY);
  private readonly debounceMs = inject(LIVE_SYNC_DEBOUNCE_MS);
  private readonly helloRetryDelaysMs = inject(LIVE_SYNC_HELLO_RETRY_DELAYS_MS);

  private readonly _status = signal<PersonalLiveSyncStatus>('disabled');
  private readonly _serverOnline = signal<boolean>(false);
  private readonly _serverRev = signal<number>(0);
  private readonly _lastSyncedAt = signal<number | null>(null);
  private readonly _lastError = signal<string>('');

  readonly status = this._status.asReadonly();
  readonly serverOnline = this._serverOnline.asReadonly();
  readonly serverRev = this._serverRev.asReadonly();
  readonly lastSyncedAt = this._lastSyncedAt.asReadonly();
  readonly lastError = this._lastError.asReadonly();
  readonly isEnabled = computed(() => Boolean(this.settings.personalLiveSync()?.enabled));

  private activeProfileKey = '';
  private activeSecret = '';
  private sessionId = '';
  private pool: VaultRelayPoolHandle | null = null;
  private readonly seenMsgIds = new Set<string>();
  private readonly assembler = new VaultChunkAssembler();

  private serverSessionId = '';
  private serverStateHash = '';
  private serverHasBlob = false;
  private lastPulledRev = -1;

  private busyOp: 'pull' | 'push' | null = null;
  private activeRequestId = '';
  private opTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private helloRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private conflictRetries = 0;
  private pendingReconcile = false;
  private lastObservedMutationVersion = 0;
  private destroyed = false;

  private readonly leader = createTabLeader<MirroredSyncStatus>({
    lockName: LEADER_LOCK_NAME,
    channelName: STATUS_CHANNEL_NAME,
    destroyRef: this.destroyRef,
    shouldLead: () => this.isEnabled() && this.isVisible() && this.isOnline(),
    onBecomeLeader: () => {
      const latest = this.settings.personalLiveSync();
      if (latest?.enabled) {
        void this.connectRelay(latest);
      }
    },
    onStatusFromLeader: (mirrored) => {
      if (!this.isEnabled()) return;
      this._status.set(mirrored.status);
      this._serverOnline.set(mirrored.serverOnline);
      this._serverRev.set(mirrored.serverRev);
      this._lastSyncedAt.set(mirrored.lastSyncedAt);
      this._lastError.set(mirrored.lastError);
    },
    onSyncNowRequested: () => {
      void this.syncNow();
    },
  });

  readonly isLeaderTab = this.leader.isLeader;

  private readonly browserLifecycle = bindBrowserLifecycle(this.doc, this.destroyRef, {
    onVisibilityChange: () => void this.evaluateLifecycle(),
    onOnline: () => void this.evaluateLifecycle(),
    onOffline: () => this.disconnectRelay('offline'),
    onPageHide: () => {
      this.disconnectRelay('idle');
      this.leader.release();
    },
  });

  private readonly profileSyncEffect = effect(() => {
    const profile = this.settings.personalLiveSync();
    const nextKey = profile?.enabled ? `${profile.secret}|${profile.customRelayUrl}` : '';
    if (nextKey === this.activeProfileKey) {
      return;
    }
    this.activeProfileKey = nextKey;
    this.resetSyncState();
    if (!nextKey) {
      this.disconnectRelay('disabled');
      this.leader.release();
      return;
    }
    void this.evaluateLifecycle();
  });

  private readonly localMutationEffect = effect(() => {
    const version = this.store.localMutationVersion();
    if (version === this.lastObservedMutationVersion) {
      return;
    }
    this.lastObservedMutationVersion = version;
    if (this.isEnabled() && this.leader.isLeader()) {
      this.scheduleDebouncedSync();
    }
  });

  private readonly manualBurstResumeEffect = effect(() => {
    if (
      this.manualSync.activeBurstCount() === 0 &&
      this.pendingReconcile &&
      this.leader.isLeader()
    ) {
      this.pendingReconcile = false;
      void this.reconcileWithServer();
    }
  });

  private readonly teardown = this.destroyRef.onDestroy(() => {
    this.destroyed = true;
    this.clearTimers();
    this.disconnectRelay('disabled');
  });

  async syncNow(): Promise<void> {
    const profile = this.settings.personalLiveSync();
    if (!profile?.enabled) {
      return;
    }
    if (!this.isOnline()) {
      this.updateStatus('offline');
      return;
    }
    if (!this.leader.isLeader()) {
      this.leader.requestSyncFromLeader();
      await this.evaluateLifecycle();
      return;
    }
    if (!this.pool) {
      await this.connectRelay(profile);
      return;
    }
    if (this._serverOnline() && this.serverSessionId) {
      await this.reconcileWithServer();
    } else {
      const currentPool = this.pool;
      await this.sendHello();
      if (!this.destroyed && this.pool === currentPool && !this._serverOnline()) {
        this.scheduleHelloRetry(0, currentPool);
      }
    }
  }

  private isVisible(): boolean {
    const state = this.doc.visibilityState;
    return state === undefined || state === 'visible';
  }

  private isOnline(): boolean {
    return globalThis.navigator?.onLine !== false;
  }

  private async evaluateLifecycle(): Promise<void> {
    if (this.destroyed) return;
    const profile = this.settings.personalLiveSync();
    if (!profile?.enabled) {
      this.disconnectRelay('disabled');
      this.leader.release();
      return;
    }
    if (!this.isVisible()) {
      this.disconnectRelay('idle');
      this.leader.release();
      return;
    }
    if (!this.isOnline()) {
      this.disconnectRelay('offline');
      this.leader.release();
      return;
    }
    if (!this.leader.isLeader()) {
      this.leader.acquire();
      return;
    }
    if (!this.pool || this.activeSecret !== profile.secret) {
      await this.connectRelay(profile);
    } else {
      const currentPool = this.pool;
      await this.sendHello();
      if (!this.destroyed && this.pool === currentPool && !this._serverOnline()) {
        this.scheduleHelloRetry(0, currentPool);
      }
    }
  }

  private async connectRelay(profile: LiveSyncProfile): Promise<void> {
    this.disconnectRelay('connecting');
    this.activeSecret = profile.secret;
    this.sessionId = randomVaultNonce();
    this.seenMsgIds.clear();
    this.assembler.clear();
    this._lastError.set('');
    this.updateStatus('connecting');

    let roomId: string;
    try {
      roomId = await deriveVaultRoomId(profile.secret);
    } catch (err) {
      this._lastError.set(
        err instanceof Error ? err.message : 'Web Crypto is unavailable in this context.',
      );
      this.updateStatus('error');
      return;
    }

    if (this.destroyed || this.activeSecret !== profile.secret || !this.isEnabled()) {
      return;
    }

    const endpoints: readonly RelayEndpoint[] = profile.customRelayUrl
      ? [{ protocol: 'mqtt', url: profile.customRelayUrl }]
      : DEFAULT_RELAY_ENDPOINTS;

    const currentSessionId = this.sessionId;
    const pool = this.poolFactory(endpoints, roomId, (rawCiphertext) => {
      if (this.destroyed || this.sessionId !== currentSessionId) {
        return;
      }
      void this.handleIncomingCiphertext(rawCiphertext, profile.secret, currentSessionId);
    });
    this.pool = pool;

    try {
      await pool.ready;
    } catch (err) {
      if (this.pool !== pool) return;
      this.disconnectRelay(this.isOnline() ? 'error' : 'offline');
      if (this.isOnline()) {
        this._lastError.set(
          err instanceof Error ? err.message : 'Could not connect to sync relay.',
        );
        this.broadcastStatus();
      }
      return;
    }

    if (this.destroyed || this.pool !== pool) {
      return;
    }

    this.updateStatus('waiting-server');
    await this.sendHello();
    if (!this.destroyed && this.pool === pool && !this._serverOnline()) {
      this.scheduleHelloRetry(0, pool);
    }
  }

  private disconnectRelay(nextStatus: PersonalLiveSyncStatus): void {
    this.clearTimers();
    this.busyOp = null;
    this.activeRequestId = '';
    this.assembler.clear();
    if (this.pool) {
      this.pool.close();
      this.pool = null;
    }
    this._serverOnline.set(false);
    this.serverSessionId = '';
    this.updateStatus(nextStatus);
  }

  private resetSyncState(): void {
    this.serverSessionId = '';
    this.serverStateHash = '';
    this.serverHasBlob = false;
    this.lastPulledRev = -1;
    this.conflictRetries = 0;
    this._serverRev.set(0);
    this._serverOnline.set(false);
    this._lastError.set('');
  }

  private clearTimers(): void {
    if (this.opTimer !== null) {
      clearTimeout(this.opTimer);
      this.opTimer = null;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.clearHelloRetryTimer();
  }

  private clearHelloRetryTimer(): void {
    if (this.helloRetryTimer !== null) {
      clearTimeout(this.helloRetryTimer);
      this.helloRetryTimer = null;
    }
  }

  private scheduleHelloRetry(attempt: number, pool: VaultRelayPoolHandle): void {
    this.clearHelloRetryTimer();
    if (
      this.destroyed ||
      this.pool !== pool ||
      this._serverOnline() ||
      !this.isEnabled() ||
      !this.isVisible() ||
      !this.isOnline()
    ) {
      return;
    }
    const delayMs = this.helloRetryDelaysMs[attempt];
    if (delayMs === undefined) {
      return;
    }
    this.helloRetryTimer = setTimeout(() => {
      this.helloRetryTimer = null;
      if (
        this.destroyed ||
        this.pool !== pool ||
        this._serverOnline() ||
        !this.isEnabled() ||
        !this.isVisible() ||
        !this.isOnline()
      ) {
        return;
      }
      void this.sendHello()
        .then(() => {
          this.scheduleHelloRetry(attempt + 1, pool);
        })
        .catch(() => undefined);
    }, delayMs);
  }

  private scheduleDebouncedSync(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.destroyed || !this.isEnabled() || !this.isVisible() || !this.isOnline()) {
        return;
      }
      if (!this.pool) {
        const profile = this.settings.personalLiveSync();
        if (profile?.enabled) void this.connectRelay(profile);
        return;
      }
      if (this._serverOnline() && this.serverSessionId) {
        void this.reconcileWithServer();
      } else {
        void this.sendHello();
      }
    }, this.debounceMs);
  }

  private async publishEnvelope(envelope: VaultEnvelope): Promise<void> {
    if (!this.pool || !this.activeSecret) {
      return;
    }
    const stamped: VaultEnvelope = envelope.msgId
      ? envelope
      : { ...envelope, msgId: randomVaultNonce() };
    this.pool.publish(await encryptVaultEnvelope(stamped, this.activeSecret));
  }

  private async sendHello(): Promise<void> {
    if (this.destroyed || !this.pool) return;
    await this.store.whenReady;
    const localHash = await this.store.computeStateHash(PERSONAL_SCOPE);
    if (this.destroyed || !this.pool) return;
    await this.publishEnvelope({
      version: 1,
      type: 'vault-hello',
      fromId: this.sessionId,
      deviceId: this.store.deviceId(),
      stateHash: localHash,
      knownRev: this._serverRev(),
    });
  }

  private async handleIncomingCiphertext(
    rawCiphertext: string,
    secret: string,
    expectedSessionId: string,
  ): Promise<void> {
    let env: VaultEnvelope;
    try {
      env = await decryptVaultEnvelope(rawCiphertext, secret);
    } catch {
      return;
    }
    if (this.destroyed || this.sessionId !== expectedSessionId || env.fromId === this.sessionId) {
      return;
    }
    if (env.msgId) {
      if (this.seenMsgIds.has(env.msgId)) return;
      this.seenMsgIds.add(env.msgId);
      if (this.seenMsgIds.size > SEEN_MSG_LIMIT) {
        const oldest = this.seenMsgIds.values().next().value;
        if (oldest) this.seenMsgIds.delete(oldest);
      }
    }

    switch (env.type) {
      case 'vault-state':
        this.clearHelloRetryTimer();
        this.serverSessionId = env.fromId;
        this.serverStateHash = env.stateHash;
        this.serverHasBlob = env.hasBlob;
        this._serverRev.set(env.rev);
        this._serverOnline.set(true);
        this._lastError.set('');
        await this.reconcileWithServer();
        break;

      case 'vault-chunk':
        if (env.toId === this.sessionId && env.kind === 'pull') {
          await this.handleIncomingPullChunk(env, secret);
        }
        break;

      case 'vault-push-ack':
        if (env.toId !== this.sessionId || env.requestId !== this.activeRequestId) return;
        this.finishOp();
        this.conflictRetries = 0;
        this.serverStateHash = env.stateHash;
        this.serverHasBlob = true;
        this.lastPulledRev = env.rev;
        this._serverRev.set(env.rev);
        this._lastSyncedAt.set(Date.now());
        this._lastError.set('');
        this.updateStatus('synced');
        void this.reconcileWithServer();
        break;

      case 'vault-push-conflict':
        if (env.toId !== this.sessionId || env.requestId !== this.activeRequestId) return;
        this.finishOp();
        this.serverStateHash = env.stateHash;
        this.serverHasBlob = env.rev > 0;
        this._serverRev.set(env.rev);
        this.conflictRetries++;
        if (this.conflictRetries > MAX_CONFLICT_RETRIES) {
          this._lastError.set(
            'Could not resolve concurrent sync conflict after retries. Try Sync now.',
          );
          this.updateStatus('error');
        }
        break;

      case 'vault-error':
        if (env.toId !== this.sessionId) return;
        this.finishOp();
        this._lastError.set(env.message);
        this.updateStatus('error');
        break;
    }
  }

  private async reconcileWithServer(): Promise<void> {
    if (!this.pool || !this.serverSessionId || this.busyOp !== null) {
      return;
    }
    if (this.manualSync.activeBurstCount() > 0) {
      this.pendingReconcile = true;
      return;
    }

    await this.store.whenReady;
    const localHash = await this.store.computeStateHash(PERSONAL_SCOPE);

    if (!this.serverHasBlob || this._serverRev() === 0) {
      await this.pushSnapshot(0, localHash);
      return;
    }
    if (localHash === this.serverStateHash) {
      this.lastPulledRev = this._serverRev();
      this.conflictRetries = 0;
      this._lastSyncedAt.set(Date.now());
      this._lastError.set('');
      this.updateStatus('synced');
      return;
    }
    if (this.lastPulledRev === this._serverRev()) {
      await this.pushSnapshot(this._serverRev(), localHash);
      return;
    }
    await this.requestPull();
  }

  private async requestPull(): Promise<void> {
    if (!this.pool || !this.serverSessionId) return;
    const requestId = randomVaultNonce();
    this.startOp('pull', requestId);
    this.updateStatus('syncing');

    await this.publishEnvelope({
      version: 1,
      type: 'vault-pull-req',
      fromId: this.sessionId,
      toId: this.serverSessionId,
      requestId,
    });
  }

  private async handleIncomingPullChunk(
    chunk: Extract<VaultEnvelope, { type: 'vault-chunk' }>,
    secret: string,
  ): Promise<void> {
    let completed;
    try {
      completed = this.assembler.push(chunk);
    } catch (err) {
      this.finishOp();
      this._lastError.set(err instanceof Error ? err.message : 'Failed to assemble sync transfer.');
      this.updateStatus('error');
      return;
    }
    if (!completed) return;

    if (this.busyOp === 'pull') {
      this.finishOp();
    }
    if (this.manualSync.activeBurstCount() > 0) {
      this.pendingReconcile = true;
      return;
    }

    try {
      const snapshot = await decodeVaultBlob(completed.data, secret);
      await this.store.applySyncSnapshot(snapshot, PERSONAL_SCOPE, { notifyLocalMutation: false });

      const pulledRev = completed.meta.rev ?? this._serverRev();
      const pulledHash = completed.meta.stateHash ?? this.serverStateHash;
      this.lastPulledRev = pulledRev;
      this.serverHasBlob = true;
      this.serverStateHash = pulledHash;
      this._serverRev.set(pulledRev);

      const mergedHash = await this.store.computeStateHash(PERSONAL_SCOPE);
      if (mergedHash === pulledHash) {
        this.conflictRetries = 0;
        this._lastSyncedAt.set(Date.now());
        this._lastError.set('');
        this.updateStatus('synced');
      } else if (this.conflictRetries <= MAX_CONFLICT_RETRIES) {
        await this.pushSnapshot(pulledRev, mergedHash);
      }
    } catch (err) {
      this._lastError.set(err instanceof Error ? err.message : 'Failed to apply vault snapshot.');
      this.updateStatus('error');
    }
  }

  private async pushSnapshot(baseRev: number, stateHash: string): Promise<void> {
    if (!this.pool || !this.serverSessionId || !this.activeSecret) return;

    const requestId = randomVaultNonce();
    this.startOp('push', requestId);
    this.updateStatus('syncing');

    try {
      const snapshot = await this.store.buildSyncSnapshot(PERSONAL_SCOPE);
      const blob = await encodeVaultBlob(snapshot, this.activeSecret);
      const chunks = splitVaultChunks(blob, VAULT_CHUNK_CHARS);
      const transferId = randomVaultNonce();
      const meta = { requestId, baseRev, stateHash, updatedAt: Date.now() };

      for (let index = 0; index < chunks.length; index++) {
        if (this.destroyed || !this.pool || this.activeRequestId !== requestId) {
          return;
        }
        await this.publishEnvelope({
          version: 1,
          type: 'vault-chunk',
          fromId: this.sessionId,
          toId: this.serverSessionId,
          transferId,
          kind: 'push',
          index,
          total: chunks.length,
          data: chunks[index],
          meta,
        });
        if (index + 1 < chunks.length) {
          await new Promise((resolve) => setTimeout(resolve, VAULT_CHUNK_DELAY_MS));
        }
      }
    } catch (err) {
      this.finishOp();
      this._lastError.set(err instanceof Error ? err.message : 'Failed to push personal snapshot.');
      this.updateStatus('error');
    }
  }

  private startOp(kind: 'pull' | 'push', requestId: string): void {
    this.finishOp();
    this.busyOp = kind;
    this.activeRequestId = requestId;
    this.opTimer = setTimeout(() => {
      if (this.activeRequestId !== requestId) return;
      this.finishOp();
      this._lastError.set('Sync request timed out waiting for home peer.');
      this.updateStatus(this._serverOnline() ? 'waiting-server' : 'error');
    }, OP_TIMEOUT_MS);
  }

  private finishOp(): void {
    this.busyOp = null;
    this.activeRequestId = '';
    if (this.opTimer !== null) {
      clearTimeout(this.opTimer);
      this.opTimer = null;
    }
  }

  private updateStatus(status: PersonalLiveSyncStatus): void {
    this._status.set(status);
    this.broadcastStatus();
  }

  private broadcastStatus(): void {
    this.leader.broadcastStatus({
      status: this._status(),
      serverOnline: this._serverOnline(),
      serverRev: this._serverRev(),
      lastSyncedAt: this._lastSyncedAt(),
      lastError: this._lastError(),
    });
  }
}

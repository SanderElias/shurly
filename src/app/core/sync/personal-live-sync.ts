import { DOCUMENT } from '@angular/common';
import {
  InjectionToken,
  OnDestroy,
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
import {
  VAULT_CHUNK_CHARS,
  VAULT_CHUNK_DELAY_MS,
  VaultChunkAssembler,
  VaultEnvelope,
  decodeVaultBlob,
  decryptVaultEnvelope,
  deriveVaultRoomId,
  encodeVaultBlob,
  encryptVaultEnvelope,
  randomVaultNonce,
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

const STATUS_CHANNEL_NAME = 'shurly-live-sync-status';
const LEADER_LOCK_NAME = 'shurly-personal-live-sync-leader';
const PERSONAL_SCOPE = { kind: 'personal' } as const;
const OP_TIMEOUT_MS = 15_000;
const MAX_CONFLICT_RETRIES = 3;
const SEEN_MSG_LIMIT = 300;

interface LeaderStatusBroadcast {
  readonly type: 'status' | 'sync-now';
  readonly tabId: string;
  readonly status?: PersonalLiveSyncStatus;
  readonly serverOnline?: boolean;
  readonly serverRev?: number;
  readonly lastSyncedAt?: number | null;
  readonly lastError?: string;
}

/**
 * Battery-friendly, foreground-only Personal Live Sync client.
 *
 * Connects to the user's E2EE personal vault room only when enabled, visible, and online;
 * disconnects immediately on backgrounding/offline; uses Web Locks + BroadcastChannel
 * so multiple open tabs share a single relay connection.
 */
@Service()
export class PersonalLiveSyncService implements OnDestroy {
  private readonly settings = inject(SettingsStore);
  private readonly store = inject(LibraryStore);
  private readonly manualSync = inject(SyncSession);
  private readonly doc = inject(DOCUMENT);
  private readonly poolFactory = inject(VAULT_RELAY_POOL_FACTORY);
  private readonly debounceMs = inject(LIVE_SYNC_DEBOUNCE_MS);

  private readonly tabId = randomVaultNonce();
  private readonly statusChannel: BroadcastChannel | null =
    typeof globalThis.BroadcastChannel === 'function'
      ? new BroadcastChannel(STATUS_CHANNEL_NAME)
      : null;

  private readonly _status = signal<PersonalLiveSyncStatus>('disabled');
  private readonly _serverOnline = signal<boolean>(false);
  private readonly _serverRev = signal<number>(0);
  private readonly _lastSyncedAt = signal<number | null>(null);
  private readonly _lastError = signal<string>('');
  private readonly _isLeaderTab = signal<boolean>(false);

  readonly status = this._status.asReadonly();
  readonly serverOnline = this._serverOnline.asReadonly();
  readonly serverRev = this._serverRev.asReadonly();
  readonly lastSyncedAt = this._lastSyncedAt.asReadonly();
  readonly lastError = this._lastError.asReadonly();
  readonly isLeaderTab = this._isLeaderTab.asReadonly();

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
  private conflictRetries = 0;
  private pendingReconcile = false;
  private lastObservedMutationVersion = 0;

  private releaseLeaderLock: (() => void) | null = null;
  private leaderRequestToken = 0;
  private destroyed = false;

  private readonly onVisibilityChange = () => {
    void this.evaluateLifecycle();
  };

  private readonly onOnline = () => {
    void this.evaluateLifecycle();
  };

  private readonly onOffline = () => {
    this.disconnectRelay('offline');
  };

  private readonly onPageHide = () => {
    this.disconnectRelay('idle');
    this.releaseLeadership();
  };

  constructor() {
    this.doc.addEventListener?.('visibilitychange', this.onVisibilityChange);
    globalThis.window?.addEventListener?.('online', this.onOnline);
    globalThis.window?.addEventListener?.('offline', this.onOffline);
    globalThis.window?.addEventListener?.('pagehide', this.onPageHide);

    if (this.statusChannel) {
      this.statusChannel.onmessage = (event: MessageEvent) => {
        const msg = event.data as LeaderStatusBroadcast | null;
        if (!msg || msg.tabId === this.tabId) {
          return;
        }
        if (msg.type === 'status' && !this._isLeaderTab() && this.isEnabled()) {
          if (msg.status) this._status.set(msg.status);
          if (typeof msg.serverOnline === 'boolean') this._serverOnline.set(msg.serverOnline);
          if (typeof msg.serverRev === 'number') this._serverRev.set(msg.serverRev);
          if (msg.lastSyncedAt !== undefined) this._lastSyncedAt.set(msg.lastSyncedAt);
          if (typeof msg.lastError === 'string') this._lastError.set(msg.lastError);
        } else if (msg.type === 'sync-now' && this._isLeaderTab()) {
          void this.syncNow();
        }
      };
    }

    // React to config changes (enable / disable / secret rotation / custom relay change)
    effect(() => {
      const profile = this.settings.personalLiveSync();
      const nextKey =
        profile && profile.enabled ? `${profile.secret}|${profile.customRelayUrl}` : '';
      if (nextKey !== this.activeProfileKey) {
        this.activeProfileKey = nextKey;
        this.resetSyncState();
        if (!nextKey) {
          this.disconnectRelay('disabled');
          this.releaseLeadership();
          return;
        }
        void this.evaluateLifecycle();
      }
    });

    // React to local LibraryStore mutations with a battery-friendly debounce
    effect(() => {
      const version = this.store.localMutationVersion();
      if (version === this.lastObservedMutationVersion) {
        return;
      }
      this.lastObservedMutationVersion = version;
      if (!this.isEnabled() || !this._isLeaderTab()) {
        return;
      }
      this.scheduleDebouncedSync();
    });

    // Resume deferred reconciliation once any manual P2P SyncSession burst finishes
    effect(() => {
      const manualBursts = this.manualSync.activeBurstCount();
      if (manualBursts === 0 && this.pendingReconcile && this._isLeaderTab()) {
        this.pendingReconcile = false;
        void this.reconcileWithServer();
      }
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.doc.removeEventListener?.('visibilitychange', this.onVisibilityChange);
    globalThis.window?.removeEventListener?.('online', this.onOnline);
    globalThis.window?.removeEventListener?.('offline', this.onOffline);
    globalThis.window?.removeEventListener?.('pagehide', this.onPageHide);
    this.clearTimers();
    this.disconnectRelay('disabled');
    this.releaseLeadership();
    this.statusChannel?.close();
  }

  async syncNow(): Promise<void> {
    const profile = this.settings.personalLiveSync();
    if (!profile?.enabled) {
      return;
    }
    if (!this.isOnline()) {
      this.updateStatus('offline');
      return;
    }
    if (!this._isLeaderTab()) {
      try {
        this.statusChannel?.postMessage({
          type: 'sync-now',
          tabId: this.tabId,
        } satisfies LeaderStatusBroadcast);
      } catch {
        // Fallback: evaluate leadership locally if broadcast fails.
      }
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
      await this.sendHello();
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
      this.releaseLeadership();
      return;
    }

    if (!this.isVisible()) {
      this.disconnectRelay('idle');
      this.releaseLeadership();
      return;
    }

    if (!this.isOnline()) {
      this.disconnectRelay('offline');
      this.releaseLeadership();
      return;
    }

    if (!this._isLeaderTab()) {
      this.requestLeadership(profile);
      return;
    }

    if (!this.pool || this.activeSecret !== profile.secret) {
      await this.connectRelay(profile);
    } else {
      await this.sendHello();
    }
  }

  private requestLeadership(profile: LiveSyncProfile): void {
    const locks = (
      globalThis.navigator as Navigator & {
        locks?: {
          request: (name: string, callback: () => Promise<void>) => Promise<void>;
        };
      }
    )?.locks;

    if (!locks || typeof locks.request !== 'function') {
      this._isLeaderTab.set(true);
      void this.connectRelay(profile);
      return;
    }

    const token = ++this.leaderRequestToken;
    void locks
      .request(LEADER_LOCK_NAME, async () => {
        if (
          this.destroyed ||
          token !== this.leaderRequestToken ||
          !this.isEnabled() ||
          !this.isVisible() ||
          !this.isOnline()
        ) {
          return;
        }
        this._isLeaderTab.set(true);
        const latest = this.settings.personalLiveSync();
        if (latest?.enabled) {
          void this.connectRelay(latest);
        }
        await new Promise<void>((resolve) => {
          this.releaseLeaderLock = () => {
            this.releaseLeaderLock = null;
            this._isLeaderTab.set(false);
            resolve();
          };
        });
      })
      .catch(() => {
        // Fallback if Web Locks throws in restricted browser contexts.
        if (!this.destroyed && token === this.leaderRequestToken && this.isEnabled()) {
          this._isLeaderTab.set(true);
          const latest = this.settings.personalLiveSync();
          if (latest?.enabled) {
            void this.connectRelay(latest);
          }
        }
      });
  }

  private releaseLeadership(): void {
    this.leaderRequestToken++;
    if (this.releaseLeaderLock) {
      this.releaseLeaderLock();
    } else {
      this._isLeaderTab.set(false);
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
      if (this.pool !== pool) {
        return;
      }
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
        if (profile?.enabled) {
          void this.connectRelay(profile);
        }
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
    const cipher = await encryptVaultEnvelope(stamped, this.activeSecret);
    this.pool.publish(cipher);
  }

  private async sendHello(): Promise<void> {
    if (!this.pool) {
      return;
    }
    await this.store.whenReady;
    const localHash = await this.store.computeStateHash(PERSONAL_SCOPE);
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

    if (this.destroyed || this.sessionId !== expectedSessionId) {
      return;
    }
    if (env.fromId === this.sessionId) {
      return;
    }
    if (env.msgId) {
      if (this.seenMsgIds.has(env.msgId)) {
        return;
      }
      this.seenMsgIds.add(env.msgId);
      if (this.seenMsgIds.size > SEEN_MSG_LIMIT) {
        const oldest = this.seenMsgIds.values().next().value;
        if (oldest) this.seenMsgIds.delete(oldest);
      }
    }

    switch (env.type) {
      case 'vault-state':
        this.serverSessionId = env.fromId;
        this.serverStateHash = env.stateHash;
        this.serverHasBlob = env.hasBlob;
        this._serverRev.set(env.rev);
        this._serverOnline.set(true);
        this._lastError.set('');
        await this.reconcileWithServer();
        break;

      case 'vault-chunk':
        if (env.toId !== this.sessionId || env.kind !== 'pull') {
          return;
        }
        await this.handleIncomingPullChunk(env, secret);
        break;

      case 'vault-push-ack':
        if (env.toId !== this.sessionId || env.requestId !== this.activeRequestId) {
          return;
        }
        this.finishOp();
        this.conflictRetries = 0;
        this.serverStateHash = env.stateHash;
        this.serverHasBlob = true;
        this.lastPulledRev = env.rev;
        this._serverRev.set(env.rev);
        this._lastSyncedAt.set(Date.now());
        this._lastError.set('');
        this.updateStatus('synced');
        // Check if another edit landed while this push was in flight.
        void this.reconcileWithServer();
        break;

      case 'vault-push-conflict':
        if (env.toId !== this.sessionId || env.requestId !== this.activeRequestId) {
          return;
        }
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
        // Server streams the newer blob immediately behind vault-push-conflict.
        break;

      case 'vault-error':
        if (env.toId !== this.sessionId) {
          return;
        }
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

    // Brand-new empty vault on the home server: seed it with our current personal library.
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

    // If we already merged the current server revision, our hash differs because of new local edits -> push!
    if (this.lastPulledRev === this._serverRev()) {
      await this.pushSnapshot(this._serverRev(), localHash);
      return;
    }

    // Otherwise pull the server's newer revision first, merge locally, then push if merged state differs.
    await this.requestPull();
  }

  private async requestPull(): Promise<void> {
    if (!this.pool || !this.serverSessionId) {
      return;
    }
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
    if (!completed) {
      return;
    }

    if (this.busyOp === 'pull') {
      this.finishOp();
    }

    if (this.manualSync.activeBurstCount() > 0) {
      this.pendingReconcile = true;
      return;
    }

    try {
      const snapshot = await decodeVaultBlob(completed.data, secret);
      // Do NOT bump localMutationVersion on incoming vault merge to prevent echo loops.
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
    if (!this.pool || !this.serverSessionId || !this.activeSecret) {
      return;
    }

    const requestId = randomVaultNonce();
    this.startOp('push', requestId);
    this.updateStatus('syncing');

    try {
      const snapshot = await this.store.buildSyncSnapshot(PERSONAL_SCOPE);
      const blob = await encodeVaultBlob(snapshot, this.activeSecret);
      const chunks = splitVaultChunks(blob, VAULT_CHUNK_CHARS);
      const transferId = randomVaultNonce();
      const meta = {
        requestId,
        baseRev,
        stateHash,
        updatedAt: Date.now(),
      };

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
      if (this.activeRequestId !== requestId) {
        return;
      }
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
    if (!this._isLeaderTab() || !this.statusChannel) {
      return;
    }
    try {
      this.statusChannel.postMessage({
        type: 'status',
        tabId: this.tabId,
        status: this._status(),
        serverOnline: this._serverOnline(),
        serverRev: this._serverRev(),
        lastSyncedAt: this._lastSyncedAt(),
        lastError: this._lastError(),
      } satisfies LeaderStatusBroadcast);
    } catch {
      // Ignore closed channel errors during teardown.
    }
  }
}

import { InjectionToken, OnDestroy, Service, computed, inject, signal } from '@angular/core';
import { LibraryStore } from '../library-store';
import {
  PeerProtocolMessage,
  PendingBookmarkChange,
  SignalPayload,
  SignalingTransport,
  SyncMergeSummary,
  SyncPeerRole,
  SyncReviewDiff,
  SyncScope,
  SyncSessionStatus,
  SyncSessionSummary,
} from '../models/sync.model';
import { Tag } from '../models/tag.model';
import { ManualSignalingTransport, decodeSignalCode } from './manual-signaling';
import {
  FrameAssembler,
  PeerConnectionFactory,
  PeerTransport,
  encodeChunkedFrames,
} from './peer-transport';
import { RELAY_SIGNALING_CLIENT, RelayEnvelope, RelayRoomHandle } from './relay-signaling';

export const SIGNALING_TRANSPORT = new InjectionToken<SignalingTransport>('SIGNALING_TRANSPORT', {
  providedIn: 'root',
  factory: () => new ManualSignalingTransport(),
});

export const PEER_CONNECTION_FACTORY = new InjectionToken<PeerConnectionFactory>(
  'PEER_CONNECTION_FACTORY',
  {
    providedIn: 'root',
    factory: () => (config: RTCConfiguration) => {
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('WebRTC is not supported in this browser.');
      }
      return new RTCPeerConnection(config);
    },
  },
);

const MAX_CONCURRENT_BURSTS = 2;
const PRESENCE_INTERVAL_MS = 3000;
const PEER_STALE_MS = 12_000;
const BURST_TIMEOUT_MS = 25_000;
const WEBRTC_OFFER_FALLBACK_MS = 6_000;
const WEBRTC_ICE_FALLBACK_MS = 3_000;
const RELAY_CHUNK_CHARS = 8_000;
const RELAY_CHUNK_DELAY_MS = 20;
const ACK_FLUSH_DELAY_MS = 150;

export type BurstTransportKind = 'direct' | 'relay';

interface KnownRoomPeer {
  readonly sessionId: string;
  readonly deviceId: string;
  stateHash: string;
  scope?: SyncScope;
  lastSeenAt: number;
}

interface ActiveBurst {
  readonly remotePeerId: string;
  readonly remoteStateHash: string;
  readonly direction: 'outgoing' | 'incoming';
  readonly peer: PeerTransport;
  mode: 'webrtc' | 'relay';
  appliedAnswer: boolean;
  sentSnapshot: boolean;
  receivedSnapshot: boolean;
  receivedAck: boolean;
  sentBookmarks: number;
  sentTags: number;
  timer: ReturnType<typeof setTimeout>;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
  readonly relayAssembler: FrameAssembler;
}

@Service()
export class SyncSession implements OnDestroy {
  private readonly store = inject(LibraryStore);
  private readonly transport = inject(SIGNALING_TRANSPORT);
  private readonly relay = inject(RELAY_SIGNALING_CLIENT);
  private readonly peerConnectionFactory = inject(PEER_CONNECTION_FACTORY);

  private room: RelayRoomHandle | null = null;
  private presenceTimer: ReturnType<typeof setInterval> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private myStateHash = '';
  private readonly knownPeers = new Map<string, KnownRoomPeer>();
  private readonly syncedPeerHashes = new Map<string, string>();
  private readonly activeBursts = new Map<string, ActiveBurst>();

  // Manual Option A fallback single-peer state
  private manualPeer: PeerTransport | null = null;
  private manualReceivedSnapshot = false;
  private manualReceivedAck = false;
  private manualSentBookmarks = 0;
  private manualSentTags = 0;

  // Reactive UI signals
  private readonly _status = signal<SyncSessionStatus>('idle');
  private readonly _role = signal<SyncPeerRole | null>(null);
  private readonly _scope = signal<SyncScope | null>(null);
  private readonly _inviteUrl = signal<string>('');
  private readonly _localCode = signal<string>('');
  private readonly _error = signal<string>('');
  private readonly _peerCount = signal<number>(0);
  private readonly _inSyncPeerCount = signal<number>(0);
  private readonly _activeBurstCount = signal<number>(0);
  private readonly _burstsCompleted = signal<number>(0);
  private readonly _lastBurstTransport = signal<BurstTransportKind | null>(null);
  private readonly _lastSummary = signal<SyncSessionSummary | null>(null);

  // Shared Collection Review Queue signals (all unchecked by default!)
  private readonly _pendingCollectionTag = signal<Tag | null>(null);
  private readonly _pendingIncomingTags = signal<Tag[]>([]);
  private readonly _pendingChanges = signal<PendingBookmarkChange[]>([]);
  private readonly _selectedChangeIds = signal<ReadonlySet<string>>(new Set());
  private readonly _rejectedChangesCount = signal<number>(0);

  readonly status = this._status.asReadonly();
  readonly role = this._role.asReadonly();
  readonly scope = this._scope.asReadonly();
  readonly inviteUrl = this._inviteUrl.asReadonly();
  readonly localCode = this._localCode.asReadonly();
  readonly error = this._error.asReadonly();
  readonly peerCount = this._peerCount.asReadonly();
  readonly inSyncPeerCount = this._inSyncPeerCount.asReadonly();
  readonly activeBurstCount = this._activeBurstCount.asReadonly();
  readonly burstsCompleted = this._burstsCompleted.asReadonly();
  readonly lastBurstTransport = this._lastBurstTransport.asReadonly();
  readonly lastSummary = this._lastSummary.asReadonly();

  readonly pendingCollectionTag = this._pendingCollectionTag.asReadonly();
  readonly pendingChanges = this._pendingChanges.asReadonly();
  readonly selectedChangeIds = this._selectedChangeIds.asReadonly();
  readonly rejectedChangesCount = this._rejectedChangesCount.asReadonly();

  readonly selectedCount = computed(() => {
    const selected = this._selectedChangeIds();
    return this._pendingChanges().filter((item) => selected.has(item.id)).length;
  });

  readonly hasPendingRemovals = computed(() =>
    this._pendingChanges().some((item) => item.kind === 'deleted'),
  );

  readonly hasPendingNonRemovals = computed(() =>
    this._pendingChanges().some((item) => item.kind !== 'deleted'),
  );

  readonly allNonRemovalsSelected = computed(() => {
    const nonRemovals = this._pendingChanges().filter((item) => item.kind !== 'deleted');
    if (nonRemovals.length === 0) return false;
    const selected = this._selectedChangeIds();
    return nonRemovals.every((item) => selected.has(item.id));
  });

  readonly allChangesSelected = computed(() => {
    const items = this._pendingChanges();
    return items.length > 0 && this.selectedCount() === items.length;
  });

  readonly isCollectionScope = computed(() => this._scope()?.kind === 'collection');

  readonly isRoomActive = computed(
    () =>
      this._status() === 'room-open' ||
      this._status() === 'syncing' ||
      this._status() === 'connecting',
  );

  readonly needsCollectionSave = computed(() => {
    const col = this._pendingCollectionTag();
    if (!col) return false;
    return !this.store.getTagById(col.id);
  });

  readonly transportLabel = computed(() => {
    if (this._localCode()) {
      return this.transport.label;
    }
    const mode = this._lastBurstTransport();
    if (mode === 'direct') {
      return 'E2EE Burst Mesh (Direct P2P)';
    }
    if (mode === 'relay') {
      return 'E2EE Burst Mesh (Encrypted Relay Fallback)';
    }
    return 'E2EE Burst Mesh (Public MQTT Relays)';
  });

  ngOnDestroy(): void {
    this.teardownAll();
  }

  async inspectCode(rawCode: string): Promise<SignalPayload | null> {
    if (!rawCode.trim()) {
      return null;
    }
    try {
      return await decodeSignalCode(rawCode);
    } catch {
      return null;
    }
  }

  async startRoom(scope: SyncScope): Promise<string> {
    this.reset();
    await this.store.whenReady;

    const resolvedScope = this.enrichScope(scope);
    this._role.set('host');
    this._scope.set(resolvedScope);
    this._status.set('creating-offer');

    try {
      this.myStateHash = await this.store.computeStateHash(resolvedScope);
      const room = await this.relay.joinRoom(null, (envelope) => {
        void this.handleRoomEnvelope(envelope);
      });
      this.room = room;
      this._inviteUrl.set(room.inviteUrl);
      this._status.set('room-open');
      this.startPresenceLoops();
      return room.inviteUrl;
    } catch (err) {
      this.handleFailure(err, 'Could not open encrypted sync room.');
      throw err;
    }
  }

  async joinInviteRoom(secret: string): Promise<void> {
    this.reset();
    await this.store.whenReady;

    this._role.set('joiner');
    this._status.set('connecting');

    try {
      this.myStateHash = '';
      const room = await this.relay.joinRoom(secret, (envelope) => {
        void this.handleRoomEnvelope(envelope);
      });
      this.room = room;
      this._inviteUrl.set(room.inviteUrl);
      this._status.set('room-open');
      this.startPresenceLoops();
    } catch (err) {
      this.handleFailure(err, 'Could not join encrypted sync room.');
      throw err;
    }
  }

  // --- Shared Collection Review Actions ---

  toggleChangeSelection(bookmarkId: string): void {
    this._selectedChangeIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(bookmarkId)) {
        next.delete(bookmarkId);
      } else {
        next.add(bookmarkId);
      }
      return next;
    });
  }

  selectNonRemovalChanges(): void {
    this._selectedChangeIds.set(
      new Set(
        this._pendingChanges()
          .filter((item) => item.kind !== 'deleted')
          .map((item) => item.id),
      ),
    );
  }

  selectAllChanges(): void {
    this._selectedChangeIds.set(new Set(this._pendingChanges().map((item) => item.id)));
  }

  clearSelectedChanges(): void {
    this._selectedChangeIds.set(new Set());
  }

  cycleChangeSelection(): void {
    if (this.allChangesSelected()) {
      this.clearSelectedChanges();
      return;
    }
    if (
      this.hasPendingRemovals() &&
      this.hasPendingNonRemovals() &&
      !this.allNonRemovalsSelected()
    ) {
      this.selectNonRemovalChanges();
      return;
    }
    this.selectAllChanges();
  }

  async mergeSelectedChanges(): Promise<void> {
    const selectedIds = this._selectedChangeIds();
    const pending = this._pendingChanges();
    const approvedItems = pending.filter((item) => selectedIds.has(item.id));
    const collectionTag = this._pendingCollectionTag();

    if (approvedItems.length === 0 && !this.needsCollectionSave()) {
      return;
    }

    const result = await this.store.applyApprovedCollectionChanges(
      collectionTag,
      this._pendingIncomingTags(),
      approvedItems.map((item) => item.bookmark),
    );

    const remaining = pending.filter((item) => !selectedIds.has(item.id));
    this._pendingChanges.set(remaining);
    this._selectedChangeIds.set(new Set());
    if (collectionTag) {
      this._pendingCollectionTag.set(null);
    }

    this.recordMergeSummary({
      bookmarksAdded: result.bookmarksAdded,
      bookmarksUpdated: result.bookmarksUpdated,
      bookmarksDeleted: result.bookmarksDeleted,
      tagsAdded: result.tagsAdded,
      tagsUpdated: 0,
      tagsDeleted: 0,
      rejectedCount: this._rejectedChangesCount(),
    });

    const activeScope = this._scope();
    if (activeScope && this.room) {
      this.myStateHash = await this.store.computeStateHash(activeScope);
      await this.broadcastPresence();
    }
  }

  // --- Option A Manual Code Fallback (Single-use Burst) ---

  async startHost(scope: SyncScope): Promise<string> {
    this.reset();
    await this.store.whenReady;

    const resolvedScope = this.enrichScope(scope);
    this._role.set('host');
    this._scope.set(resolvedScope);
    this._status.set('creating-offer');

    try {
      const peer = this.createManualPeer();
      const sdp = await peer.createOfferSdp();
      const encodedOffer = await this.transport.createOffer(
        resolvedScope,
        sdp,
        this.store.deviceId(),
      );
      this._localCode.set(encodedOffer);
      this._status.set('awaiting-answer');
      return encodedOffer;
    } catch (err) {
      this.handleFailure(err, 'Could not create sync invite code.');
      throw err;
    }
  }

  async completeHostWithAnswer(encodedAnswer: string): Promise<void> {
    if (this._role() !== 'host' || !this.manualPeer) {
      const err = new Error('Create an invite code first before pasting a reply code.');
      this._error.set(err.message);
      this._status.set('error');
      throw err;
    }

    this._error.set('');
    this._status.set('connecting');

    try {
      const payload = await this.transport.acceptAnswer(encodedAnswer);
      const activeScope = this._scope();
      if (activeScope && !this.scopesMatch(activeScope, payload.scope)) {
        throw new Error('This reply code belongs to a different sync scope or collection.');
      }
      await this.manualPeer.applyAnswerSdp(payload.sdp);
    } catch (err) {
      this._error.set(err instanceof Error ? err.message : 'Could not apply reply code.');
      this._status.set('awaiting-answer');
      throw err;
    }
  }

  async joinWithOffer(encodedOffer: string): Promise<string> {
    this.reset();
    await this.store.whenReady;

    this._role.set('joiner');
    this._status.set('creating-answer');

    try {
      const offer = await this.transport.acceptOffer(encodedOffer);
      this._scope.set(offer.scope);

      const peer = this.createManualPeer();
      const answerSdp = await peer.acceptOfferAndCreateAnswerSdp(offer.sdp);
      const encodedAnswer = await this.transport.createAnswer(
        offer.scope,
        answerSdp,
        this.store.deviceId(),
      );
      this._localCode.set(encodedAnswer);
      this._status.set('awaiting-connection');
      return encodedAnswer;
    } catch (err) {
      this.handleFailure(err, 'Could not accept invite code.');
      throw err;
    }
  }

  reset(): void {
    this.teardownAll();
    this._status.set('idle');
    this._role.set(null);
    this._scope.set(null);
    this._inviteUrl.set('');
    this._localCode.set('');
    this._error.set('');
    this._peerCount.set(0);
    this._inSyncPeerCount.set(0);
    this._activeBurstCount.set(0);
    this._burstsCompleted.set(0);
    this._lastBurstTransport.set(null);
    this._lastSummary.set(null);
    this._pendingCollectionTag.set(null);
    this._pendingIncomingTags.set([]);
    this._pendingChanges.set([]);
    this._selectedChangeIds.set(new Set());
    this._rejectedChangesCount.set(0);
  }

  // --- Many-to-Many Room Presence & Burst Orchestration ---

  private startPresenceLoops(): void {
    void this.broadcastPresence();
    this.presenceTimer = setInterval(() => void this.broadcastPresence(), PRESENCE_INTERVAL_MS);
    this.sweepTimer = setInterval(() => this.sweepStalePeers(), 5000);
  }

  private async broadcastPresence(): Promise<void> {
    if (!this.room) return;
    const scope = this._scope();
    if (scope) {
      this.myStateHash = await this.store.computeStateHash(scope);
    }
    try {
      await this.room.publishEnvelope({
        version: 1,
        type: 'presence',
        fromId: this.room.sessionId,
        deviceId: this.store.deviceId(),
        stateHash: this.myStateHash,
        ...(scope ? { scope } : {}),
      });
    } catch {
      // Next beacon retries automatically.
    }
  }

  private sweepStalePeers(): void {
    const now = Date.now();
    let changed = false;
    for (const [peerId, peer] of this.knownPeers.entries()) {
      if (now - peer.lastSeenAt > PEER_STALE_MS && !this.activeBursts.has(peerId)) {
        this.knownPeers.delete(peerId);
        changed = true;
      }
    }
    if (changed) {
      this._peerCount.set(this.knownPeers.size);
      this.refreshInSyncPeerCount();
    }
  }

  private async handleRoomEnvelope(envelope: RelayEnvelope): Promise<void> {
    if (!this.room) return;

    if (envelope.type === 'leave') {
      this.knownPeers.delete(envelope.fromId);
      this._peerCount.set(this.knownPeers.size);
      this.refreshInSyncPeerCount();
      this.closeBurst(envelope.fromId);
      return;
    }

    if (envelope.type === 'presence') {
      const existing = this.knownPeers.get(envelope.fromId);
      const isNewPeer = !existing;
      this.knownPeers.set(envelope.fromId, {
        sessionId: envelope.fromId,
        deviceId: envelope.deviceId,
        stateHash: envelope.stateHash,
        scope: envelope.scope,
        lastSeenAt: Date.now(),
      });
      this._peerCount.set(this.knownPeers.size);

      if (!this._scope() && envelope.scope) {
        this._scope.set(envelope.scope);
        this.myStateHash = await this.store.computeStateHash(envelope.scope);
        void this.broadcastPresence();
      } else if (isNewPeer) {
        void this.broadcastPresence();
      }

      this.schedulePendingBursts();
      return;
    }

    if (envelope.type === 'offer' && envelope.toId === this.room.sessionId) {
      await this.handleIncomingOffer(envelope.fromId, envelope.payload);
      return;
    }

    if (envelope.type === 'answer' && envelope.toId === this.room.sessionId) {
      await this.handleIncomingAnswer(envelope.fromId, envelope.payload);
      return;
    }

    if (envelope.type === 'relay-frame' && envelope.toId === this.room.sessionId) {
      await this.handleIncomingRelayFrame(envelope.fromId, envelope.frame);
    }
  }

  private schedulePendingBursts(): void {
    if (!this.room || this.activeBursts.size >= MAX_CONCURRENT_BURSTS) {
      return;
    }

    const myScope = this._scope();
    const myId = this.room.sessionId;

    for (const peer of this.knownPeers.values()) {
      if (this.activeBursts.size >= MAX_CONCURRENT_BURSTS) {
        break;
      }
      if (this.activeBursts.has(peer.sessionId)) {
        continue;
      }

      const lastSyncedHash = this.syncedPeerHashes.get(peer.sessionId);
      if (
        lastSyncedHash !== undefined &&
        lastSyncedHash === peer.stateHash &&
        peer.stateHash !== ''
      ) {
        continue;
      }

      if (this.myStateHash !== '' && peer.stateHash !== '' && this.myStateHash === peer.stateHash) {
        this.syncedPeerHashes.set(peer.sessionId, peer.stateHash);
        this.refreshInSyncPeerCount();
        continue;
      }

      // Deterministic initiator rule so two peers never double-connect:
      // Wait until both peers have learned the scope via presence, then higher sessionId initiates.
      const iHaveScope = myScope !== null;
      const peerHasScope = peer.scope !== undefined;
      if (iHaveScope && peerHasScope && myId > peer.sessionId) {
        void this.initiateBurstWithPeer(peer, myScope);
      }
    }
    this.refreshInSyncPeerCount();
  }

  private async initiateBurstWithPeer(remotePeer: KnownRoomPeer, scope: SyncScope): Promise<void> {
    if (!this.room || this.activeBursts.has(remotePeer.sessionId)) {
      return;
    }

    const burst = this.createBurstEntry(remotePeer.sessionId, remotePeer.stateHash, 'outgoing');
    try {
      const sdp = await burst.peer.createOfferSdp();
      if (!this.room || !this.activeBursts.has(remotePeer.sessionId)) {
        return;
      }
      await this.room.publishEnvelope({
        version: 1,
        type: 'offer',
        fromId: this.room.sessionId,
        toId: remotePeer.sessionId,
        payload: {
          version: 1,
          kind: 'offer',
          scope,
          sdp,
          senderDeviceId: this.store.deviceId(),
        },
      });
      this.armWebRtcFallbackTimer(remotePeer.sessionId, WEBRTC_OFFER_FALLBACK_MS);
    } catch {
      void this.activateRelayFallback(remotePeer.sessionId);
    }
  }

  private async handleIncomingOffer(remotePeerId: string, offer: SignalPayload): Promise<void> {
    if (!this.room) {
      return;
    }

    if (this.activeBursts.has(remotePeerId)) {
      // Polite-peer glare resolution: only yield an OUTGOING burst to a higher sessionId.
      // Never tear down an already-accepted incoming burst!
      const existing = this.activeBursts.get(remotePeerId);
      if (
        existing &&
        existing.direction === 'outgoing' &&
        !existing.peer.isOpen &&
        remotePeerId > this.room.sessionId
      ) {
        this.closeBurst(remotePeerId);
      } else {
        return;
      }
    }

    const activeScope = this._scope();
    if (!activeScope) {
      this._scope.set(offer.scope);
      this.myStateHash = await this.store.computeStateHash(offer.scope);
    } else if (!this.scopesMatch(activeScope, offer.scope)) {
      return;
    }

    const remoteStateHash = this.knownPeers.get(remotePeerId)?.stateHash ?? '';
    const burst = this.createBurstEntry(remotePeerId, remoteStateHash, 'incoming');

    try {
      const answerSdp = await burst.peer.acceptOfferAndCreateAnswerSdp(offer.sdp);
      if (!this.room || !this.activeBursts.has(remotePeerId)) {
        return;
      }
      await this.room.publishEnvelope({
        version: 1,
        type: 'answer',
        fromId: this.room.sessionId,
        toId: remotePeerId,
        payload: {
          version: 1,
          kind: 'answer',
          scope: this._scope() ?? offer.scope,
          sdp: answerSdp,
          senderDeviceId: this.store.deviceId(),
        },
      });
    } catch {
      this.closeBurst(remotePeerId);
    }
  }

  private async handleIncomingAnswer(remotePeerId: string, answer: SignalPayload): Promise<void> {
    const burst = this.activeBursts.get(remotePeerId);
    if (!burst || burst.appliedAnswer) {
      return;
    }
    const activeScope = this._scope();
    if (activeScope && !this.scopesMatch(activeScope, answer.scope)) {
      this.closeBurst(remotePeerId);
      return;
    }
    burst.appliedAnswer = true;
    try {
      await burst.peer.applyAnswerSdp(answer.sdp);
      // Direct WebRTC gets a bounded window to complete ICE; if NAT/mDNS blocks it,
      // automatically switch this burst to E2EE relay frames.
      this.armWebRtcFallbackTimer(remotePeerId, WEBRTC_ICE_FALLBACK_MS);
    } catch {
      void this.activateRelayFallback(remotePeerId);
    }
  }

  private createBurstEntry(
    remotePeerId: string,
    remoteStateHash: string,
    direction: 'outgoing' | 'incoming',
  ): ActiveBurst {
    const timer = setTimeout(() => {
      this.closeBurst(remotePeerId);
    }, BURST_TIMEOUT_MS);

    const peer = new PeerTransport(
      {
        onOpen: () => {
          const active = this.activeBursts.get(remotePeerId);
          if (!active || active.mode !== 'webrtc') {
            return;
          }
          this.clearFallbackTimer(active);
          this._lastBurstTransport.set('direct');
          void this.sendBurstSnapshot(remotePeerId);
        },
        onMessage: (message) => {
          const active = this.activeBursts.get(remotePeerId);
          if (!active || active.mode !== 'webrtc') {
            return;
          }
          void this.handleBurstMessage(remotePeerId, message);
        },
        onClose: () => {
          const active = this.activeBursts.get(remotePeerId);
          if (!active || active.mode !== 'webrtc') {
            return;
          }
          if (!active.receivedSnapshot && !active.receivedAck && active.direction === 'outgoing') {
            void this.activateRelayFallback(remotePeerId);
            return;
          }
          this.closeBurst(remotePeerId);
        },
        onError: () => {
          const active = this.activeBursts.get(remotePeerId);
          if (!active || active.mode !== 'webrtc') {
            return;
          }
          if (!active.peer.isOpen) {
            void this.activateRelayFallback(remotePeerId);
            return;
          }
          this.closeBurst(remotePeerId);
        },
      },
      this.peerConnectionFactory,
    );

    const burst: ActiveBurst = {
      remotePeerId,
      remoteStateHash,
      direction,
      peer,
      mode: 'webrtc',
      appliedAnswer: false,
      sentSnapshot: false,
      receivedSnapshot: false,
      receivedAck: false,
      sentBookmarks: 0,
      sentTags: 0,
      timer,
      fallbackTimer: null,
      relayAssembler: new FrameAssembler(),
    };

    this.activeBursts.set(remotePeerId, burst);
    this._activeBurstCount.set(this.activeBursts.size);
    return burst;
  }

  private armWebRtcFallbackTimer(remotePeerId: string, delayMs: number): void {
    const burst = this.activeBursts.get(remotePeerId);
    if (!burst || burst.mode !== 'webrtc' || burst.peer.isOpen) {
      return;
    }
    this.clearFallbackTimer(burst);
    burst.fallbackTimer = setTimeout(() => {
      void this.activateRelayFallback(remotePeerId);
    }, delayMs);
  }

  private clearFallbackTimer(burst: ActiveBurst): void {
    if (burst.fallbackTimer !== null) {
      clearTimeout(burst.fallbackTimer);
      burst.fallbackTimer = null;
    }
  }

  private async activateRelayFallback(remotePeerId: string): Promise<void> {
    const burst = this.activeBursts.get(remotePeerId);
    if (!burst || !this.room || burst.mode === 'relay' || burst.peer.isOpen) {
      return;
    }

    burst.mode = 'relay';
    this.clearFallbackTimer(burst);
    burst.peer.close();
    this._lastBurstTransport.set('relay');

    await this.sendBurstSnapshot(remotePeerId);
  }

  private async handleIncomingRelayFrame(fromId: string, frame: string): Promise<void> {
    if (!this.room) {
      return;
    }

    let burst = this.activeBursts.get(fromId);
    if (!burst) {
      const remoteHash = this.knownPeers.get(fromId)?.stateHash ?? '';
      burst = this.createBurstEntry(fromId, remoteHash, 'incoming');
    }

    if (burst.mode !== 'relay') {
      burst.mode = 'relay';
      this.clearFallbackTimer(burst);
      burst.peer.close();
      this._lastBurstTransport.set('relay');
    }

    let message: PeerProtocolMessage | null = null;
    try {
      message = burst.relayAssembler.push(frame);
    } catch {
      this.closeBurst(fromId);
      return;
    }

    if (!message) {
      return;
    }

    if (message.type === 'sync-snapshot' && !this._scope()) {
      this._scope.set(message.snapshot.scope);
      this.myStateHash = await this.store.computeStateHash(message.snapshot.scope);
    }

    if (!burst.sentSnapshot && message.type === 'sync-snapshot') {
      await this.sendBurstSnapshot(fromId);
    }

    await this.handleBurstMessage(fromId, message);
  }

  private async sendBurstMessage(burst: ActiveBurst, message: PeerProtocolMessage): Promise<void> {
    if (burst.mode === 'webrtc') {
      if (burst.peer.isOpen) {
        burst.peer.send(message);
      }
      return;
    }

    if (!this.room) {
      return;
    }

    const frames = encodeChunkedFrames(message, RELAY_CHUNK_CHARS);
    for (let i = 0; i < frames.length; i++) {
      if (!this.room || !this.activeBursts.has(burst.remotePeerId)) {
        return;
      }
      await this.room.publishEnvelope({
        version: 1,
        type: 'relay-frame',
        fromId: this.room.sessionId,
        toId: burst.remotePeerId,
        frame: frames[i],
      });
      if (i + 1 < frames.length) {
        await new Promise((resolve) => setTimeout(resolve, RELAY_CHUNK_DELAY_MS));
      }
    }
  }

  private async sendBurstSnapshot(remotePeerId: string): Promise<void> {
    const burst = this.activeBursts.get(remotePeerId);
    const scope = this._scope();
    if (!burst || !scope || burst.sentSnapshot) {
      return;
    }
    if (burst.mode === 'webrtc' && !burst.peer.isOpen) {
      return;
    }
    burst.sentSnapshot = true;
    try {
      const snapshot = await this.store.buildSyncSnapshot(scope);
      burst.sentBookmarks = snapshot.bookmarks.length;
      burst.sentTags = snapshot.tags.length;
      await this.sendBurstMessage(burst, { type: 'sync-snapshot', snapshot });
    } catch {
      this.closeBurst(remotePeerId);
    }
  }

  private async handleBurstMessage(
    remotePeerId: string,
    message: PeerProtocolMessage,
  ): Promise<void> {
    const burst = this.activeBursts.get(remotePeerId);
    const scope = this._scope();
    if (!burst || !scope) {
      return;
    }

    if (message.type === 'sync-snapshot') {
      burst.receivedSnapshot = true;

      if (scope.kind === 'personal') {
        const mergeSummary = await this.store.applySyncSnapshot(message.snapshot, scope);
        this.recordMergeSummary(mergeSummary, burst.sentBookmarks, burst.sentTags);

        this.myStateHash = await this.store.computeStateHash(scope);
        void this.broadcastPresence();

        await this.sendBurstMessage(burst, {
          type: 'sync-ack',
          deviceId: this.store.deviceId(),
          summary: mergeSummary,
        });
      } else {
        const diff = await this.store.computeCollectionReviewDiff(message.snapshot, scope);
        this.ingestReviewDiff(diff);

        await this.sendBurstMessage(burst, {
          type: 'sync-ack',
          deviceId: this.store.deviceId(),
          summary: {
            bookmarksAdded: 0,
            bookmarksUpdated: 0,
            bookmarksDeleted: 0,
            tagsAdded: 0,
            tagsUpdated: 0,
            tagsDeleted: 0,
            rejectedCount: diff.rejectedCount,
          },
        });
      }

      this.checkBurstCompletion(remotePeerId);
      return;
    }

    if (message.type === 'sync-ack') {
      burst.receivedAck = true;
      this.checkBurstCompletion(remotePeerId);
    }
  }

  private checkBurstCompletion(remotePeerId: string): void {
    const burst = this.activeBursts.get(remotePeerId);
    if (!burst || !burst.receivedSnapshot || !burst.receivedAck) {
      return;
    }

    const latestPeerHash = this.knownPeers.get(remotePeerId)?.stateHash ?? burst.remoteStateHash;
    this.syncedPeerHashes.set(remotePeerId, latestPeerHash);
    this._burstsCompleted.update((n) => n + 1);
    this.refreshInSyncPeerCount();

    setTimeout(() => {
      this.closeBurst(remotePeerId);
    }, ACK_FLUSH_DELAY_MS);
  }

  private closeBurst(remotePeerId: string): void {
    const burst = this.activeBursts.get(remotePeerId);
    if (!burst) {
      return;
    }
    this.activeBursts.delete(remotePeerId);
    clearTimeout(burst.timer);
    this.clearFallbackTimer(burst);
    burst.relayAssembler.clear();
    burst.peer.close();
    this._activeBurstCount.set(this.activeBursts.size);
    this.schedulePendingBursts();
  }

  private refreshInSyncPeerCount(): void {
    let count = 0;
    for (const peer of this.knownPeers.values()) {
      const syncedHash = this.syncedPeerHashes.get(peer.sessionId);
      const matchesLocal =
        this.myStateHash !== '' && peer.stateHash !== '' && this.myStateHash === peer.stateHash;
      const matchesSynced =
        syncedHash !== undefined && peer.stateHash !== '' && syncedHash === peer.stateHash;
      if (matchesLocal || matchesSynced) {
        count++;
      }
    }
    this._inSyncPeerCount.set(count);
  }

  private ingestReviewDiff(diff: SyncReviewDiff): void {
    if (diff.collectionTag) {
      const existingPending = this._pendingCollectionTag();
      if (!existingPending || diff.collectionTag.updatedAt >= existingPending.updatedAt) {
        this._pendingCollectionTag.set(diff.collectionTag);
      }
      const localTag = this.store.getTagById(diff.collectionTag.id);
      this._scope.set({
        kind: 'collection',
        collectionId: diff.collectionTag.id,
        collectionLabel: localTag?.label ?? diff.collectionTag.label,
        collectionDescription: localTag?.description ?? diff.collectionTag.description,
      });
    }

    if (diff.incomingTags.length > 0) {
      this._pendingIncomingTags.update((existing) => {
        const byId = new Map(existing.map((t) => [t.id, t]));
        for (const tag of diff.incomingTags) {
          if (!byId.has(tag.id)) {
            byId.set(tag.id, tag);
          }
        }
        return Array.from(byId.values());
      });
    }

    if (diff.rejectedCount > 0) {
      this._rejectedChangesCount.update((n) => n + diff.rejectedCount);
    }

    if (diff.items.length === 0) {
      return;
    }

    this._pendingChanges.update((current) => {
      const byId = new Map(current.map((item) => [item.id, item]));
      for (const incoming of diff.items) {
        const existing = byId.get(incoming.id);
        if (!existing || incoming.bookmark.updatedAt >= existing.bookmark.updatedAt) {
          byId.set(incoming.id, incoming);
        }
      }
      return Array.from(byId.values()).sort((a, b) => {
        const rank = (k: PendingBookmarkChange['kind']) =>
          k === 'changed' ? 0 : k === 'deleted' ? 1 : 2;
        return rank(a.kind) - rank(b.kind) || b.bookmark.updatedAt - a.bookmark.updatedAt;
      });
    });
  }

  // --- Option A Manual Single-Peer Burst ---

  private createManualPeer(): PeerTransport {
    this.teardownManualPeer();
    this.manualReceivedSnapshot = false;
    this.manualReceivedAck = false;
    this.manualSentBookmarks = 0;
    this.manualSentTags = 0;

    const peer = new PeerTransport(
      {
        onOpen: () => {
          this._status.set('syncing');
          void this.sendManualSnapshot();
        },
        onMessage: (msg) => {
          void this.handleManualMessage(msg);
        },
        onClose: () => {
          if (this._status() !== 'synced' && this._status() !== 'error') {
            this._status.set('idle');
          }
        },
        onError: (err) => {
          this.handleFailure(err, 'Peer-to-peer connection error.');
        },
      },
      this.peerConnectionFactory,
    );
    this.manualPeer = peer;
    return peer;
  }

  private async sendManualSnapshot(): Promise<void> {
    const scope = this._scope();
    if (!scope || !this.manualPeer?.isOpen) return;
    const snapshot = await this.store.buildSyncSnapshot(scope);
    this.manualSentBookmarks = snapshot.bookmarks.length;
    this.manualSentTags = snapshot.tags.length;
    this.manualPeer.send({ type: 'sync-snapshot', snapshot });
  }

  private async handleManualMessage(message: PeerProtocolMessage): Promise<void> {
    const scope = this._scope();
    if (!scope || !this.manualPeer) return;

    if (message.type === 'sync-snapshot') {
      this.manualReceivedSnapshot = true;
      if (scope.kind === 'personal') {
        const summary = await this.store.applySyncSnapshot(message.snapshot, scope);
        this.recordMergeSummary(summary, this.manualSentBookmarks, this.manualSentTags);
        if (this.manualPeer.isOpen) {
          this.manualPeer.send({ type: 'sync-ack', deviceId: this.store.deviceId(), summary });
        }
      } else {
        const diff = await this.store.computeCollectionReviewDiff(message.snapshot, scope);
        this.ingestReviewDiff(diff);
        if (this.manualPeer.isOpen) {
          this.manualPeer.send({
            type: 'sync-ack',
            deviceId: this.store.deviceId(),
            summary: {
              bookmarksAdded: 0,
              bookmarksUpdated: 0,
              bookmarksDeleted: 0,
              tagsAdded: 0,
              tagsUpdated: 0,
              tagsDeleted: 0,
              rejectedCount: diff.rejectedCount,
            },
          });
        }
      }
      this.checkManualCompletion();
      return;
    }

    if (message.type === 'sync-ack') {
      this.manualReceivedAck = true;
      this.checkManualCompletion();
    }
  }

  private checkManualCompletion(): void {
    if (!this.manualReceivedSnapshot || !this.manualReceivedAck) {
      return;
    }
    this._burstsCompleted.update((n) => n + 1);
    this._status.set('synced');
    setTimeout(() => this.teardownManualPeer(), ACK_FLUSH_DELAY_MS);
  }

  private recordMergeSummary(
    summary: SyncMergeSummary,
    sentBookmarks = 0,
    sentTags = 0,
  ): void {
    const prev = this._lastSummary();
    this._lastSummary.set({
      bookmarksAdded: (prev?.bookmarksAdded ?? 0) + summary.bookmarksAdded,
      bookmarksUpdated: (prev?.bookmarksUpdated ?? 0) + summary.bookmarksUpdated,
      bookmarksDeleted: (prev?.bookmarksDeleted ?? 0) + summary.bookmarksDeleted,
      tagsAdded: (prev?.tagsAdded ?? 0) + summary.tagsAdded,
      tagsUpdated: (prev?.tagsUpdated ?? 0) + summary.tagsUpdated,
      tagsDeleted: (prev?.tagsDeleted ?? 0) + summary.tagsDeleted,
      rejectedCount: (prev?.rejectedCount ?? 0) + summary.rejectedCount,
      sentBookmarks: (prev?.sentBookmarks ?? 0) + sentBookmarks,
      sentTags: (prev?.sentTags ?? 0) + sentTags,
      completedAt: Date.now(),
    });
  }

  private enrichScope(scope: SyncScope): SyncScope {
    if (scope.kind === 'personal') {
      return { kind: 'personal' };
    }
    const tag = this.store.getTagById(scope.collectionId);
    if (!tag || !tag.isCollection) {
      throw new Error('Selected collection could not be found.');
    }
    return {
      kind: 'collection',
      collectionId: tag.id,
      collectionLabel: tag.label,
      collectionDescription: tag.description,
    };
  }

  private scopesMatch(a: SyncScope, b: SyncScope): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'collection' && b.kind === 'collection') {
      return a.collectionId === b.collectionId;
    }
    return true;
  }

  private handleFailure(err: unknown, fallbackMessage: string): void {
    this._error.set(err instanceof Error ? err.message : fallbackMessage);
    this._status.set('error');
    this.teardownAll();
  }

  private teardownManualPeer(): void {
    if (this.manualPeer) {
      this.manualPeer.close();
      this.manualPeer = null;
    }
  }

  private teardownAll(): void {
    if (this.presenceTimer !== null) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const burst of this.activeBursts.values()) {
      clearTimeout(burst.timer);
      this.clearFallbackTimer(burst);
      burst.relayAssembler.clear();
      burst.peer.close();
    }
    this.activeBursts.clear();
    this.knownPeers.clear();
    this.syncedPeerHashes.clear();
    this.myStateHash = '';

    if (this.room) {
      this.room.close();
      this.room = null;
    }
    this.teardownManualPeer();
  }
}

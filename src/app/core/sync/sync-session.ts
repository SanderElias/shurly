import { InjectionToken, OnDestroy, Service, computed, inject, signal } from '@angular/core';
import { LibraryStore } from '../library-store';
import {
  PeerProtocolMessage,
  SignalPayload,
  SignalingTransport,
  SyncMergeSummary,
  SyncPeerRole,
  SyncScope,
  SyncSessionStatus,
  SyncSessionSummary,
} from '../models/sync.model';
import { ManualSignalingTransport, decodeSignalCode } from './manual-signaling';
import { PeerConnectionFactory, PeerTransport } from './peer-transport';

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

@Service()
export class SyncSession implements OnDestroy {
  private readonly store = inject(LibraryStore);
  private readonly transport = inject(SIGNALING_TRANSPORT);
  private readonly peerConnectionFactory = inject(PEER_CONNECTION_FACTORY);

  private peer: PeerTransport | null = null;
  private sentBookmarksInRound = 0;
  private sentCollectionsInRound = 0;
  private localMergeSummary: SyncMergeSummary | null = null;
  private receivedRemoteAck = false;
  private sentInitialFollowUp = false;

  private readonly _status = signal<SyncSessionStatus>('idle');
  private readonly _role = signal<SyncPeerRole | null>(null);
  private readonly _scope = signal<SyncScope | null>(null);
  private readonly _localCode = signal<string>('');
  private readonly _error = signal<string>('');
  private readonly _peerDeviceId = signal<string>('');
  private readonly _lastSummary = signal<SyncSessionSummary | null>(null);
  private readonly _connected = signal<boolean>(false);

  readonly status = this._status.asReadonly();
  readonly role = this._role.asReadonly();
  readonly scope = this._scope.asReadonly();
  readonly localCode = this._localCode.asReadonly();
  readonly error = this._error.asReadonly();
  readonly peerDeviceId = this._peerDeviceId.asReadonly();
  readonly lastSummary = this._lastSummary.asReadonly();
  readonly connected = this._connected.asReadonly();

  readonly transportLabel = computed(() => this.transport.label);
  readonly transportId = computed(() => this.transport.id);

  ngOnDestroy(): void {
    this.teardownPeer();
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

  async startHost(scope: SyncScope): Promise<string> {
    this.reset();
    await this.store.whenReady;

    const resolvedScope = this.enrichScope(scope);
    this._role.set('host');
    this._scope.set(resolvedScope);
    this._status.set('creating-offer');

    try {
      const peer = this.createPeerTransport();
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
    if (this._role() !== 'host' || !this.peer) {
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
      if (payload.senderDeviceId) {
        this._peerDeviceId.set(payload.senderDeviceId);
      }
      await this.peer.applyAnswerSdp(payload.sdp);
    } catch (err) {
      this._error.set(err instanceof Error ? err.message : 'Could not apply reply code.');
      // Stay on awaiting-answer so the user can fix a typo/paste mistake without regenerating the offer.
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
      if (offer.senderDeviceId) {
        this._peerDeviceId.set(offer.senderDeviceId);
      }

      const peer = this.createPeerTransport();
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

  async syncNow(): Promise<void> {
    if (!this.peer?.isOpen) {
      throw new Error('Not connected to a peer.');
    }
    this._error.set('');
    this.beginSyncRound();
    await this.sendLocalSnapshot();
  }

  reset(): void {
    this.teardownPeer();
    this._status.set('idle');
    this._role.set(null);
    this._scope.set(null);
    this._localCode.set('');
    this._error.set('');
    this._peerDeviceId.set('');
    this._lastSummary.set(null);
    this._connected.set(false);
    this.resetRoundState();
  }

  private createPeerTransport(): PeerTransport {
    this.teardownPeer();
    const peer = new PeerTransport(
      {
        onOpen: () => {
          this._connected.set(true);
          this._error.set('');
          this.beginSyncRound();
          void this.sendLocalSnapshot();
        },
        onMessage: (message) => {
          void this.handlePeerMessage(message);
        },
        onClose: () => {
          this._connected.set(false);
          if (this._status() !== 'synced' && this._status() !== 'error' && this._status() !== 'idle') {
            this._status.set('idle');
          }
        },
        onError: (err) => {
          this.handleFailure(err, 'Peer-to-peer connection error.');
        },
      },
      this.peerConnectionFactory,
    );
    this.peer = peer;
    return peer;
  }

  private beginSyncRound(): void {
    this.resetRoundState();
    this._status.set('syncing');
  }

  private resetRoundState(): void {
    this.sentBookmarksInRound = 0;
    this.sentCollectionsInRound = 0;
    this.localMergeSummary = null;
    this.receivedRemoteAck = false;
    this.sentInitialFollowUp = false;
  }

  private async sendLocalSnapshot(): Promise<void> {
    const scope = this._scope();
    if (!scope || !this.peer?.isOpen) {
      return;
    }

    try {
      const snapshot = await this.store.buildSyncSnapshot(scope);
      this.sentBookmarksInRound = snapshot.bookmarks.length;
      this.sentCollectionsInRound = snapshot.collections.length;
      this.peer.send({
        type: 'sync-snapshot',
        snapshot,
      });
    } catch (err) {
      this.handleFailure(err, 'Failed to send local sync snapshot.');
    }
  }

  private async handlePeerMessage(message: PeerProtocolMessage): Promise<void> {
    const scope = this._scope();
    if (!scope) {
      return;
    }

    if (message.type === 'sync-snapshot') {
      try {
        if (message.snapshot.senderDeviceId) {
          this._peerDeviceId.set(message.snapshot.senderDeviceId);
        }

        const mergeSummary = await this.store.applySyncSnapshot(message.snapshot, scope);
        this.localMergeSummary = this.combineMergeSummaries(this.localMergeSummary, mergeSummary);

        // Enrich scope display metadata if we just received a shared collection for the first time.
        if (scope.kind === 'collection') {
          const updatedCollection = this.store.getCollectionById(scope.collectionId);
          if (updatedCollection) {
            this._scope.set({
              kind: 'collection',
              collectionId: updatedCollection.id,
              collectionName: updatedCollection.name,
              shareMode: updatedCollection.shareMode,
            });
          }
        }

        if (this.peer?.isOpen) {
          this.peer.send({
            type: 'sync-ack',
            deviceId: this.store.deviceId(),
            summary: mergeSummary,
          });
        }

        // If a joiner just received a collaborative collection for the first time,
        // send one follow-up snapshot in case they already have local bookmarks with matching tags.
        if (
          scope.kind === 'collection' &&
          mergeSummary.collectionsAdded > 0 &&
          !this.sentInitialFollowUp &&
          this.peer?.isOpen
        ) {
          const joined = this.store.getCollectionById(scope.collectionId);
          if (joined && joined.shareMode === 'collaborative') {
            this.sentInitialFollowUp = true;
            await this.sendLocalSnapshot();
          }
        }

        this.checkRoundCompletion();
      } catch (err) {
        this.handleFailure(err, 'Failed to merge incoming sync data.');
      }
      return;
    }

    if (message.type === 'sync-ack') {
      if (message.deviceId) {
        this._peerDeviceId.set(message.deviceId);
      }
      this.receivedRemoteAck = true;
      this.checkRoundCompletion();
    }
  }

  private checkRoundCompletion(): void {
    if (!this.localMergeSummary || !this.receivedRemoteAck) {
      return;
    }
    this._lastSummary.set({
      ...this.localMergeSummary,
      sentBookmarks: this.sentBookmarksInRound,
      sentCollections: this.sentCollectionsInRound,
      completedAt: Date.now(),
    });
    this._status.set('synced');
  }

  private combineMergeSummaries(
    prev: SyncMergeSummary | null,
    next: SyncMergeSummary,
  ): SyncMergeSummary {
    if (!prev) {
      return next;
    }
    return {
      bookmarksAdded: prev.bookmarksAdded + next.bookmarksAdded,
      bookmarksUpdated: prev.bookmarksUpdated + next.bookmarksUpdated,
      bookmarksDeleted: prev.bookmarksDeleted + next.bookmarksDeleted,
      collectionsAdded: prev.collectionsAdded + next.collectionsAdded,
      collectionsUpdated: prev.collectionsUpdated + next.collectionsUpdated,
      collectionsDeleted: prev.collectionsDeleted + next.collectionsDeleted,
      rejectedCount: prev.rejectedCount + next.rejectedCount,
    };
  }

  private enrichScope(scope: SyncScope): SyncScope {
    if (scope.kind === 'personal') {
      return { kind: 'personal' };
    }
    const collection = this.store.getCollectionById(scope.collectionId);
    if (!collection) {
      throw new Error('Selected collection could not be found.');
    }
    return {
      kind: 'collection',
      collectionId: collection.id,
      collectionName: collection.name,
      shareMode: collection.shareMode,
    };
  }

  private scopesMatch(a: SyncScope, b: SyncScope): boolean {
    if (a.kind !== b.kind) {
      return false;
    }
    if (a.kind === 'collection' && b.kind === 'collection') {
      return a.collectionId === b.collectionId;
    }
    return true;
  }

  private handleFailure(err: unknown, fallbackMessage: string): void {
    this._error.set(err instanceof Error ? err.message : fallbackMessage);
    this._status.set('error');
    this._connected.set(false);
    this.teardownPeer();
  }

  private teardownPeer(): void {
    if (this.peer) {
      this.peer.close();
      this.peer = null;
    }
  }
}

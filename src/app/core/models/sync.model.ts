import { Bookmark } from './bookmark.model';
import { Collection, CollectionShareMode } from './collection.model';

/**
 * Phase 2 P2P Sync Contracts.
 * Kept transport-agnostic so Option A (manual copy/paste & QR),
 * Option B (public relays + E2EE), and Option C (snapshot share)
 * can all share the same WebRTC PeerTransport & deterministic SyncEngine.
 */

export type SyncScope =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'collection';
      readonly collectionId: string;
      readonly collectionName?: string;
      readonly shareMode?: CollectionShareMode;
    };

export interface SignalPayload {
  readonly version: 1;
  readonly kind: 'offer' | 'answer';
  readonly scope: SyncScope;
  readonly sdp: string;
  readonly senderDeviceId?: string;
}

export interface SignalingTransport {
  readonly id: string;
  readonly label: string;
  createOffer(scope: SyncScope, sdp: string, senderDeviceId?: string): Promise<string>;
  acceptOffer(encodedOffer: string): Promise<SignalPayload>;
  createAnswer(scope: SyncScope, sdp: string, senderDeviceId?: string): Promise<string>;
  acceptAnswer(encodedAnswer: string): Promise<SignalPayload>;
}

export interface SyncSnapshot {
  readonly version: 1;
  readonly scope: SyncScope;
  readonly senderDeviceId: string;
  readonly sentAt: number;
  readonly bookmarks: readonly Bookmark[];
  readonly collections: readonly Collection[];
}

export interface SyncMergeSummary {
  readonly bookmarksAdded: number;
  readonly bookmarksUpdated: number;
  readonly bookmarksDeleted: number;
  readonly collectionsAdded: number;
  readonly collectionsUpdated: number;
  readonly collectionsDeleted: number;
  readonly rejectedCount: number;
}

export interface SyncSessionSummary extends SyncMergeSummary {
  readonly sentBookmarks: number;
  readonly sentCollections: number;
  readonly completedAt: number;
}

export type SyncPeerRole = 'host' | 'joiner';

export type SyncSessionStatus =
  | 'idle'
  | 'creating-offer'
  | 'awaiting-answer'
  | 'creating-answer'
  | 'awaiting-connection'
  | 'connecting'
  | 'syncing'
  | 'synced'
  | 'error';

export type PeerProtocolMessage =
  | {
      readonly type: 'sync-snapshot';
      readonly snapshot: SyncSnapshot;
    }
  | {
      readonly type: 'sync-ack';
      readonly deviceId: string;
      readonly summary: SyncMergeSummary;
    };

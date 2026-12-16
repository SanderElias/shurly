import { Bookmark, UsageEvent } from './bookmark.model';
import { Tag } from './tag.model';

/**
 * P2P Sync Contracts.
 * A shared Collection is simply a Tag with `isCollection: true`, identified across
 * equal peers by its stable `collectionId` (Tag UUID).
 */

export type SyncScope =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'collection';
      readonly collectionId: string;
      readonly collectionLabel?: string;
      readonly collectionDescription?: string;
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
  readonly version: 2;
  readonly scope: SyncScope;
  readonly senderDeviceId: string;
  readonly sentAt: number;
  readonly bookmarks: readonly Bookmark[];
  readonly tags: readonly Tag[];
  /** Personal-sync-only private usage event log; never populated in shared collection snapshots. */
  readonly usageEvents?: readonly UsageEvent[];
  /** Personal-sync-only set of device IDs belonging to the user. */
  readonly personalDeviceIds?: readonly string[];
}

export interface SyncMergeSummary {
  readonly bookmarksAdded: number;
  readonly bookmarksUpdated: number;
  readonly bookmarksDeleted: number;
  readonly tagsAdded: number;
  readonly tagsUpdated: number;
  readonly tagsDeleted: number;
  readonly rejectedCount: number;
}

export interface SyncSessionSummary extends SyncMergeSummary {
  readonly sentBookmarks: number;
  readonly sentTags: number;
  readonly completedAt: number;
}

export type SyncPeerRole = 'host' | 'joiner';

export interface PendingBookmarkChange {
  readonly id: string;
  readonly kind: 'new' | 'changed' | 'deleted';
  readonly bookmark: Bookmark;
  readonly previous: Bookmark | null;
  readonly urlChanged: boolean;
  readonly titleChanged: boolean;
  readonly tagsChanged: boolean;
  readonly fromPeerId: string;
  readonly readableHost: string;
  readonly readablePath: string;
  readonly isPunycode: boolean;
  /** Resolved tag labels attached to this candidate bookmark for preview display. */
  readonly tagLabels: readonly string[];
}

export interface SyncReviewDiff {
  readonly collectionTag: Tag | null;
  readonly incomingTags: readonly Tag[];
  readonly items: readonly PendingBookmarkChange[];
  readonly rejectedCount: number;
}

export type SyncSessionStatus =
  | 'idle'
  | 'creating-offer'
  | 'awaiting-answer'
  | 'creating-answer'
  | 'awaiting-connection'
  | 'connecting'
  | 'room-open'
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

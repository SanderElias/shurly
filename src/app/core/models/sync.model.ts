/**
 * Phase 2 P2P Sync Contracts.
 * Kept transport-agnostic so Option A (manual copy/paste & QR),
 * Option B (public relays + E2EE), and Option C (snapshot share)
 * can all share the same WebRTC PeerTransport & deterministic SyncEngine.
 */

export type SyncScope =
  | { readonly kind: 'personal' }
  | { readonly kind: 'collection'; readonly collectionId: string };

export interface SignalPayload {
  readonly version: 1;
  readonly kind: 'offer' | 'answer';
  readonly scope: SyncScope;
  readonly sdp: string;
}

export interface SignalingTransport {
  readonly id: string;
  readonly label: string;
  createOffer(scope: SyncScope, sdp: string): Promise<string>;
  acceptOffer(encodedOffer: string): Promise<SignalPayload>;
  createAnswer(scope: SyncScope, sdp: string): Promise<string>;
  acceptAnswer(encodedAnswer: string): Promise<SignalPayload>;
}

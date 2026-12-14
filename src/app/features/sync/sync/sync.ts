import { DOCUMENT } from '@angular/common';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { LibraryStore } from '../../../core/library-store';
import { SignalPayload, SyncScope } from '../../../core/models/sync.model';
import {
  extractInviteSecret,
  extractInviteSecretFromHash,
} from '../../../core/sync/relay-signaling';
import { SyncSession } from '../../../core/sync/sync-session';
import { QrCode } from '../../../shared/qr-code/qr-code';

type HostScopeKind = 'personal' | 'collection';
type ManualTab = 'host' | 'join';

@Component({
  imports: [QrCode, RouterLink],
  selector: 'app-sync',
  styleUrl: './sync.css',
  templateUrl: './sync.html',
})
export class SyncPage {
  protected readonly store = inject(LibraryStore);
  protected readonly session = inject(SyncSession);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly doc = inject(DOCUMENT);

  private readonly queryParams = toSignal(this.route.queryParamMap);
  private readonly routeFragment = toSignal(this.route.fragment);
  private handledInviteSecret = '';

  protected readonly hostScopeKind = signal<HostScopeKind>('personal');
  protected readonly selectedCollectionId = signal<string>('');
  protected readonly copiedNotice = signal('');
  protected readonly joinInviteInput = signal('');
  protected readonly joinInviteError = signal('');

  // Collapsible manual-code (Option A) fallback state
  protected readonly manualTab = signal<ManualTab>('host');
  protected readonly answerInput = signal('');
  protected readonly offerInput = signal('');
  protected readonly offerPreview = signal<SignalPayload | null>(null);

  protected readonly canNativeShare = computed(
    () => typeof globalThis.navigator?.share === 'function',
  );

  protected readonly selectedCollection = computed(() => {
    const id = this.selectedCollectionId();
    if (!id) {
      return this.store.collections()[0] ?? null;
    }
    return this.store.collections().find((c) => c.id === id) ?? this.store.collections()[0] ?? null;
  });

  protected readonly canStartSession = computed(() => {
    const status = this.session.status();
    if (status === 'creating-offer' || status === 'connecting') {
      return false;
    }
    if (this.hostScopeKind() === 'collection') {
      return this.selectedCollection() !== null;
    }
    return true;
  });

  protected readonly activeScopeTitle = computed(() => {
    const scope = this.session.scope();
    if (!scope) {
      return 'Detecting room scope...';
    }
    if (scope.kind === 'personal') {
      return 'Personal Library (All Devices)';
    }
    const local = this.store.getTagById(scope.collectionId);
    const pending = this.session.pendingCollectionTag();
    const label = local?.label ?? pending?.label ?? scope.collectionLabel ?? 'Shared Collection';
    return `Collection: ${label}`;
  });

  protected readonly selectionCycleLabel = computed(() => {
    if (this.session.allChangesSelected()) {
      return 'Select none';
    }
    if (this.session.hasPendingRemovals()) {
      if (this.session.hasPendingNonRemovals() && !this.session.allNonRemovalsSelected()) {
        return 'Select additions & edits';
      }
      return 'Include removals';
    }
    return 'Select all';
  });

  protected readonly statusLabel = computed(() => {
    if (this.session.activeBurstCount() > 0) {
      return 'Syncing burst...';
    }
    switch (this.session.status()) {
      case 'idle':
        return 'Ready';
      case 'creating-offer':
        return 'Opening room...';
      case 'room-open':
        return this.session.peerCount() > 0
          ? `Room open · ${this.session.peerCount()} peer${this.session.peerCount() === 1 ? '' : 's'}`
          : 'Room open · Waiting';
      case 'awaiting-answer':
        return 'Waiting for reply code';
      case 'creating-answer':
        return 'Creating reply code...';
      case 'awaiting-connection':
        return 'Waiting for host';
      case 'connecting':
        return 'Joining room...';
      case 'syncing':
        return 'Syncing burst...';
      case 'synced':
        return 'Sync complete';
      case 'error':
        return 'Error';
    }
  });

  constructor() {
    effect(() => {
      const params = this.queryParams();
      const collectionId = params?.get('collection');
      if (collectionId) {
        this.hostScopeKind.set('collection');
        this.selectedCollectionId.set(collectionId);
      }
    });

    effect(() => {
      const fragment = this.routeFragment() ?? this.doc.location?.hash ?? '';
      const secret = extractInviteSecretFromHash(fragment);
      if (secret && secret !== this.handledInviteSecret) {
        this.handledInviteSecret = secret;
        void this.handleLandingInvite(secret);
      }
    });
  }

  protected setHostScopeKind(kind: HostScopeKind): void {
    this.hostScopeKind.set(kind);
    if (kind === 'collection' && !this.selectedCollectionId()) {
      const first = this.store.collections()[0];
      if (first) {
        this.selectedCollectionId.set(first.id);
      }
    }
  }

  protected onCollectionChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    this.selectedCollectionId.set(select.value);
  }

  protected async startSyncSession(): Promise<void> {
    this.copiedNotice.set('');
    const scope = this.buildSelectedScope();
    if (!scope) {
      return;
    }

    try {
      await this.session.startRoom(scope);
    } catch {
      // Error signal is already populated by SyncSession.
    }
  }

  protected async copyInviteLink(): Promise<void> {
    const url = this.session.inviteUrl();
    if (!url) {
      return;
    }
    await this.copyText(
      url,
      'Invite link copied! Share it with your other devices or meeting participants.',
    );
  }

  protected async copyInviteCode(): Promise<void> {
    const secret = extractInviteSecret(this.session.inviteUrl());
    if (!secret) {
      return;
    }
    await this.copyText(
      secret,
      'Room code copied! Paste it into "Join an existing room" on any ShURLy instance.',
    );
  }

  protected onJoinInviteInput(event: Event): void {
    this.joinInviteInput.set((event.target as HTMLInputElement).value);
    if (this.joinInviteError()) {
      this.joinInviteError.set('');
    }
  }

  protected async joinByInviteInput(event: Event): Promise<void> {
    event.preventDefault();
    this.copiedNotice.set('');
    this.joinInviteError.set('');

    const secret = extractInviteSecret(this.joinInviteInput());
    if (!secret) {
      this.joinInviteError.set(
        'Paste a valid ShURLy invite link (from any domain) or room code.',
      );
      return;
    }

    try {
      await this.session.joinInviteRoom(secret);
      this.joinInviteInput.set('');
    } catch {
      // Error signal is already populated by SyncSession.
    }
  }

  protected async shareInviteLink(): Promise<void> {
    const url = this.session.inviteUrl();
    if (!url || typeof globalThis.navigator?.share !== 'function') {
      return;
    }
    try {
      await globalThis.navigator.share({
        title: 'ShURLy P2P Sync Invite',
        text: `Open this encrypted link to join the ShURLy sync room (${this.activeScopeTitle()}).`,
        url,
      });
    } catch {
      // User dismissed share sheet.
    }
  }

  protected toggleCheckAll(): void {
    this.session.cycleChangeSelection();
  }

  protected async mergeSelected(): Promise<void> {
    this.copiedNotice.set('');
    const count = this.session.selectedCount();
    await this.session.mergeSelectedChanges();
    this.copiedNotice.set(
      count > 0
        ? `Merged ${count} ${count === 1 ? 'link' : 'links'} into your local library.`
        : 'Saved collection to your local library.',
    );
  }

  protected endSession(): void {
    this.session.reset();
    this.answerInput.set('');
    this.offerInput.set('');
    this.offerPreview.set(null);
    this.joinInviteInput.set('');
    this.joinInviteError.set('');
    this.copiedNotice.set('');
  }

  // --- Manual Code (Option A) Fallback ---

  protected selectManualTab(tab: ManualTab): void {
    if (this.manualTab() === tab) {
      return;
    }
    if (this.session.localCode()) {
      this.session.reset();
    }
    this.manualTab.set(tab);
  }

  protected async createManualOffer(): Promise<void> {
    this.copiedNotice.set('');
    this.answerInput.set('');
    const scope = this.buildSelectedScope();
    if (!scope) {
      return;
    }
    try {
      await this.session.startHost(scope);
    } catch {
      // Error already shown.
    }
  }

  protected onAnswerInput(event: Event): void {
    this.answerInput.set((event.target as HTMLTextAreaElement).value);
  }

  protected async connectWithManualAnswer(): Promise<void> {
    const answer = this.answerInput().trim();
    if (!answer) {
      return;
    }
    this.copiedNotice.set('');
    try {
      await this.session.completeHostWithAnswer(answer);
    } catch {
      // Error already shown.
    }
  }

  protected async onOfferInput(event: Event): Promise<void> {
    const raw = (event.target as HTMLTextAreaElement).value;
    this.offerInput.set(raw);
    const preview = await this.session.inspectCode(raw);
    this.offerPreview.set(preview?.kind === 'offer' ? preview : null);
  }

  protected async acceptManualOffer(): Promise<void> {
    const offer = this.offerInput().trim();
    if (!offer) {
      return;
    }
    this.copiedNotice.set('');
    try {
      await this.session.joinWithOffer(offer);
    } catch {
      // Error already shown.
    }
  }

  protected async copyManualCode(): Promise<void> {
    const code = this.session.localCode();
    if (!code) {
      return;
    }
    await this.copyText(
      code,
      this.session.role() === 'host'
        ? 'Manual invite code copied.'
        : 'Manual reply code copied. Paste it back on the host.',
    );
  }

  private async handleLandingInvite(secret: string): Promise<void> {
    void this.router.navigate([], {
      relativeTo: this.route,
      fragment: undefined,
      replaceUrl: true,
    });

    try {
      await this.session.joinInviteRoom(secret);
    } catch {
      // Error signal is already populated by SyncSession.
    }
  }

  private buildSelectedScope(): SyncScope | null {
    if (this.hostScopeKind() === 'personal') {
      return { kind: 'personal' };
    }
    const collection = this.selectedCollection();
    if (!collection) {
      return null;
    }
    return {
      kind: 'collection',
      collectionId: collection.id,
      collectionLabel: collection.label,
      collectionDescription: collection.description,
    };
  }

  private async copyText(text: string, message: string): Promise<void> {
    try {
      await globalThis.navigator?.clipboard?.writeText(text);
      this.copiedNotice.set(message);
    } catch {
      this.copiedNotice.set('Copy failed — select and copy the text manually.');
    }
  }
}

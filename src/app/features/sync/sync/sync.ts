import { Component, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { LibraryStore } from '../../../core/library-store';
import { SignalPayload, SyncScope } from '../../../core/models/sync.model';
import { SyncSession } from '../../../core/sync/sync-session';

type SyncTab = 'host' | 'join';
type HostScopeKind = 'personal' | 'collection';

@Component({
  imports: [RouterLink],
  selector: 'app-sync',
  styleUrl: './sync.css',
  templateUrl: './sync.html',
})
export class SyncPage {
  protected readonly store = inject(LibraryStore);
  protected readonly session = inject(SyncSession);
  private readonly route = inject(ActivatedRoute);

  private readonly queryParams = toSignal(this.route.queryParamMap);

  protected readonly activeTab = signal<SyncTab>('host');
  protected readonly hostScopeKind = signal<HostScopeKind>('personal');
  protected readonly selectedCollectionId = signal<string>('');

  protected readonly answerInput = signal('');
  protected readonly offerInput = signal('');
  protected readonly offerPreview = signal<SignalPayload | null>(null);
  protected readonly copiedNotice = signal('');

  protected readonly selectedCollection = computed(() => {
    const id = this.selectedCollectionId();
    if (!id) {
      return this.store.collections()[0] ?? null;
    }
    return this.store.collections().find((c) => c.id === id) ?? this.store.collections()[0] ?? null;
  });

  protected readonly canCreateHostOffer = computed(() => {
    const status = this.session.status();
    if (status === 'creating-offer' || status === 'connecting' || status === 'syncing') {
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
      return '';
    }
    if (scope.kind === 'personal') {
      return 'Personal Library (All Bookmarks & Collections)';
    }
    const local = this.store.getCollectionById(scope.collectionId);
    const name = local?.name ?? scope.collectionName ?? 'Shared Collection';
    const mode = local?.shareMode ?? scope.shareMode;
    const modeLabel =
      mode === 'collaborative' ? 'Collaborative' : mode === 'readonly' ? 'Read-only' : '';
    return modeLabel ? `Collection: ${name} (${modeLabel})` : `Collection: ${name}`;
  });

  protected readonly statusLabel = computed(() => {
    switch (this.session.status()) {
      case 'idle':
        return 'Ready';
      case 'creating-offer':
        return 'Creating invite code...';
      case 'awaiting-answer':
        return 'Waiting for peer reply';
      case 'creating-answer':
        return 'Creating reply code...';
      case 'awaiting-connection':
        return 'Waiting for host to connect';
      case 'connecting':
        return 'Connecting peer-to-peer...';
      case 'syncing':
        return 'Syncing data...';
      case 'synced':
        return this.session.connected() ? 'Synced (Connected)' : 'Synced';
      case 'error':
        return 'Error';
    }
  });

  constructor() {
    effect(() => {
      const params = this.queryParams();
      const collectionId = params?.get('collection');
      if (collectionId) {
        this.activeTab.set('host');
        this.hostScopeKind.set('collection');
        this.selectedCollectionId.set(collectionId);
      }
    });

    effect(() => {
      const role = this.session.role();
      if (role === 'host') {
        this.activeTab.set('host');
      } else if (role === 'joiner') {
        this.activeTab.set('join');
      }
    });
  }

  protected selectTab(tab: SyncTab): void {
    if (this.activeTab() === tab) {
      return;
    }
    if (this.session.status() !== 'idle') {
      this.session.reset();
    }
    this.activeTab.set(tab);
    this.copiedNotice.set('');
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

  protected onAnswerInput(event: Event): void {
    const textarea = event.target as HTMLTextAreaElement;
    this.answerInput.set(textarea.value);
  }

  protected async onOfferInput(event: Event): Promise<void> {
    const textarea = event.target as HTMLTextAreaElement;
    const raw = textarea.value;
    this.offerInput.set(raw);
    const preview = await this.session.inspectCode(raw);
    this.offerPreview.set(preview?.kind === 'offer' ? preview : null);
  }

  protected async createInvite(): Promise<void> {
    this.copiedNotice.set('');
    this.answerInput.set('');

    let scope: SyncScope;
    if (this.hostScopeKind() === 'personal') {
      scope = { kind: 'personal' };
    } else {
      const collection = this.selectedCollection();
      if (!collection) {
        return;
      }
      scope = {
        kind: 'collection',
        collectionId: collection.id,
        collectionName: collection.name,
        shareMode: collection.shareMode,
      };
    }

    try {
      await this.session.startHost(scope);
    } catch {
      // Error signal is already populated by SyncSession.
    }
  }

  protected async connectWithAnswer(): Promise<void> {
    const answer = this.answerInput().trim();
    if (!answer) {
      return;
    }
    this.copiedNotice.set('');
    try {
      await this.session.completeHostWithAnswer(answer);
    } catch {
      // Error signal is already populated by SyncSession.
    }
  }

  protected async acceptInvite(): Promise<void> {
    const offer = this.offerInput().trim();
    if (!offer) {
      return;
    }
    this.copiedNotice.set('');
    try {
      await this.session.joinWithOffer(offer);
    } catch {
      // Error signal is already populated by SyncSession.
    }
  }

  protected async syncAgain(): Promise<void> {
    this.copiedNotice.set('');
    try {
      await this.session.syncNow();
    } catch {
      // Error signal is already populated by SyncSession.
    }
  }

  protected startOver(): void {
    this.session.reset();
    this.answerInput.set('');
    this.offerInput.set('');
    this.offerPreview.set(null);
    this.copiedNotice.set('');
  }

  protected async copyLocalCode(): Promise<void> {
    const code = this.session.localCode();
    if (!code) {
      return;
    }
    try {
      await globalThis.navigator?.clipboard?.writeText(code);
      this.copiedNotice.set(
        this.session.role() === 'host'
          ? 'Invite code copied! Send it to your other device or peer.'
          : 'Reply code copied! Send it back to the host to complete the connection.',
      );
    } catch {
      this.copiedNotice.set('Copy failed — select all text in the box and copy manually.');
    }
  }
}

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { LibraryStore } from '../../../core/library-store';
import {
  RELAY_SIGNALING_CLIENT,
  RelayEnvelope,
  RelaySignalingClient,
} from '../../../core/sync/relay-signaling';
import { PEER_CONNECTION_FACTORY, SyncSession } from '../../../core/sync/sync-session';
import { SyncPage } from './sync';

function createMockPeerConnection(): RTCPeerConnection {
  const pc = {
    iceGatheringState: 'complete' as RTCIceGatheringState,
    connectionState: 'new' as RTCPeerConnectionState,
    localDescription: null as RTCSessionDescriptionInit | null,
    createDataChannel: () => ({
      readyState: 'connecting',
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      close: () => {},
    }),
    createOffer: async () => ({ type: 'offer' as const, sdp: 'v=0\r\nmock-offer-sdp' }),
    createAnswer: async () => ({ type: 'answer' as const, sdp: 'v=0\r\nmock-answer-sdp' }),
    setLocalDescription: async (desc: RTCSessionDescriptionInit) => {
      pc.localDescription = desc;
    },
    setRemoteDescription: async () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    close: () => {},
  };
  return pc as unknown as RTCPeerConnection;
}

function createMockRelayClient(): RelaySignalingClient {
  return {
    joinRoom: async (secret: string | null, _onEnvelope: (env: RelayEnvelope) => void) => {
      const resolvedSecret = secret ?? 'abcdefghijklmnopqrstuvwxyz1234567890ABCDEFG';
      return {
        sessionId: 'sess-local',
        secret: resolvedSecret,
        roomId: 'a'.repeat(64),
        inviteUrl: `https://shurly.selias.dev/sync#invite=${resolvedSecret}`,
        connectedRelayCount: 3,
        publishEnvelope: async () => {},
        close: () => {},
      };
    },
  };
}

describe('SyncPage', () => {
  let component: SyncPage;
  let fixture: ComponentFixture<SyncPage>;
  let session: SyncSession;
  let store: LibraryStore;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SyncPage],
      providers: [
        provideRouter([]),
        {
          provide: PEER_CONNECTION_FACTORY,
          useValue: () => createMockPeerConnection(),
        },
        {
          provide: RELAY_SIGNALING_CLIENT,
          useValue: createMockRelayClient(),
        },
      ],
    }).compileComponents();

    store = TestBed.inject(LibraryStore);
    await store.whenReady;
    session = TestBed.inject(SyncSession);
    fixture = TestBed.createComponent(SyncPage);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('starts a personal burst sync session and displays the room invite URL', async () => {
    expect(component).toBeTruthy();

    const startBtn = fixture.nativeElement.querySelector('button.btn-primary') as HTMLButtonElement;
    expect(startBtn.textContent).toContain('Start sync session');

    startBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    const inviteInput = fixture.nativeElement.querySelector(
      '#invite-link-input',
    ) as HTMLInputElement | null;
    expect(inviteInput).not.toBeNull();
    expect(inviteInput?.value).toContain('/sync#invite=');
  });

  it('renders Shared Collection incoming changes unchecked by default and merges only checked links + their tags', async () => {
    const col = await store.addTag({
      label: 'Team Links',
      description: 'Shared in meeting',
      isCollection: true,
    });

    await session.startRoom({ kind: 'collection', collectionId: col.id });

    const newTag = {
      id: 'tag-signals',
      label: 'signals',
      description: 'Angular Signals',
      isCollection: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      deletedAt: null,
    };

    const diff = await store.computeCollectionReviewDiff(
      {
        version: 2,
        scope: { kind: 'collection', collectionId: col.id },
        senderDeviceId: 'peer-2',
        sentAt: Date.now(),
        tags: [col, newTag],
        bookmarks: [
          {
            id: 'bm-peer-good',
            url: 'https://angular.dev/guide/signals',
            title: 'Angular Signals',
            description: '',
            tagIds: [col.id, newTag.id],
            removedTagIds: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
            deletedAt: null,
            usage: {},
          },
          {
            id: 'bm-peer-skip',
            url: 'https://untrusted.example/spam',
            title: 'Suspicious Link',
            description: '',
            tagIds: [col.id],
            removedTagIds: [],
            createdAt: Date.now(),
            updatedAt: Date.now(),
            deletedAt: null,
            usage: {},
          },
        ],
      },
      { kind: 'collection', collectionId: col.id },
    );

    (session as unknown as { ingestReviewDiff: (d: typeof diff) => void }).ingestReviewDiff(diff);
    fixture.detectChanges();

    const checkboxes = Array.from(
      fixture.nativeElement.querySelectorAll('.review-list input[type="checkbox"]'),
    ) as HTMLInputElement[];
    expect(checkboxes.length).toBe(2);
    expect(checkboxes.every((cb) => !cb.checked)).toBe(true);

    session.toggleChangeSelection('bm-peer-good');
    fixture.detectChanges();
    expect(session.selectedCount()).toBe(1);

    await session.mergeSelectedChanges();
    fixture.detectChanges();

    expect(store.getBookmarkById('bm-peer-good')).toBeTruthy();
    expect(store.getTagById('tag-signals')?.label).toBe('signals');
    expect(store.getBookmarkById('bm-peer-skip')).toBeUndefined();
    expect(session.pendingChanges().length).toBe(1);
  });

  it('cycles selection across additions & edits -> include removals -> select none when removals exist', async () => {
    const col = await store.addTag({
      label: 'Cycle Test',
      description: '',
      isCollection: true,
    });
    const existing = await store.addBookmark({
      url: 'https://old.example/',
      title: 'To Remove',
      description: '',
      tags: [],
      collectionIds: [col.id],
    });

    await session.startRoom({ kind: 'collection', collectionId: col.id });

    const now = Date.now() + 5000;
    const diff = await store.computeCollectionReviewDiff(
      {
        version: 2,
        scope: { kind: 'collection', collectionId: col.id },
        senderDeviceId: 'peer-2',
        sentAt: now,
        tags: [col],
        bookmarks: [
          {
            ...existing,
            deletedAt: now,
            updatedAt: now,
          },
          {
            id: 'bm-added',
            url: 'https://angular.dev/',
            title: 'Angular',
            description: '',
            tagIds: [col.id],
            removedTagIds: [],
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            usage: {},
          },
        ],
      },
      { kind: 'collection', collectionId: col.id },
    );

    (session as unknown as { ingestReviewDiff: (d: typeof diff) => void }).ingestReviewDiff(diff);
    fixture.detectChanges();

    const cycleBtn = fixture.nativeElement.querySelector(
      '.review-card button.btn-ghost',
    ) as HTMLButtonElement;
    expect(cycleBtn.textContent?.trim()).toBe('Select additions & edits');

    cycleBtn.click();
    fixture.detectChanges();
    expect(session.selectedChangeIds().has('bm-added')).toBe(true);
    expect(session.selectedChangeIds().has(existing.id)).toBe(false);
    expect(cycleBtn.textContent?.trim()).toBe('Include removals');

    cycleBtn.click();
    fixture.detectChanges();
    expect(session.selectedChangeIds().has('bm-added')).toBe(true);
    expect(session.selectedChangeIds().has(existing.id)).toBe(true);
    expect(cycleBtn.textContent?.trim()).toBe('Select none');

    cycleBtn.click();
    fixture.detectChanges();
    expect(session.selectedCount()).toBe(0);
    expect(cycleBtn.textContent?.trim()).toBe('Select additions & edits');
  });
});

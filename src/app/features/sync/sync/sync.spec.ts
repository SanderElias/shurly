import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { PEER_CONNECTION_FACTORY } from '../../../core/sync/sync-session';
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

describe('SyncPage', () => {
  let component: SyncPage;
  let fixture: ComponentFixture<SyncPage>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [SyncPage],
      providers: [
        provideRouter([]),
        {
          provide: PEER_CONNECTION_FACTORY,
          useValue: () => createMockPeerConnection(),
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SyncPage);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create and generate a compressed invite code for personal sync', async () => {
    expect(component).toBeTruthy();

    const createBtn = fixture.nativeElement.querySelector('button.btn-primary') as HTMLButtonElement;
    expect(createBtn.textContent).toContain('Create invite code');

    createBtn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    const offerTextarea = fixture.nativeElement.querySelector(
      '#host-offer-code',
    ) as HTMLTextAreaElement | null;
    expect(offerTextarea).not.toBeNull();
    expect(offerTextarea?.value.startsWith('shurly1:')).toBe(true);
  });
});

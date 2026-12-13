import { PeerProtocolMessage } from '../models/sync.model';
import { FrameAssembler, PeerTransport, encodeChunkedFrames } from './peer-transport';

class FakeDataChannel {
  readyState: RTCDataChannelState = 'connecting';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  peerChannel: FakeDataChannel | null = null;

  open(): void {
    this.readyState = 'open';
    this.onopen?.();
  }

  send(data: string): void {
    if (this.readyState !== 'open') {
      throw new Error('Channel not open');
    }
    this.peerChannel?.onmessage?.({ data });
  }

  close(): void {
    if (this.readyState === 'closed') {
      return;
    }
    this.readyState = 'closed';
    this.onclose?.();
  }
}

class FakePeerConnection {
  iceGatheringState: RTCIceGatheringState = 'complete';
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  ondatachannel: ((event: { channel: FakeDataChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  channel: FakeDataChannel | null = null;
  peer: FakePeerConnection | null = null;

  createDataChannel(): FakeDataChannel {
    this.channel = new FakeDataChannel();
    return this.channel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0\r\nfake-offer-sdp' };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0\r\nfake-answer-sdp' };
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    if (desc.type === 'answer' && this.channel && this.peer) {
      const remoteChannel = new FakeDataChannel();
      this.channel.peerChannel = remoteChannel;
      remoteChannel.peerChannel = this.channel;
      this.peer.channel = remoteChannel;
      this.peer.ondatachannel?.({ channel: remoteChannel });
      this.connectionState = 'connected';
      this.peer.connectionState = 'connected';
      this.channel.open();
      remoteChannel.open();
    }
  }

  addEventListener(): void {}
  removeEventListener(): void {}

  close(): void {
    this.connectionState = 'closed';
    this.channel?.close();
  }
}

describe('peer-transport', () => {
  it('chunks and reassembles large protocol messages even out of order', () => {
    const bigMessage: PeerProtocolMessage = {
      type: 'sync-snapshot',
      snapshot: {
        version: 1,
        scope: { kind: 'personal' },
        senderDeviceId: 'dev-1',
        sentAt: 1000,
        collections: [],
        bookmarks: Array.from({ length: 40 }, (_, i) => ({
          id: `bm-${i}`,
          url: `https://example.com/article-${i}`,
          title: `Article number ${i} with a longer descriptive title`,
          description: 'Lorem ipsum '.repeat(20),
          tags: ['web', 'reading'],
          createdAt: 1000 + i,
          updatedAt: 1000 + i,
          deletedAt: null,
          usage: { 'dev-1': i },
        })),
      },
    };

    const frames = encodeChunkedFrames(bigMessage, 512);
    expect(frames.length).toBeGreaterThan(3);

    const assembler = new FrameAssembler();
    // Deliver frames in reverse order to verify out-of-order assembly.
    let reassembled: PeerProtocolMessage | null = null;
    for (let i = frames.length - 1; i >= 0; i--) {
      const result = assembler.push(frames[i]);
      if (i > 0) {
        expect(result).toBeNull();
      } else {
        reassembled = result;
      }
    }

    expect(reassembled).toEqual(bigMessage);
  });

  it('completes an offer/answer handshake and exchanges messages between two PeerTransports', async () => {
    const pcHost = new FakePeerConnection();
    const pcJoin = new FakePeerConnection();
    pcHost.peer = pcJoin;
    pcJoin.peer = pcHost;

    const hostReceived: PeerProtocolMessage[] = [];
    const joinReceived: PeerProtocolMessage[] = [];
    let hostOpened = false;
    let joinOpened = false;

    const host = new PeerTransport(
      {
        onOpen: () => {
          hostOpened = true;
        },
        onMessage: (msg) => hostReceived.push(msg),
        onClose: () => {},
        onError: (err) => {
          throw err;
        },
      },
      () => pcHost as unknown as RTCPeerConnection,
    );

    const joiner = new PeerTransport(
      {
        onOpen: () => {
          joinOpened = true;
        },
        onMessage: (msg) => joinReceived.push(msg),
        onClose: () => {},
        onError: (err) => {
          throw err;
        },
      },
      () => pcJoin as unknown as RTCPeerConnection,
    );

    const offerSdp = await host.createOfferSdp();
    const answerSdp = await joiner.acceptOfferAndCreateAnswerSdp(offerSdp);
    await host.applyAnswerSdp(answerSdp);

    expect(hostOpened).toBe(true);
    expect(joinOpened).toBe(true);

    host.send({
      type: 'sync-ack',
      deviceId: 'host-dev',
      summary: {
        bookmarksAdded: 2,
        bookmarksUpdated: 0,
        bookmarksDeleted: 0,
        collectionsAdded: 1,
        collectionsUpdated: 0,
        collectionsDeleted: 0,
        rejectedCount: 0,
      },
    });

    expect(joinReceived.length).toBe(1);
    expect(joinReceived[0].type).toBe('sync-ack');

    joiner.send({
      type: 'sync-ack',
      deviceId: 'join-dev',
      summary: {
        bookmarksAdded: 1,
        bookmarksUpdated: 0,
        bookmarksDeleted: 0,
        collectionsAdded: 0,
        collectionsUpdated: 0,
        collectionsDeleted: 0,
        rejectedCount: 0,
      },
    });

    expect(hostReceived.length).toBe(1);
    expect(hostReceived[0].type).toBe('sync-ack');

    host.close();
    joiner.close();
  });
});

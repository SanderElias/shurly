import { PeerProtocolMessage } from '../models/sync.model';

export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
];

export const DATA_CHANNEL_LABEL = 'shurly-sync-v1';

// Safe cross-browser WebRTC DataChannel payload size (Chrome/Firefox/Android).
export const MAX_FRAME_CHUNK_CHARS = 12_000;

interface ChunkEnvelope {
  readonly __shurlyChunk: 1;
  readonly id: string;
  readonly index: number;
  readonly total: number;
  readonly data: string;
}

export function encodeChunkedFrames(
  message: PeerProtocolMessage,
  chunkSize = MAX_FRAME_CHUNK_CHARS,
): string[] {
  const serialized = JSON.stringify(message);
  if (serialized.length <= chunkSize) {
    return [serialized];
  }

  const total = Math.ceil(serialized.length / chunkSize);
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const frames: string[] = [];

  for (let index = 0; index < total; index++) {
    const start = index * chunkSize;
    const envelope: ChunkEnvelope = {
      __shurlyChunk: 1,
      id,
      index,
      total,
      data: serialized.slice(start, start + chunkSize),
    };
    frames.push(JSON.stringify(envelope));
  }

  return frames;
}

export class FrameAssembler {
  private readonly inflight = new Map<
    string,
    { total: number; received: number; parts: string[] }
  >();

  push(rawFrame: string): PeerProtocolMessage | null {
    const parsed = JSON.parse(rawFrame) as Record<string, unknown>;
    if (parsed['__shurlyChunk'] !== 1) {
      return parsed as unknown as PeerProtocolMessage;
    }

    const id = String(parsed['id'] ?? '');
    const index = Number(parsed['index']);
    const total = Number(parsed['total']);
    const data = String(parsed['data'] ?? '');

    if (
      !id ||
      !Number.isInteger(index) ||
      !Number.isInteger(total) ||
      total <= 0 ||
      index < 0 ||
      index >= total
    ) {
      throw new Error('Malformed sync chunk received.');
    }

    let entry = this.inflight.get(id);
    if (!entry) {
      entry = { total, received: 0, parts: new Array<string>(total) };
      this.inflight.set(id, entry);
    }

    if (entry.parts[index] === undefined) {
      entry.parts[index] = data;
      entry.received++;
    }

    if (entry.received < entry.total) {
      return null;
    }

    this.inflight.delete(id);
    return JSON.parse(entry.parts.join('')) as PeerProtocolMessage;
  }

  clear(): void {
    this.inflight.clear();
  }
}

export interface PeerTransportCallbacks {
  readonly onOpen: () => void;
  readonly onMessage: (message: PeerProtocolMessage) => void;
  readonly onClose: () => void;
  readonly onError: (error: Error) => void;
}

export type PeerConnectionFactory = (config: RTCConfiguration) => RTCPeerConnection;

const ICE_GATHER_TIMEOUT_MS = 2000;

async function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs = ICE_GATHER_TIMEOUT_MS,
): Promise<string> {
  if (pc.iceGatheringState === 'complete' && pc.localDescription?.sdp) {
    return pc.localDescription.sdp;
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onStateChange);
      pc.removeEventListener('icecandidate', onCandidate);

      const sdp = pc.localDescription?.sdp;
      if (sdp) {
        resolve(sdp);
      } else {
        reject(new Error('Could not gather WebRTC connection details.'));
      }
    };

    const onStateChange = () => {
      if (pc.iceGatheringState === 'complete') {
        finish();
      }
    };

    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        finish();
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onStateChange);
    pc.addEventListener('icecandidate', onCandidate);
  });
}

/**
 * Native WebRTC PeerTransport (RTCPeerConnection + RTCDataChannel).
 * Transport-agnostic with respect to signaling: produces/consumes raw SDP strings.
 */
export class PeerTransport {
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private readonly assembler = new FrameAssembler();
  private closed = false;

  constructor(
    private readonly callbacks: PeerTransportCallbacks,
    private readonly createPeerConnection: PeerConnectionFactory = (config) => {
      if (typeof RTCPeerConnection === 'undefined') {
        throw new Error('WebRTC is not supported in this browser.');
      }
      return new RTCPeerConnection(config);
    },
    private readonly iceServers: readonly RTCIceServer[] = DEFAULT_ICE_SERVERS,
    private readonly iceGatherTimeoutMs = ICE_GATHER_TIMEOUT_MS,
  ) {}

  get isOpen(): boolean {
    return !this.closed && this.channel?.readyState === 'open';
  }

  async createOfferSdp(): Promise<string> {
    const pc = this.initPeerConnection();
    const channel = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    this.attachDataChannel(channel);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    return waitForIceGathering(pc, this.iceGatherTimeoutMs);
  }

  async applyAnswerSdp(answerSdp: string): Promise<void> {
    if (!this.pc) {
      throw new Error('No active offer session to complete.');
    }
    await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
  }

  async acceptOfferAndCreateAnswerSdp(offerSdp: string): Promise<string> {
    const pc = this.initPeerConnection();
    pc.ondatachannel = (event) => {
      this.attachDataChannel(event.channel);
    };

    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    return waitForIceGathering(pc, this.iceGatherTimeoutMs);
  }

  send(message: PeerProtocolMessage): void {
    if (!this.channel || this.channel.readyState !== 'open') {
      throw new Error('Peer connection is not open.');
    }
    const frames = encodeChunkedFrames(message);
    for (const frame of frames) {
      this.channel.send(frame);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.assembler.clear();

    try {
      this.channel?.close();
    } catch {
      // Ignore close errors.
    }
    try {
      this.pc?.close();
    } catch {
      // Ignore close errors.
    }
    this.channel = null;
    this.pc = null;
  }

  private initPeerConnection(): RTCPeerConnection {
    this.close();
    this.closed = false;

    const pc = this.createPeerConnection({
      iceServers: [...this.iceServers],
    });

    pc.onconnectionstatechange = () => {
      if (this.closed) {
        return;
      }
      if (pc.connectionState === 'failed') {
        this.callbacks.onError(
          new Error(
            'Direct P2P connection failed (strict firewall or NAT). Both devices must be online at the same time.',
          ),
        );
      } else if (pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
        this.callbacks.onClose();
      }
    };

    this.pc = pc;
    return pc;
  }

  private attachDataChannel(channel: RTCDataChannel): void {
    this.channel = channel;

    channel.onopen = () => {
      if (!this.closed) {
        this.callbacks.onOpen();
      }
    };

    channel.onmessage = (event) => {
      if (this.closed) {
        return;
      }
      try {
        const raw = typeof event.data === 'string' ? event.data : '';
        if (!raw) {
          return;
        }
        const message = this.assembler.push(raw);
        if (message) {
          this.callbacks.onMessage(message);
        }
      } catch (err) {
        this.callbacks.onError(
          err instanceof Error ? err : new Error('Failed to parse incoming sync message.'),
        );
      }
    };

    channel.onerror = () => {
      if (!this.closed) {
        this.callbacks.onError(new Error('WebRTC data channel error.'));
      }
    };

    channel.onclose = () => {
      if (!this.closed) {
        this.callbacks.onClose();
      }
    };
  }
}

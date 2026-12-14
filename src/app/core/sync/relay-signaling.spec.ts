import { SignalPayload } from '../models/sync.model';
import { RelayAdapter, RelayEndpoint, RelayRoomConnection } from './relay-adapter';
import {
  MultiRelaySignalingClient,
  RelayEnvelope,
  buildInviteUrl,
  decryptSignalPayload,
  deriveRoomId,
  encryptSignalPayload,
  extractInviteSecretFromHash,
  generateInviteSecret,
} from './relay-signaling';

function createInMemoryRelayAdapter(failingUrls = new Set<string>()): {
  adapter: RelayAdapter;
  observedPayloads: string[];
} {
  const topics = new Map<string, Set<(payload: string) => void>>();
  const observedPayloads: string[] = [];

  const adapter: RelayAdapter = {
    protocol: 'mqtt',
    label: 'In-memory test relay',
    connectRoom(
      endpoint: RelayEndpoint,
      roomId: string,
      onMessage: (payload: string) => void,
    ): RelayRoomConnection {
      if (failingUrls.has(endpoint.url)) {
        return {
          endpoint,
          ready: Promise.reject(new Error(`Simulated failure for ${endpoint.url}`)),
          isReady: false,
          publish: () => {},
          close: () => {},
        };
      }

      const key = `${endpoint.url}|${roomId}`;
      let listeners = topics.get(key);
      if (!listeners) {
        listeners = new Set();
        topics.set(key, listeners);
      }
      listeners.add(onMessage);
      let open = true;

      return {
        endpoint,
        ready: Promise.resolve(),
        get isReady() {
          return open;
        },
        publish(payload: string) {
          if (!open) return;
          observedPayloads.push(payload);
          for (const listener of topics.get(key) ?? []) {
            queueMicrotask(() => listener(payload));
          }
        },
        close() {
          open = false;
          topics.get(key)?.delete(onMessage);
        },
      };
    },
  };

  return { adapter, observedPayloads };
}

describe('relay-signaling', () => {
  it('generates secrets, builds invite URLs, and extracts secrets from URL fragments', () => {
    const secret = generateInviteSecret();
    expect(secret.length).toBeGreaterThanOrEqual(40);

    const url = buildInviteUrl('https://shurly.selias.dev/', secret);
    expect(url).toBe(`https://shurly.selias.dev/sync#invite=${secret}`);

    expect(extractInviteSecretFromHash(`#invite=${secret}`)).toBe(secret);
    expect(extractInviteSecretFromHash(`invite=${secret}`)).toBe(secret);
    expect(extractInviteSecretFromHash('#invite=too-short')).toBeNull();
    expect(extractInviteSecretFromHash('')).toBeNull();
  });

  it('encrypts and decrypts signal payloads with AES-256-GCM and rejects wrong keys', async () => {
    const secret = generateInviteSecret();
    const otherSecret = generateInviteSecret();

    const roomId = await deriveRoomId(secret);
    expect(roomId).toMatch(/^[0-9a-f]{64}$/);
    expect(roomId).not.toContain(secret);

    const payload: SignalPayload = {
      version: 1,
      kind: 'offer',
      scope: {
        kind: 'collection',
        collectionId: 'col-1',
        collectionLabel: 'Frontend Gems',
        collectionDescription: 'Web dev links',
      },
      sdp: 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\n',
      senderDeviceId: 'device-host',
    };

    const ct1 = await encryptSignalPayload(payload, secret);
    const ct2 = await encryptSignalPayload(payload, secret);

    expect(ct1).not.toBe(ct2);
    expect(ct1.startsWith('v1.')).toBe(true);
    expect(ct1).not.toContain('Frontend Gems');

    const decrypted = await decryptSignalPayload(ct1, secret);
    expect(decrypted).toEqual(payload);

    await expect(decryptSignalPayload(ct1, otherSecret)).rejects.toThrow(/decrypt/i);
  });

  it('exchanges encrypted presence, offer, and answer in a many-to-many room even if one relay fails', async () => {
    const endpoints: RelayEndpoint[] = [
      { protocol: 'mqtt', url: 'wss://broken.example:8084/mqtt' },
      { protocol: 'mqtt', url: 'wss://healthy.example:8084/mqtt' },
    ];
    const { adapter, observedPayloads } = createInMemoryRelayAdapter(
      new Set(['wss://broken.example:8084/mqtt']),
    );

    const client = new MultiRelaySignalingClient(
      () => 'http://localhost:4200',
      endpoints,
      [adapter],
    );

    const receivedA: RelayEnvelope[] = [];
    const receivedB: RelayEnvelope[] = [];

    const roomA = await client.joinRoom(null, (env) => receivedA.push(env));
    const roomB = await client.joinRoom(roomA.secret, (env) => receivedB.push(env));

    expect(roomA.inviteUrl.startsWith('http://localhost:4200/sync#invite=')).toBe(true);
    expect(roomA.connectedRelayCount).toBe(1);

    await roomA.publishEnvelope({
      version: 1,
      type: 'presence',
      fromId: roomA.sessionId,
      deviceId: 'dev-a',
      stateHash: 'abc123',
      scope: { kind: 'personal' },
    });

    await roomB.publishEnvelope({
      version: 1,
      type: 'offer',
      fromId: roomB.sessionId,
      toId: roomA.sessionId,
      payload: {
        version: 1,
        kind: 'offer',
        scope: { kind: 'personal' },
        sdp: 'v=0\r\nsecret-sdp',
        senderDeviceId: 'dev-b',
      },
    });

    await new Promise((r) => setTimeout(r, 20));

    // Self-echoes filtered out; each peer only receives envelopes from the other peer.
    expect(receivedB.length).toBe(1);
    expect(receivedB[0].type).toBe('presence');
    expect(receivedA.length).toBe(1);
    expect(receivedA[0].type).toBe('offer');

    for (const wire of observedPayloads) {
      expect(wire.startsWith('v1.')).toBe(true);
      expect(wire).not.toContain('secret-sdp');
    }

    roomA.close();
    roomB.close();
  });
});

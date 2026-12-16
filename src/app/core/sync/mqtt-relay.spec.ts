import {
  MqttPacketReader,
  MqttRelayAdapter,
  decodeRemainingLength,
  encodeConnectPacket,
  encodePublishPacket,
  encodeRemainingLength,
  encodeSubscribePacket,
} from './mqtt-relay';

describe('mqtt-relay', () => {
  it('encodes and decodes MQTT variable-length integers across 1, 2, and 3 bytes', () => {
    for (const value of [0, 1, 127, 128, 300, 4096, 16_383, 16_384, 65_535]) {
      const encoded = encodeRemainingLength(value);
      const decoded = decodeRemainingLength(encoded, 0);
      expect(decoded).toEqual({ length: value, bytesRead: encoded.length });
    }
  });

  it('encodes spec-compliant CONNECT, SUBSCRIBE, and large multi-byte PUBLISH packets', () => {
    const connect = encodeConnectPacket('shurly-123456', 30);
    expect(connect[0]).toBe(0x10);
    // "MQTT" protocol name + level 4 + cleanSession 0x02
    expect(Array.from(connect.slice(2, 10))).toEqual([
      0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04, 0x02,
    ]);

    const sub = encodeSubscribePacket(1, 'shurly/v1/abc');
    expect(sub[0]).toBe(0x82); // Fixed header flags 0010 required by MQTT 3.1.1
    expect(sub[sub.length - 1]).toBe(0x00); // QoS 0

    // Large payload (> 2 KB) exercises 2-byte remaining length encoding & fragmented frame parsing.
    const bigCiphertext = `v1.${'A'.repeat(2500)}`;
    const pub = encodePublishPacket('shurly/v1/room1', bigCiphertext);
    expect(pub[0]).toBe(0x30); // QoS 0, retain = false

    const reader = new MqttPacketReader();
    // Feed in fragmented chunks (7 bytes, 100 bytes, rest)
    expect(reader.push(pub.slice(0, 7))).toEqual([]);
    expect(reader.push(pub.slice(7, 107))).toEqual([]);
    const parsed = reader.push(pub.slice(107));
    expect(parsed).toEqual([
      {
        type: 'publish',
        topic: 'shurly/v1/room1',
        payload: bigCiphertext,
      },
    ]);
  });

  it('completes CONNECT -> CONNACK -> SUBSCRIBE -> SUBACK -> PUBLISH over WebSocket', async () => {
    const sentFrames: Uint8Array[] = [];
    let fakeWs: {
      readyState: number;
      binaryType: string;
      onopen: (() => void) | null;
      onmessage: ((e: { data: ArrayBuffer }) => void) | null;
      onerror: (() => void) | null;
      onclose: (() => void) | null;
      send: (data: Uint8Array) => void;
      close: () => void;
    };

    const adapter = new MqttRelayAdapter(() => {
      fakeWs = {
        readyState: 1,
        binaryType: 'arraybuffer',
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (data: Uint8Array) => {
          sentFrames.push(data);
          // Respond automatically to CONNECT (0x10) and SUBSCRIBE (0x82)
          if (data[0] === 0x10) {
            fakeWs.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer });
          } else if (data[0] === 0x82) {
            fakeWs.onmessage?.({ data: new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]).buffer });
          }
        },
        close: () => {
          fakeWs.readyState = 3;
        },
      };
      queueMicrotask(() => fakeWs.onopen?.());
      return fakeWs as unknown as WebSocket;
    });

    const received: string[] = [];
    const conn = adapter.connectRoom(
      { protocol: 'mqtt', url: 'wss://broker.emqx.io:8084/mqtt' },
      'room-abc',
      (payload) => received.push(payload),
    );

    await conn.ready;
    expect(conn.isReady).toBe(true);
    expect(sentFrames[0][0]).toBe(0x10);
    expect(sentFrames[1][0]).toBe(0x82);

    // Simulate incoming PUBLISH from broker on the subscribed topic
    const incomingPub = encodePublishPacket('shurly/v1/room-abc', 'v1.iv.ciphertext');
    fakeWs!.onmessage?.({ data: incomingPub.buffer as ArrayBuffer });
    expect(received).toEqual(['v1.iv.ciphertext']);

    // Outgoing publish
    conn.publish('v1.iv2.reply');
    expect(sentFrames[2][0]).toBe(0x30);

    // Clean disconnect sends DISCONNECT (0xE0 0x00)
    conn.close();
    expect(sentFrames[3][0]).toBe(0xe0);
  });

  it('automatically reconnects and re-subscribes if the broker closes the socket mid-session', async () => {
    interface FakeSocket {
      readyState: number;
      binaryType: string;
      onopen: (() => void) | null;
      onmessage: ((e: { data: ArrayBuffer }) => void) | null;
      onerror: (() => void) | null;
      onclose: (() => void) | null;
      send: (data: Uint8Array) => void;
      close: () => void;
    }

    const sockets: FakeSocket[] = [];
    const adapter = new MqttRelayAdapter(() => {
      const sock: FakeSocket = {
        readyState: 1,
        binaryType: 'arraybuffer',
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (data: Uint8Array) => {
          if (data[0] === 0x10) {
            sock.onmessage?.({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer });
          } else if (data[0] === 0x82) {
            sock.onmessage?.({ data: new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]).buffer });
          }
        },
        close: () => {
          sock.readyState = 3;
        },
      };
      sockets.push(sock);
      queueMicrotask(() => sock.onopen?.());
      return sock as unknown as WebSocket;
    }, 10);

    const received: string[] = [];
    const conn = adapter.connectRoom(
      { protocol: 'mqtt', url: 'wss://broker.emqx.io:8084/mqtt' },
      'room-long',
      (payload) => received.push(payload),
    );

    await conn.ready;
    expect(sockets.length).toBe(1);
    expect(conn.isReady).toBe(true);

    // Broker drops socket mid-session
    sockets[0].readyState = 3;
    sockets[0].onclose?.();
    expect(conn.isReady).toBe(false);

    // Wait briefly for the 10ms backoff reconnect + microtask handshake
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sockets.length).toBe(2);
    expect(conn.isReady).toBe(true);

    // Messages arriving after reconnect are delivered normally
    const incoming = encodePublishPacket('shurly/v1/room-long', 'v1.after.reconnect');
    sockets[1].onmessage?.({ data: incoming.buffer as ArrayBuffer });
    expect(received).toEqual(['v1.after.reconnect']);

    conn.close();
  });
});

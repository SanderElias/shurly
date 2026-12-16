import { RelayAdapter, RelayEndpoint, RelayRoomConnection } from './relay-adapter';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const MQTT_TOPIC_PREFIX = 'shurly/v1/';
const KEEP_ALIVE_SECONDS = 60;
const PING_INTERVAL_MS = 25_000;
const RECONNECT_BASE_DELAY_MS = 1_500;
const RECONNECT_MAX_DELAY_MS = 15_000;

export type MqttWebSocketFactory = (url: string, protocols: string[]) => WebSocket;

export function encodeRemainingLength(length: number): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [];
  let remaining = length;
  do {
    let encodedByte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) {
      encodedByte |= 0x80;
    }
    bytes.push(encodedByte);
  } while (remaining > 0);
  return new Uint8Array(bytes);
}

export function decodeRemainingLength(
  buffer: Uint8Array,
  startOffset: number,
): { length: number; bytesRead: number } | null {
  let multiplier = 1;
  let value = 0;
  let bytesRead = 0;

  while (startOffset + bytesRead < buffer.length) {
    const encodedByte = buffer[startOffset + bytesRead];
    bytesRead++;
    value += (encodedByte & 0x7f) * multiplier;
    if ((encodedByte & 0x80) === 0) {
      return { length: value, bytesRead };
    }
    if (bytesRead >= 4) {
      throw new Error('Malformed MQTT remaining length.');
    }
    multiplier *= 128;
  }

  return null;
}

function encodeUtf8Field(str: string): Uint8Array<ArrayBuffer> {
  const utf8 = textEncoder.encode(str);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildPacket(headerByte: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const remLen = encodeRemainingLength(body.length);
  const packet = new Uint8Array(1 + remLen.length + body.length);
  packet[0] = headerByte;
  packet.set(remLen, 1);
  packet.set(body, 1 + remLen.length);
  return packet;
}

export function encodeConnectPacket(
  clientId: string,
  keepAliveSeconds = KEEP_ALIVE_SECONDS,
): Uint8Array<ArrayBuffer> {
  const variableHeader = new Uint8Array([
    0x00,
    0x04,
    0x4d,
    0x51,
    0x54,
    0x54, // "MQTT"
    0x04, // Protocol Level 4 (MQTT 3.1.1)
    0x02, // Clean session
    (keepAliveSeconds >> 8) & 0xff,
    keepAliveSeconds & 0xff,
  ]);
  const payload = encodeUtf8Field(clientId);
  return buildPacket(0x10, concatBytes([variableHeader, payload]));
}

export function encodeSubscribePacket(packetId: number, topic: string): Uint8Array<ArrayBuffer> {
  const variableHeader = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  const topicField = encodeUtf8Field(topic);
  const qosByte = new Uint8Array([0x00]); // QoS 0
  return buildPacket(0x82, concatBytes([variableHeader, topicField, qosByte]));
}

export function encodePublishPacket(topic: string, payload: string): Uint8Array<ArrayBuffer> {
  const topicField = encodeUtf8Field(topic);
  const payloadBytes = textEncoder.encode(payload);
  // Header 0x30 = PUBLISH, DUP=0, QoS=0, RETAIN=0 (ephemeral — nothing persisted on broker).
  return buildPacket(0x30, concatBytes([topicField, payloadBytes]));
}

export function encodePingReqPacket(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xc0, 0x00]);
}

export function encodeDisconnectPacket(): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0xe0, 0x00]);
}

export type DecodedMqttPacket =
  | { readonly type: 'connack'; readonly returnCode: number }
  | { readonly type: 'suback'; readonly packetId: number; readonly returnCode: number }
  | { readonly type: 'publish'; readonly topic: string; readonly payload: string }
  | { readonly type: 'pingresp' }
  | { readonly type: 'other'; readonly packetType: number };

/**
 * Incremental MQTT v3.1.1 packet reader handling arbitrarily split or coalesced
 * WebSocket binary frames.
 */
export class MqttPacketReader {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): DecodedMqttPacket[] {
    this.buffer = this.buffer.length === 0 ? chunk : concatBytes([this.buffer, chunk]);
    const packets: DecodedMqttPacket[] = [];

    while (this.buffer.length >= 2) {
      const header = this.buffer[0];
      const decodedLen = decodeRemainingLength(this.buffer, 1);
      if (!decodedLen) {
        break;
      }
      const headerSize = 1 + decodedLen.bytesRead;
      const totalPacketSize = headerSize + decodedLen.length;
      if (this.buffer.length < totalPacketSize) {
        break;
      }

      const body = this.buffer.subarray(headerSize, totalPacketSize);
      this.buffer = this.buffer.slice(totalPacketSize);

      const packetType = (header & 0xf0) >> 4;
      packets.push(this.decodePacket(packetType, header, body));
    }

    return packets;
  }

  private decodePacket(packetType: number, header: number, body: Uint8Array): DecodedMqttPacket {
    if (packetType === 2 && body.length >= 2) {
      return { type: 'connack', returnCode: body[1] };
    }
    if (packetType === 9 && body.length >= 3) {
      const packetId = (body[0] << 8) | body[1];
      return { type: 'suback', packetId, returnCode: body[2] };
    }
    if (packetType === 3 && body.length >= 2) {
      const topicLen = (body[0] << 8) | body[1];
      let offset = 2 + topicLen;
      if (offset > body.length) {
        return { type: 'other', packetType };
      }
      const topic = textDecoder.decode(body.subarray(2, offset));
      const qos = (header >> 1) & 0x03;
      if (qos > 0) {
        offset += 2; // Skip 2-byte packet identifier for QoS 1/2
      }
      const payload = textDecoder.decode(body.subarray(offset));
      return { type: 'publish', topic, payload };
    }
    if (packetType === 13) {
      return { type: 'pingresp' };
    }
    return { type: 'other', packetType };
  }
}

function generateClientId(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `shurly-${hex}`;
}

/**
 * Zero-dependency browser MQTT v3.1.1 over WebSocket relay adapter.
 * Publishes strictly ephemeral (QoS 0, retain=false) opaque ciphertext messages.
 */
export class MqttRelayAdapter implements RelayAdapter {
  readonly protocol = 'mqtt' as const;
  readonly label = 'MQTT over WebSocket';

  constructor(
    private readonly createWebSocket: MqttWebSocketFactory = (url, protocols) => {
      if (typeof WebSocket === 'undefined') {
        throw new Error('WebSocket is not available in this browser.');
      }
      return new WebSocket(url, protocols);
    },
    private readonly reconnectBaseDelayMs = RECONNECT_BASE_DELAY_MS,
  ) {}

  connectRoom(
    endpoint: RelayEndpoint,
    roomId: string,
    onMessage: (payload: string) => void,
  ): RelayRoomConnection {
    const topic = `${MQTT_TOPIC_PREFIX}${roomId}`;
    let ws: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let readyFlag = false;
    let hasConnectedOnce = false;
    let reconnectAttempts = 0;
    let closed = false;

    const cleanupPing = () => {
      if (pingTimer !== null) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const cleanupReconnect = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    let finishResolve!: () => void;
    let finishReject!: (err: Error) => void;

    const ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      finishResolve = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
    });

    const scheduleReconnect = () => {
      if (closed || !hasConnectedOnce || reconnectTimer !== null) {
        return;
      }
      const delay = Math.min(
        this.reconnectBaseDelayMs * Math.pow(2, reconnectAttempts),
        RECONNECT_MAX_DELAY_MS,
      );
      reconnectAttempts++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        openSocket();
      }, delay);
    };

    const openSocket = () => {
      if (closed || ws !== null) {
        return;
      }

      const reader = new MqttPacketReader();
      let socket: WebSocket;
      try {
        socket = this.createWebSocket(endpoint.url, ['mqtt']);
        socket.binaryType = 'arraybuffer';
      } catch (err) {
        if (!hasConnectedOnce) {
          finishReject(err instanceof Error ? err : new Error(`Failed to open ${endpoint.url}`));
        } else {
          scheduleReconnect();
        }
        return;
      }

      ws = socket;

      socket.onopen = () => {
        if (closed || ws !== socket) return;
        socket.send(encodeConnectPacket(generateClientId(), KEEP_ALIVE_SECONDS));
      };

      socket.onmessage = (event) => {
        if (closed || ws !== socket) return;
        const handleBytes = (bytes: Uint8Array) => {
          try {
            const packets = reader.push(bytes);
            for (const packet of packets) {
              if (packet.type === 'connack') {
                if (packet.returnCode !== 0) {
                  if (!hasConnectedOnce) {
                    finishReject(
                      new Error(`MQTT broker rejected connection (${packet.returnCode}).`),
                    );
                  }
                  socket.close();
                  return;
                }
                socket.send(encodeSubscribePacket(1, topic));
                cleanupPing();
                pingTimer = setInterval(() => {
                  if (!closed && ws === socket && socket.readyState === 1) {
                    socket.send(encodePingReqPacket());
                  }
                }, PING_INTERVAL_MS);
              } else if (packet.type === 'suback') {
                if (packet.returnCode === 0x80) {
                  if (!hasConnectedOnce) {
                    finishReject(new Error('MQTT broker rejected room subscription.'));
                  }
                  socket.close();
                  return;
                }
                hasConnectedOnce = true;
                readyFlag = true;
                reconnectAttempts = 0;
                finishResolve();
              } else if (packet.type === 'publish' && packet.topic === topic) {
                onMessage(packet.payload);
              }
            }
          } catch (err) {
            if (!hasConnectedOnce) {
              finishReject(err instanceof Error ? err : new Error('Malformed MQTT frame.'));
            }
            socket.close();
          }
        };

        if (event.data instanceof ArrayBuffer) {
          handleBytes(new Uint8Array(event.data));
        } else if (event.data instanceof Uint8Array) {
          handleBytes(event.data);
        } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
          void event.data.arrayBuffer().then((buf) => handleBytes(new Uint8Array(buf)));
        }
      };

      socket.onerror = () => {
        if (ws !== socket) return;
        if (!hasConnectedOnce) {
          readyFlag = false;
          cleanupPing();
          ws = null;
          finishReject(new Error(`MQTT relay error (${endpoint.url}).`));
        }
      };

      socket.onclose = () => {
        if (ws !== socket) return;
        readyFlag = false;
        cleanupPing();
        ws = null;
        if (!hasConnectedOnce) {
          finishReject(new Error(`MQTT relay closed (${endpoint.url}).`));
        } else if (!closed) {
          scheduleReconnect();
        }
      };
    };

    const onVisibilityChange = () => {
      if (closed || globalThis.document?.visibilityState !== 'visible') {
        return;
      }
      if (!readyFlag && ws === null && hasConnectedOnce) {
        cleanupReconnect();
        reconnectAttempts = 0;
        openSocket();
      } else if (readyFlag && ws && ws.readyState === 1) {
        try {
          ws.send(encodePingReqPacket());
        } catch {
          // Socket died while tab was suspended; onclose will reconnect.
        }
      }
    };

    if (typeof globalThis.document?.addEventListener === 'function') {
      globalThis.document.addEventListener('visibilitychange', onVisibilityChange);
    }

    openSocket();

    return {
      endpoint,
      ready,
      get isReady() {
        return readyFlag && !closed && ws?.readyState === 1;
      },
      publish(payload: string): void {
        if (closed || !readyFlag || !ws || ws.readyState !== 1) {
          return;
        }
        ws.send(encodePublishPacket(topic, payload));
      },
      close(): void {
        if (closed) {
          return;
        }
        closed = true;
        readyFlag = false;
        cleanupPing();
        cleanupReconnect();
        if (typeof globalThis.document?.removeEventListener === 'function') {
          globalThis.document.removeEventListener('visibilitychange', onVisibilityChange);
        }
        if (ws) {
          const activeSocket = ws;
          ws = null;
          try {
            if (activeSocket.readyState === 1) {
              activeSocket.send(encodeDisconnectPacket());
            }
            activeSocket.close(1000, 'Done');
          } catch {
            // Ignore close errors.
          }
        }
      },
    };
  }
}

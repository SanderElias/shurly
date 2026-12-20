import { BrowserContext, WebSocketRoute } from '@playwright/test';

const MQTT_BROKER_URL_RE = /^wss:\/\/(?:broker\.emqx\.io|broker\.hivemq\.com|test\.mosquitto\.org)/;

function decodeRemainingLength(
  buf: Uint8Array,
  start: number,
): { length: number; bytesRead: number } | null {
  let multiplier = 1;
  let value = 0;
  let bytesRead = 0;
  while (start + bytesRead < buf.length) {
    const byte = buf[start + bytesRead];
    bytesRead++;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      return { length: value, bytesRead };
    }
    multiplier *= 128;
  }
  return null;
}

function encodeRemainingLength(length: number): Uint8Array {
  const bytes: number[] = [];
  let rem = length;
  do {
    let b = rem % 128;
    rem = Math.floor(rem / 128);
    if (rem > 0) b |= 0x80;
    bytes.push(b);
  } while (rem > 0);
  return new Uint8Array(bytes);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

const decoder = new TextDecoder();

interface BrokerClientSocket {
  url(): string;
  send(data: Buffer): void;
}

/**
 * Minimal in-memory MQTT v3.1.1 broker routed via Playwright's `context.routeWebSocket`.
 * Exercises the app's real binary MQTT wire codec + real Web Crypto AES-256-GCM + real WebRTC
 * across multiple isolated BrowserContexts (and optional Node.js sync-peer daemons) without
 * external internet dependencies.
 */
export class InMemoryMqttTestBroker {
  private readonly subscriptions = new Map<string, Set<BrokerClientSocket>>();

  async attachContext(context: BrowserContext): Promise<void> {
    await context.routeWebSocket(MQTT_BROKER_URL_RE, (ws) => {
      this.bindSocket(
        ws,
        (handler) => {
          ws.onMessage((message) => {
            if (typeof message !== 'string') {
              handler(new Uint8Array(message.buffer, message.byteOffset, message.byteLength));
            }
          });
        },
        (handler) => {
          ws.onClose(handler);
        },
      );
    });
  }

  /**
   * Creates a WebSocket-compatible factory for Node.js clients (such as `SyncPeerDaemon`)
   * connected to the exact same in-memory broker as Playwright browser contexts.
   */
  createNodeWebSocketFactory(): (url: string, protocols?: string[]) => unknown {
    return (url: string) => {
      const listeners = new Map<string, Set<(ev: unknown) => void>>();
      const emit = (type: string, ev: unknown) => {
        for (const fn of listeners.get(type) ?? []) {
          fn(ev);
        }
      };

      let onIncomingFromClient: ((chunk: Uint8Array) => void) | null = null;
      let onClientClose: (() => void) | null = null;

      const brokerSide: BrokerClientSocket = {
        url: () => url,
        send: (data: Buffer) => {
          if (nodeSocket.readyState !== 1) return;
          const copy = new Uint8Array(data).buffer;
          emit('message', { data: copy });
        },
      };

      const nodeSocket = {
        url,
        readyState: 0,
        binaryType: 'arraybuffer',
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(fn);
        },
        send: (data: Uint8Array | ArrayBuffer) => {
          if (nodeSocket.readyState !== 1) return;
          const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
          onIncomingFromClient?.(bytes);
        },
        close: () => {
          if (nodeSocket.readyState === 3) return;
          nodeSocket.readyState = 3;
          onClientClose?.();
          emit('close', {});
        },
      };

      this.bindSocket(
        brokerSide,
        (handler) => {
          onIncomingFromClient = handler;
        },
        (handler) => {
          onClientClose = handler;
        },
      );

      queueMicrotask(() => {
        if (nodeSocket.readyState === 0) {
          nodeSocket.readyState = 1;
          emit('open', {});
        }
      });

      return nodeSocket;
    };
  }

  private bindSocket(
    ws: BrokerClientSocket,
    onBinaryMessage: (handler: (chunk: Uint8Array) => void) => void,
    onClose: (handler: () => void) => void,
  ): void {
    let buffer: Uint8Array = new Uint8Array(0);
    const clientTopics = new Set<string>();

    onBinaryMessage((chunk) => {
      buffer = buffer.length === 0 ? chunk : concat(buffer, chunk);

      while (buffer.length >= 2) {
        const header = buffer[0];
        const rem = decodeRemainingLength(buffer, 1);
        if (!rem) break;

        const headerSize = 1 + rem.bytesRead;
        const totalSize = headerSize + rem.length;
        if (buffer.length < totalSize) break;

        const body = buffer.subarray(headerSize, totalSize);
        const rawPacket = buffer.slice(0, totalSize);
        buffer = buffer.slice(totalSize);

        const packetType = (header & 0xf0) >> 4;

        if (packetType === 1) {
          // CONNECT -> CONNACK (Accepted)
          ws.send(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (packetType === 8 && body.length >= 4) {
          // SUBSCRIBE -> SUBACK (QoS 0 granted)
          const packetIdHi = body[0];
          const packetIdLo = body[1];
          const topicLen = (body[2] << 8) | body[3];
          const topic = decoder.decode(body.subarray(4, 4 + topicLen));
          const brokerKey = `${new URL(ws.url()).host}|${topic}`;
          let set = this.subscriptions.get(brokerKey);
          if (!set) {
            set = new Set();
            this.subscriptions.set(brokerKey, set);
          }
          set.add(ws);
          clientTopics.add(brokerKey);
          ws.send(Buffer.from([0x90, 0x03, packetIdHi, packetIdLo, 0x00]));
        } else if (packetType === 3 && body.length >= 2) {
          // PUBLISH -> forward to all subscribers on this broker + topic (including echo)
          const topicLen = (body[0] << 8) | body[1];
          const topic = decoder.decode(body.subarray(2, 2 + topicLen));
          const brokerKey = `${new URL(ws.url()).host}|${topic}`;
          const subs = this.subscriptions.get(brokerKey);
          for (const sub of subs ?? []) {
            try {
              sub.send(Buffer.from(rawPacket));
            } catch {
              // Ignore closed subscriber sockets.
            }
          }
        } else if (packetType === 12) {
          // PINGREQ -> PINGRESP
          ws.send(Buffer.from([0xd0, 0x00]));
        } else if (packetType === 14) {
          // DISCONNECT
          for (const key of clientTopics) {
            this.subscriptions.get(key)?.delete(ws);
          }
          clientTopics.clear();
        }
      }
    });

    onClose(() => {
      for (const key of clientTopics) {
        this.subscriptions.get(key)?.delete(ws);
      }
      clientTopics.clear();
    });
  }
}

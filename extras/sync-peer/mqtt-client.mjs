import { randomNonce } from './vault-crypto.mjs';

const KEEP_ALIVE_SECONDS = 120;
const PING_INTERVAL_MS = 55_000;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
export const MAX_MQTT_PACKET_BYTES = 64 * 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeRemainingLength(length) {
  const bytes = [];
  let remaining = length;
  do {
    let encodedByte = remaining % 128;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) encodedByte |= 0x80;
    bytes.push(encodedByte);
  } while (remaining > 0);
  return new Uint8Array(bytes);
}

function decodeRemainingLength(buffer, startOffset) {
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

function encodeUtf8Field(str) {
  const utf8 = textEncoder.encode(str);
  const out = new Uint8Array(2 + utf8.length);
  out[0] = (utf8.length >> 8) & 0xff;
  out[1] = utf8.length & 0xff;
  out.set(utf8, 2);
  return out;
}

function concatBytes(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function buildPacket(headerByte, body) {
  const remLen = encodeRemainingLength(body.length);
  const packet = new Uint8Array(1 + remLen.length + body.length);
  packet[0] = headerByte;
  packet.set(remLen, 1);
  packet.set(body, 1 + remLen.length);
  return packet;
}

function encodeConnectPacket(clientId, keepAliveSeconds = KEEP_ALIVE_SECONDS) {
  const variableHeader = new Uint8Array([
    0x00,
    0x04,
    0x4d,
    0x51,
    0x54,
    0x54,
    0x04,
    0x02,
    (keepAliveSeconds >> 8) & 0xff,
    keepAliveSeconds & 0xff,
  ]);
  return buildPacket(0x10, concatBytes([variableHeader, encodeUtf8Field(clientId)]));
}

function encodeSubscribePacket(packetId, topic) {
  const variableHeader = new Uint8Array([(packetId >> 8) & 0xff, packetId & 0xff]);
  return buildPacket(
    0x82,
    concatBytes([variableHeader, encodeUtf8Field(topic), new Uint8Array([0])]),
  );
}

function encodePublishPacket(topic, payload) {
  return buildPacket(0x30, concatBytes([encodeUtf8Field(topic), textEncoder.encode(payload)]));
}

function encodePingReqPacket() {
  return new Uint8Array([0xc0, 0x00]);
}

function encodeDisconnectPacket() {
  return new Uint8Array([0xe0, 0x00]);
}

export class MqttPacketReader {
  buffer = new Uint8Array(0);

  push(chunk) {
    if (this.buffer.length + chunk.length > MAX_MQTT_PACKET_BYTES) {
      this.buffer = new Uint8Array(0);
      throw new Error(`MQTT frame exceeds maximum size of ${MAX_MQTT_PACKET_BYTES} bytes.`);
    }
    this.buffer = this.buffer.length === 0 ? chunk : concatBytes([this.buffer, chunk]);
    const packets = [];
    while (this.buffer.length >= 2) {
      const header = this.buffer[0];
      const decodedLen = decodeRemainingLength(this.buffer, 1);
      if (!decodedLen) break;
      const headerSize = 1 + decodedLen.bytesRead;
      const totalSize = headerSize + decodedLen.length;
      if (decodedLen.length > MAX_MQTT_PACKET_BYTES || totalSize > MAX_MQTT_PACKET_BYTES) {
        this.buffer = new Uint8Array(0);
        throw new Error(
          `MQTT packet length ${decodedLen.length} exceeds maximum size of ${MAX_MQTT_PACKET_BYTES} bytes.`,
        );
      }
      if (this.buffer.length < totalSize) break;
      const body = this.buffer.subarray(headerSize, totalSize);
      this.buffer = this.buffer.slice(totalSize);
      const packetType = (header & 0xf0) >> 4;
      if (packetType === 2 && body.length >= 2) {
        packets.push({ type: 'connack', returnCode: body[1] });
      } else if (packetType === 9 && body.length >= 3) {
        packets.push({ type: 'suback', returnCode: body[2] });
      } else if (packetType === 3 && body.length >= 2) {
        const topicLen = (body[0] << 8) | body[1];
        let offset = 2 + topicLen;
        if (offset <= body.length) {
          const topic = textDecoder.decode(body.subarray(2, offset));
          const qos = (header >> 1) & 0x03;
          if (qos > 0) offset += 2;
          const payload = textDecoder.decode(body.subarray(offset));
          packets.push({ type: 'publish', topic, payload });
        }
      } else if (packetType === 13) {
        packets.push({ type: 'pingresp' });
      }
    }
    return packets;
  }
}

export class MqttBrokerConnection {
  constructor(url, topic, onPayload, onReady, logger, createWebSocket) {
    this.url = url;
    this.topic = topic;
    this.onPayload = onPayload;
    this.onReady = onReady;
    this.logger = logger;
    this.createWebSocket = createWebSocket;
    this.ws = null;
    this.isReady = false;
    this.closed = false;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
  }

  start() {
    if (this.closed) return;
    const reader = new MqttPacketReader();
    const clientId = `shurly-peer-${randomNonce().slice(0, 10)}`;

    let ws;
    try {
      ws = this.createWebSocket(this.url, ['mqtt']);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      if (this.closed || this.ws !== ws) return;
      ws.send(encodeConnectPacket(clientId, KEEP_ALIVE_SECONDS));
    });

    ws.addEventListener('message', async (event) => {
      if (this.closed || this.ws !== ws) return;
      let bytes;
      if (event.data instanceof ArrayBuffer) {
        bytes = new Uint8Array(event.data);
      } else if (ArrayBuffer.isView(event.data)) {
        bytes = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
      } else if (event.data instanceof Blob) {
        if (event.data.size > MAX_MQTT_PACKET_BYTES) {
          ws.close();
          return;
        }
        bytes = new Uint8Array(await event.data.arrayBuffer());
      } else {
        return;
      }

      let packets;
      try {
        packets = reader.push(bytes);
      } catch {
        ws.close();
        return;
      }

      for (const packet of packets) {
        if (packet.type === 'connack') {
          if (packet.returnCode !== 0) {
            ws.close();
            return;
          }
          ws.send(encodeSubscribePacket(1, this.topic));
        } else if (packet.type === 'suback') {
          if (packet.returnCode === 0x80) {
            ws.close();
            return;
          }
          this.isReady = true;
          this.reconnectAttempts = 0;
          this.startPing(ws);
          this.logger.info(`[sync-peer] Connected to relay ${this.url}`);
          this.onReady();
        } else if (packet.type === 'publish' && packet.topic === this.topic) {
          this.onPayload(packet.payload);
        }
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.isReady = false;
      this.stopPing();
      if (!this.closed) {
        this.scheduleReconnect();
      }
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnect scheduling.
    });
  }

  publish(payload) {
    if (!this.isReady || !this.ws || this.ws.readyState !== 1) {
      return false;
    }
    try {
      this.ws.send(encodePublishPacket(this.topic, payload));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this.closed = true;
    this.isReady = false;
    this.stopPing();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === 1) {
          this.ws.send(encodeDisconnectPacket());
        }
        this.ws.close();
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
  }

  startPing(ws) {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.closed || this.ws !== ws || ws.readyState !== 1) return;
      try {
        ws.send(encodePingReqPacket());
      } catch {
        // Reconnect handled by close event.
      }
    }, PING_INTERVAL_MS);
  }

  stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const base = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempts, RECONNECT_MAX_MS);
    const jitter = Math.floor(Math.random() * 1000);
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 8);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start();
    }, base + jitter);
  }
}

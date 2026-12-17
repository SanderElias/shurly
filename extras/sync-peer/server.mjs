import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MQTT_TOPIC_PREFIX = 'shurly/v1/';
const ENVELOPE_CIPHER_PREFIX = 'v1.';
const VAULT_ROOM_HASH_DOMAIN = 'shurly:vault:room:v1:';
const VAULT_ENVELOPE_KEY_DOMAIN = 'shurly:vault:key:v1:';
const SECRET_PATTERN = /^[A-Za-z0-9_-]{24,128}$/;

export const DEFAULT_RELAYS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

export const DEFAULT_MAX_VAULT_BYTES = 5 * 1024 * 1024;
const CHUNK_CHARS = 8_000;
const CHUNK_DELAY_MS = 20;
const TRANSFER_TTL_MS = 30_000;
const KEEP_ALIVE_SECONDS = 120;
const PING_INTERVAL_MS = 55_000;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
const SEEN_MSG_LIMIT = 500;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function base64UrlToBytes(encoded) {
  return new Uint8Array(Buffer.from(encoded, 'base64url'));
}

function bytesToHex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function randomNonce() {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function deriveVaultRoomId(secret) {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(`${VAULT_ROOM_HASH_DOMAIN}${secret}`),
  );
  return bytesToHex(new Uint8Array(digest));
}

async function deriveEnvelopeKey(secret) {
  const keyMaterial = await globalThis.crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(`${VAULT_ENVELOPE_KEY_DOMAIN}${secret}`),
  );
  return globalThis.crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

async function encryptEnvelope(envelope, key) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(envelope));
  const encrypted = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return `${ENVELOPE_CIPHER_PREFIX}${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

async function decryptEnvelope(ciphertext, key) {
  if (typeof ciphertext !== 'string' || !ciphertext.startsWith(ENVELOPE_CIPHER_PREFIX)) {
    return null;
  }
  const parts = ciphertext.slice(ENVELOPE_CIPHER_PREFIX.length).split('.');
  if (parts.length !== 2) {
    return null;
  }
  try {
    const iv = base64UrlToBytes(parts[0]);
    const data = base64UrlToBytes(parts[1]);
    const decrypted = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
    const parsed = JSON.parse(textDecoder.decode(decrypted));
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.fromId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// --- Minimal zero-dependency MQTT v3.1.1 over WebSocket codec ---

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
  // QoS 0, retain=0 (ephemeral — nothing persisted on broker).
  return buildPacket(0x30, concatBytes([encodeUtf8Field(topic), textEncoder.encode(payload)]));
}

function encodePingReqPacket() {
  return new Uint8Array([0xc0, 0x00]);
}

function encodeDisconnectPacket() {
  return new Uint8Array([0xe0, 0x00]);
}

class MqttPacketReader {
  buffer = new Uint8Array(0);

  push(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : concatBytes([this.buffer, chunk]);
    const packets = [];
    while (this.buffer.length >= 2) {
      const header = this.buffer[0];
      const decodedLen = decodeRemainingLength(this.buffer, 1);
      if (!decodedLen) break;
      const headerSize = 1 + decodedLen.bytesRead;
      const totalSize = headerSize + decodedLen.length;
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

// --- Multi-vault crash-safe disk store (keyed by roomId for Phase 2 readiness) ---

export class VaultStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.cache = new Map();
    fs.mkdirSync(dataDir, { recursive: true });
  }

  vaultFilePath(roomId) {
    const safeId = roomId.replace(/[^a-f0-9]/gi, '').slice(0, 32);
    return path.join(this.dataDir, `vault-${safeId}.json`);
  }

  get(roomId) {
    if (this.cache.has(roomId)) {
      return this.cache.get(roomId);
    }
    const filePath = this.vaultFilePath(roomId);
    const loaded = this.readFileSafe(filePath) ?? this.readFileSafe(`${filePath}.bak`);
    const record = loaded ?? { rev: 0, stateHash: '', blob: null, updatedAt: 0 };
    this.cache.set(roomId, record);
    return record;
  }

  put(roomId, record) {
    const normalized = {
      rev: record.rev,
      stateHash: record.stateHash,
      blob: record.blob,
      updatedAt: record.updatedAt,
    };
    const filePath = this.vaultFilePath(roomId);
    const tmpPath = `${filePath}.tmp`;
    const bakPath = `${filePath}.bak`;

    const serialized = JSON.stringify(normalized);
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeSync(fd, serialized, 0, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (fs.existsSync(filePath)) {
      try {
        fs.copyFileSync(filePath, bakPath);
      } catch {
        // Best-effort backup copy; primary atomic rename still proceeds.
      }
    }
    fs.renameSync(tmpPath, filePath);
    this.cache.set(roomId, normalized);
    return normalized;
  }

  readFileSafe(filePath) {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        Number.isInteger(parsed.rev) &&
        parsed.rev >= 0 &&
        typeof parsed.stateHash === 'string' &&
        (parsed.blob === null || typeof parsed.blob === 'string') &&
        typeof parsed.updatedAt === 'number'
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }
}

// --- Bounded chunk reassembler with TTL eviction ---

class ChunkAssembler {
  constructor(maxBytes = DEFAULT_MAX_VAULT_BYTES, ttlMs = TRANSFER_TTL_MS) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.transfers = new Map();
  }

  push(chunk, now = Date.now()) {
    this.evictStale(now);
    const key = `${chunk.fromId}:${chunk.transferId}`;
    let entry = this.transfers.get(key);
    if (!entry) {
      if (this.transfers.size >= 16) {
        const oldest = this.transfers.keys().next().value;
        if (oldest) this.transfers.delete(oldest);
      }
      entry = {
        total: chunk.total,
        kind: chunk.kind,
        parts: new Array(chunk.total),
        received: 0,
        byteLength: 0,
        meta: chunk.meta ?? {},
        updatedAt: now,
      };
      this.transfers.set(key, entry);
    }

    if (entry.total !== chunk.total || entry.kind !== chunk.kind) {
      this.transfers.delete(key);
      return { error: 'inconsistent-chunk' };
    }

    if (chunk.meta) {
      entry.meta = { ...entry.meta, ...chunk.meta };
    }
    entry.updatedAt = now;

    if (entry.parts[chunk.index] === undefined) {
      entry.byteLength += chunk.data.length;
      if (entry.byteLength > this.maxBytes) {
        this.transfers.delete(key);
        return { error: 'payload-too-large' };
      }
      entry.parts[chunk.index] = chunk.data;
      entry.received++;
    }

    if (entry.received < entry.total) {
      return null;
    }

    this.transfers.delete(key);
    return {
      data: entry.parts.join(''),
      meta: entry.meta,
    };
  }

  evictStale(now = Date.now()) {
    for (const [key, entry] of this.transfers.entries()) {
      if (now - entry.updatedAt > this.ttlMs) {
        this.transfers.delete(key);
      }
    }
  }
}

// --- Multi-broker room connection with polite reconnect ---

class MqttBrokerConnection {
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

// --- Multi-vault Sync Peer Daemon ---

export class SyncPeerDaemon {
  constructor(options) {
    this.vaultConfigs = options.vaults ?? [];
    this.store = new VaultStore(options.dataDir);
    this.relays = options.relays?.length ? options.relays : DEFAULT_RELAYS;
    this.maxVaultBytes = options.maxVaultBytes ?? DEFAULT_MAX_VAULT_BYTES;
    this.logger = options.logger ?? console;
    this.createWebSocket =
      options.createWebSocket ?? ((url, protocols) => new WebSocket(url, protocols));
    this.serverId = `peer-${randomNonce().slice(0, 12)}`;
    this.rooms = new Map();
    this.closed = false;
  }

  async start() {
    for (const cfg of this.vaultConfigs) {
      await this.attachVaultRoom(cfg);
    }
  }

  async attachVaultRoom(cfg) {
    if (!SECRET_PATTERN.test(cfg.secret)) {
      throw new Error('Vault secret must be 24–128 URL-safe characters.');
    }
    const roomId = await deriveVaultRoomId(cfg.secret);
    if (this.rooms.has(roomId)) {
      return roomId;
    }
    const key = await deriveEnvelopeKey(cfg.secret);
    const topic = `${MQTT_TOPIC_PREFIX}${roomId}`;
    const seenMsgIds = new Set();
    const assembler = new ChunkAssembler(this.maxVaultBytes);

    const room = {
      roomId,
      role: cfg.role ?? 'personal',
      key,
      topic,
      seenMsgIds,
      assembler,
      connections: [],
      announcedOnce: false,
    };

    const publishEnvelope = async (envelope) => {
      if (this.closed) return;
      const stamped = envelope.msgId ? envelope : { ...envelope, msgId: randomNonce() };
      const cipher = await encryptEnvelope(stamped, room.key);
      for (const conn of room.connections) {
        conn.publish(cipher);
      }
    };

    const publishState = async () => {
      const current = this.store.get(roomId);
      await publishEnvelope({
        version: 1,
        type: 'vault-state',
        fromId: this.serverId,
        serverId: this.serverId,
        rev: current.rev,
        stateHash: current.stateHash,
        updatedAt: current.updatedAt,
        hasBlob: current.blob !== null,
      });
    };

    const streamCurrentBlob = async (toId, requestId) => {
      const current = this.store.get(roomId);
      if (!current.blob) {
        await publishState();
        return;
      }
      const transferId = randomNonce();
      const total = Math.max(1, Math.ceil(current.blob.length / CHUNK_CHARS));
      const meta = {
        ...(requestId ? { requestId } : {}),
        rev: current.rev,
        stateHash: current.stateHash,
        updatedAt: current.updatedAt,
      };
      for (let index = 0; index < total; index++) {
        if (this.closed) return;
        const start = index * CHUNK_CHARS;
        await publishEnvelope({
          version: 1,
          type: 'vault-chunk',
          fromId: this.serverId,
          toId,
          transferId,
          kind: 'pull',
          index,
          total,
          data: current.blob.slice(start, start + CHUNK_CHARS),
          meta,
        });
        if (index + 1 < total) {
          await new Promise((resolve) => setTimeout(resolve, CHUNK_DELAY_MS));
        }
      }
    };

    const handlePayload = (rawCiphertext) => {
      if (this.closed) return;
      void decryptEnvelope(rawCiphertext, room.key).then(async (env) => {
        if (!env || env.fromId === this.serverId) return;
        if (env.msgId) {
          if (room.seenMsgIds.has(env.msgId)) return;
          room.seenMsgIds.add(env.msgId);
          if (room.seenMsgIds.size > SEEN_MSG_LIMIT) {
            const oldest = room.seenMsgIds.values().next().value;
            if (oldest) room.seenMsgIds.delete(oldest);
          }
        }

        if (env.type === 'vault-hello') {
          await publishState();
          return;
        }

        if (env.type === 'vault-pull-req' && env.toId === this.serverId) {
          await streamCurrentBlob(env.fromId, env.requestId);
          return;
        }

        if (
          env.type === 'vault-chunk' &&
          env.toId === this.serverId &&
          env.kind === 'push' &&
          room.role === 'personal'
        ) {
          const assembled = room.assembler.push(env);
          if (!assembled) return;
          if (assembled.error) {
            await publishEnvelope({
              version: 1,
              type: 'vault-error',
              fromId: this.serverId,
              toId: env.fromId,
              ...(env.meta?.requestId ? { requestId: env.meta.requestId } : {}),
              code: assembled.error,
              message:
                assembled.error === 'payload-too-large'
                  ? `Snapshot exceeds server limit (${this.maxVaultBytes} bytes).`
                  : 'Malformed chunked snapshot.',
            });
            return;
          }

          const current = this.store.get(roomId);
          const baseRev = assembled.meta?.baseRev;
          const nextHash = assembled.meta?.stateHash ?? '';
          const requestId = assembled.meta?.requestId ?? randomNonce();

          if (typeof baseRev !== 'number' || baseRev !== current.rev) {
            await publishEnvelope({
              version: 1,
              type: 'vault-push-conflict',
              fromId: this.serverId,
              toId: env.fromId,
              requestId,
              rev: current.rev,
              stateHash: current.stateHash,
              updatedAt: current.updatedAt,
            });
            await streamCurrentBlob(env.fromId, requestId);
            return;
          }

          const saved = this.store.put(roomId, {
            rev: current.rev + 1,
            stateHash: nextHash,
            blob: assembled.data,
            updatedAt: Date.now(),
          });

          this.logger.info(
            `[sync-peer] Vault ${roomId.slice(0, 8)} updated to rev ${saved.rev} (${assembled.data.length} chars)`,
          );

          await publishEnvelope({
            version: 1,
            type: 'vault-push-ack',
            fromId: this.serverId,
            toId: env.fromId,
            requestId,
            rev: saved.rev,
            stateHash: saved.stateHash,
            updatedAt: saved.updatedAt,
          });
          await publishState();
        }
      });
    };

    const onRelayReady = () => {
      if (!room.announcedOnce) {
        room.announcedOnce = true;
      }
      void publishState();
    };

    for (const relayUrl of this.relays) {
      const conn = new MqttBrokerConnection(
        relayUrl,
        topic,
        handlePayload,
        onRelayReady,
        this.logger,
        this.createWebSocket,
      );
      room.connections.push(conn);
      conn.start();
    }

    this.rooms.set(roomId, room);
    const current = this.store.get(roomId);
    this.logger.info(
      `[sync-peer] Watching vault ${roomId.slice(0, 8)}… (role=${room.role}, rev=${current.rev})`,
    );
    return roomId;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const room of this.rooms.values()) {
      for (const conn of room.connections) {
        conn.close();
      }
    }
    this.rooms.clear();
  }
}

// --- CLI Entrypoint ---

function readSecretFromEnv() {
  const secretFile = (process.env.SHURLY_SECRET_FILE ?? '').trim();
  if (secretFile) {
    return fs.readFileSync(secretFile, 'utf8').trim();
  }
  return (process.env.SHURLY_SECRET ?? '').trim();
}

async function runCli() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 22 || typeof globalThis.WebSocket !== 'function') {
    console.error(
      `ShURLy sync-peer requires Node.js 22+ with native WebSocket support (detected ${process.version}).`,
    );
    process.exit(1);
  }

  const secret = readSecretFromEnv();
  if (!SECRET_PATTERN.test(secret)) {
    console.error(
      'Missing or invalid SHURLY_SECRET (or SHURLY_SECRET_FILE). Copy the 256-bit secret from ShURLy → Tools → Personal Sync Server.',
    );
    process.exit(1);
  }

  const dataDir = path.resolve(process.env.DATA_DIR ?? './data');
  const relays = (process.env.RELAYS ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  const parsedMax = Number(process.env.MAX_VAULT_BYTES ?? DEFAULT_MAX_VAULT_BYTES);
  const maxVaultBytes =
    Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : DEFAULT_MAX_VAULT_BYTES;

  const daemon = new SyncPeerDaemon({
    vaults: [{ secret, role: 'personal' }],
    dataDir,
    relays: relays.length > 0 ? relays : DEFAULT_RELAYS,
    maxVaultBytes,
  });

  const shutdown = (signal) => {
    console.log(`\n[sync-peer] Received ${signal}, shutting down cleanly...`);
    daemon.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await daemon.start();
  console.log(`[sync-peer] Ready. Vault data stored in ${dataDir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void runCli();
}

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MqttBrokerConnection } from './mqtt-client.mjs';
import {
  SECRET_PATTERN,
  decryptEnvelope,
  deriveEnvelopeKey,
  deriveVaultRoomId,
  encryptEnvelope,
  randomNonce,
} from './vault-crypto.mjs';
import { ChunkAssembler, DEFAULT_MAX_VAULT_BYTES, VaultStore } from './vault-store.mjs';

export { DEFAULT_MAX_VAULT_BYTES, VaultStore, deriveVaultRoomId };

const MQTT_TOPIC_PREFIX = 'shurly/v1/';
const CHUNK_CHARS = 8_000;
const CHUNK_DELAY_MS = 20;
const SEEN_MSG_LIMIT = 500;

export const DEFAULT_RELAYS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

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

    const room = {
      roomId,
      role: cfg.role ?? 'personal',
      key: await deriveEnvelopeKey(cfg.secret),
      topic: `${MQTT_TOPIC_PREFIX}${roomId}`,
      seenMsgIds: new Set(),
      assembler: new ChunkAssembler(this.maxVaultBytes),
      connections: [],
    };

    const handlePayload = (rawCiphertext) => {
      if (this.closed) return;
      this.processCiphertext(room, rawCiphertext).catch((err) => {
        this.logger.error(`[sync-peer] Failed to process message: ${err?.message ?? err}`);
      });
    };

    for (const relayUrl of this.relays) {
      const conn = new MqttBrokerConnection(
        relayUrl,
        room.topic,
        handlePayload,
        () => {
          this.publishState(room).catch((err) => {
            this.logger.error(`[sync-peer] Failed to publish vault state: ${err?.message ?? err}`);
          });
        },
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

  async publishEnvelope(room, envelope) {
    if (this.closed) return;
    const stamped = envelope.msgId ? envelope : { ...envelope, msgId: randomNonce() };
    const cipher = await encryptEnvelope(stamped, room.key);
    for (const conn of room.connections) {
      conn.publish(cipher);
    }
  }

  async publishState(room) {
    const current = this.store.get(room.roomId);
    await this.publishEnvelope(room, {
      version: 1,
      type: 'vault-state',
      fromId: this.serverId,
      serverId: this.serverId,
      rev: current.rev,
      stateHash: current.stateHash,
      updatedAt: current.updatedAt,
      hasBlob: current.blob !== null,
    });
  }

  async streamCurrentBlob(room, toId, requestId) {
    const current = this.store.get(room.roomId);
    if (!current.blob) {
      await this.publishState(room);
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
      await this.publishEnvelope(room, {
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
  }

  async processCiphertext(room, rawCiphertext) {
    const env = await decryptEnvelope(rawCiphertext, room.key);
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
      await this.publishState(room);
      return;
    }

    if (env.type === 'vault-pull-req' && env.toId === this.serverId) {
      await this.streamCurrentBlob(room, env.fromId, env.requestId);
      return;
    }

    if (
      env.type === 'vault-chunk' &&
      env.toId === this.serverId &&
      env.kind === 'push' &&
      room.role === 'personal'
    ) {
      await this.handlePushChunk(room, env);
    }
  }

  async handlePushChunk(room, env) {
    const assembled = room.assembler.push(env);
    if (!assembled) return;
    if (assembled.error) {
      await this.publishEnvelope(room, {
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

    const current = this.store.get(room.roomId);
    const baseRev = assembled.meta?.baseRev;
    const nextHash = assembled.meta?.stateHash ?? '';
    const requestId = assembled.meta?.requestId ?? randomNonce();

    if (typeof baseRev !== 'number' || baseRev !== current.rev) {
      await this.publishEnvelope(room, {
        version: 1,
        type: 'vault-push-conflict',
        fromId: this.serverId,
        toId: env.fromId,
        requestId,
        rev: current.rev,
        stateHash: current.stateHash,
        updatedAt: current.updatedAt,
      });
      await this.streamCurrentBlob(room, env.fromId, requestId);
      return;
    }

    const saved = this.store.put(room.roomId, {
      rev: current.rev + 1,
      stateHash: nextHash,
      blob: assembled.data,
      updatedAt: Date.now(),
    });

    this.logger.info(
      `[sync-peer] Vault ${room.roomId.slice(0, 8)} updated to rev ${saved.rev} (${assembled.data.length} chars)`,
    );

    await this.publishEnvelope(room, {
      version: 1,
      type: 'vault-push-ack',
      fromId: this.serverId,
      toId: env.fromId,
      requestId,
      rev: saved.rev,
      stateHash: saved.stateHash,
      updatedAt: saved.updatedAt,
    });
    await this.publishState(room);
  }
}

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

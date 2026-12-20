import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MAX_VAULT_BYTES = 5 * 1024 * 1024;
export const MAX_VAULT_CHUNKS = 2_048;
const TRANSFER_TTL_MS = 30_000;

/**
 * Multi-vault crash-safe disk store keyed by roomId (ready for Phase 2 shared collections).
 * Uses atomic write-to-.tmp + fsync + rename with a .bak fallback copy.
 */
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

export class ChunkAssembler {
  constructor(
    maxBytes = DEFAULT_MAX_VAULT_BYTES,
    ttlMs = TRANSFER_TTL_MS,
    maxChunks = MAX_VAULT_CHUNKS,
  ) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.maxChunks = maxChunks;
    this.transfers = new Map();
  }

  push(chunk, now = Date.now()) {
    this.evictStale(now);
    if (
      !chunk ||
      typeof chunk.transferId !== 'string' ||
      !chunk.transferId ||
      (chunk.kind !== 'pull' && chunk.kind !== 'push') ||
      !Number.isInteger(chunk.total) ||
      chunk.total < 1 ||
      chunk.total > this.maxChunks ||
      !Number.isInteger(chunk.index) ||
      chunk.index < 0 ||
      chunk.index >= chunk.total ||
      typeof chunk.data !== 'string'
    ) {
      return { error: 'inconsistent-chunk' };
    }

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

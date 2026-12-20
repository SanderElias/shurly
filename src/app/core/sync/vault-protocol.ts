export const VAULT_CHUNK_CHARS = 8_000;
export const VAULT_CHUNK_DELAY_MS = 20;
export const DEFAULT_MAX_VAULT_BYTES = 5 * 1024 * 1024;
export const MAX_VAULT_CHUNKS = 2_048;
export const VAULT_TRANSFER_TTL_MS = 30_000;

export interface VaultChunkMeta {
  readonly requestId?: string;
  readonly rev?: number;
  readonly baseRev?: number;
  readonly stateHash?: string;
  readonly updatedAt?: number;
}

export type VaultEnvelope =
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'vault-hello';
      readonly fromId: string;
      readonly deviceId: string;
      readonly stateHash: string;
      readonly knownRev: number;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'vault-state';
      readonly fromId: string;
      readonly serverId: string;
      readonly rev: number;
      readonly stateHash: string;
      readonly updatedAt: number;
      readonly hasBlob: boolean;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'vault-pull-req';
      readonly fromId: string;
      readonly toId: string;
      readonly requestId: string;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'vault-push-ack';
      readonly fromId: string;
      readonly toId: string;
      readonly requestId: string;
      readonly rev: number;
      readonly stateHash: string;
      readonly updatedAt: number;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'vault-push-conflict';
      readonly fromId: string;
      readonly toId: string;
      readonly requestId: string;
      readonly rev: number;
      readonly stateHash: string;
      readonly updatedAt: number;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'vault-error';
      readonly fromId: string;
      readonly toId: string;
      readonly requestId?: string;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'vault-chunk';
      readonly fromId: string;
      readonly toId: string;
      readonly transferId: string;
      readonly kind: 'pull' | 'push';
      readonly index: number;
      readonly total: number;
      readonly data: string;
      readonly meta?: VaultChunkMeta;
    };

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function sanitizeChunkMeta(raw: object): VaultChunkMeta {
  const m = raw as Record<string, unknown>;
  return {
    ...(typeof m['requestId'] === 'string' ? { requestId: m['requestId'] } : {}),
    ...(isNonNegativeInt(m['rev']) ? { rev: m['rev'] } : {}),
    ...(isNonNegativeInt(m['baseRev']) ? { baseRev: m['baseRev'] } : {}),
    ...(typeof m['stateHash'] === 'string' ? { stateHash: m['stateHash'] } : {}),
    ...(typeof m['updatedAt'] === 'number' ? { updatedAt: m['updatedAt'] } : {}),
  };
}

export function validateVaultEnvelope(raw: unknown): VaultEnvelope {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid vault envelope.');
  }
  const d = raw as Record<string, unknown>;
  if (d['version'] !== 1 || typeof d['fromId'] !== 'string' || !d['fromId']) {
    throw new Error('Invalid vault envelope header.');
  }
  const msgId = typeof d['msgId'] === 'string' && d['msgId'] ? d['msgId'] : undefined;
  const fromId = d['fromId'];
  const header = { version: 1 as const, ...(msgId ? { msgId } : {}), fromId };

  switch (d['type']) {
    case 'vault-hello':
      if (
        typeof d['deviceId'] === 'string' &&
        typeof d['stateHash'] === 'string' &&
        isNonNegativeInt(d['knownRev'])
      ) {
        return {
          ...header,
          type: 'vault-hello',
          deviceId: d['deviceId'],
          stateHash: d['stateHash'],
          knownRev: d['knownRev'],
        };
      }
      break;

    case 'vault-state':
      if (
        typeof d['serverId'] === 'string' &&
        isNonNegativeInt(d['rev']) &&
        typeof d['stateHash'] === 'string' &&
        typeof d['updatedAt'] === 'number' &&
        typeof d['hasBlob'] === 'boolean'
      ) {
        return {
          ...header,
          type: 'vault-state',
          serverId: d['serverId'],
          rev: d['rev'],
          stateHash: d['stateHash'],
          updatedAt: d['updatedAt'],
          hasBlob: d['hasBlob'],
        };
      }
      break;

    case 'vault-pull-req':
      if (
        typeof d['toId'] === 'string' &&
        d['toId'] &&
        typeof d['requestId'] === 'string' &&
        d['requestId']
      ) {
        return { ...header, type: 'vault-pull-req', toId: d['toId'], requestId: d['requestId'] };
      }
      break;

    case 'vault-push-ack':
    case 'vault-push-conflict':
      if (
        typeof d['toId'] === 'string' &&
        d['toId'] &&
        typeof d['requestId'] === 'string' &&
        d['requestId'] &&
        isNonNegativeInt(d['rev']) &&
        typeof d['stateHash'] === 'string' &&
        typeof d['updatedAt'] === 'number'
      ) {
        return {
          ...header,
          type: d['type'],
          toId: d['toId'],
          requestId: d['requestId'],
          rev: d['rev'],
          stateHash: d['stateHash'],
          updatedAt: d['updatedAt'],
        };
      }
      break;

    case 'vault-error':
      if (
        typeof d['toId'] === 'string' &&
        d['toId'] &&
        typeof d['code'] === 'string' &&
        typeof d['message'] === 'string'
      ) {
        return {
          ...header,
          type: 'vault-error',
          toId: d['toId'],
          ...(typeof d['requestId'] === 'string' && d['requestId']
            ? { requestId: d['requestId'] }
            : {}),
          code: d['code'],
          message: d['message'],
        };
      }
      break;

    case 'vault-chunk':
      if (
        typeof d['toId'] === 'string' &&
        d['toId'] &&
        typeof d['transferId'] === 'string' &&
        d['transferId'] &&
        (d['kind'] === 'pull' || d['kind'] === 'push') &&
        isNonNegativeInt(d['index']) &&
        typeof d['total'] === 'number' &&
        Number.isInteger(d['total']) &&
        d['total'] > 0 &&
        d['total'] <= MAX_VAULT_CHUNKS &&
        d['index'] < d['total'] &&
        typeof d['data'] === 'string'
      ) {
        const rawMeta = d['meta'];
        const meta =
          rawMeta && typeof rawMeta === 'object' ? sanitizeChunkMeta(rawMeta) : undefined;
        return {
          ...header,
          type: 'vault-chunk',
          toId: d['toId'],
          transferId: d['transferId'],
          kind: d['kind'],
          index: d['index'],
          total: d['total'],
          data: d['data'],
          ...(meta ? { meta } : {}),
        };
      }
      break;
  }

  throw new Error('Unsupported vault envelope.');
}

export function splitVaultChunks(blob: string, chunkSize = VAULT_CHUNK_CHARS): string[] {
  if (blob.length <= chunkSize) {
    return [blob];
  }
  const chunks: string[] = [];
  for (let offset = 0; offset < blob.length; offset += chunkSize) {
    chunks.push(blob.slice(offset, offset + chunkSize));
  }
  return chunks;
}

export interface CompletedVaultTransfer {
  readonly transferId: string;
  readonly fromId: string;
  readonly kind: 'pull' | 'push';
  readonly data: string;
  readonly meta: VaultChunkMeta;
}

interface PendingTransfer {
  readonly fromId: string;
  readonly kind: 'pull' | 'push';
  readonly total: number;
  readonly parts: (string | undefined)[];
  received: number;
  byteLength: number;
  meta: VaultChunkMeta;
  updatedAt: number;
}

/**
 * Bounded, TTL-evicting reassembler for chunked vault transfers.
 * Safe against dropped QoS 0 chunks and oversized payloads.
 */
export class VaultChunkAssembler {
  private readonly transfers = new Map<string, PendingTransfer>();

  constructor(
    private readonly maxBytes = DEFAULT_MAX_VAULT_BYTES,
    private readonly ttlMs = VAULT_TRANSFER_TTL_MS,
    private readonly maxInflight = 16,
    private readonly maxChunks = MAX_VAULT_CHUNKS,
  ) {}

  push(
    chunk: Extract<VaultEnvelope, { type: 'vault-chunk' }>,
    now = Date.now(),
  ): CompletedVaultTransfer | null {
    this.evictStale(now);

    if (
      !Number.isInteger(chunk.total) ||
      chunk.total < 1 ||
      chunk.total > this.maxChunks ||
      !Number.isInteger(chunk.index) ||
      chunk.index < 0 ||
      chunk.index >= chunk.total
    ) {
      throw new Error('Vault transfer chunk count or index is out of bounds.');
    }

    const key = `${chunk.fromId}:${chunk.transferId}`;
    let entry = this.transfers.get(key);
    if (!entry) {
      if (this.transfers.size >= this.maxInflight) {
        const oldestKey = this.transfers.keys().next().value;
        if (oldestKey) {
          this.transfers.delete(oldestKey);
        }
      }
      entry = {
        fromId: chunk.fromId,
        kind: chunk.kind,
        total: chunk.total,
        parts: new Array<string | undefined>(chunk.total),
        received: 0,
        byteLength: 0,
        meta: chunk.meta ?? {},
        updatedAt: now,
      };
      this.transfers.set(key, entry);
    }

    if (entry.total !== chunk.total || entry.kind !== chunk.kind) {
      this.transfers.delete(key);
      throw new Error('Inconsistent vault chunk metadata.');
    }

    if (chunk.meta) {
      entry.meta = { ...entry.meta, ...chunk.meta };
    }
    entry.updatedAt = now;

    if (entry.parts[chunk.index] === undefined) {
      entry.byteLength += chunk.data.length;
      if (entry.byteLength > this.maxBytes) {
        this.transfers.delete(key);
        throw new Error('Vault transfer exceeds maximum allowed size.');
      }
      entry.parts[chunk.index] = chunk.data;
      entry.received++;
    }

    if (entry.received < entry.total) {
      return null;
    }

    this.transfers.delete(key);
    return {
      transferId: chunk.transferId,
      fromId: entry.fromId,
      kind: entry.kind,
      data: entry.parts.join(''),
      meta: entry.meta,
    };
  }

  evictStale(now = Date.now()): void {
    for (const [key, entry] of this.transfers.entries()) {
      if (now - entry.updatedAt > this.ttlMs) {
        this.transfers.delete(key);
      }
    }
  }

  clear(): void {
    this.transfers.clear();
  }
}

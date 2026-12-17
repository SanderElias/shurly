import { SyncSnapshot } from '../models/sync.model';
import { generateInviteSecret } from './relay-signaling';

const ENVELOPE_CIPHER_PREFIX = 'v1.';
const BLOB_RAW_PREFIX = 'vb1.';
const BLOB_GZIP_PREFIX = 'vg1.';
const VAULT_ROOM_HASH_DOMAIN = 'shurly:vault:room:v1:';
const VAULT_ENVELOPE_KEY_DOMAIN = 'shurly:vault:key:v1:';
const VAULT_BLOB_KEY_DOMAIN = 'shurly:vault:blob:v1:';

const SECRET_PATTERN = /^[A-Za-z0-9_-]{24,128}$/;

export const VAULT_CHUNK_CHARS = 8_000;
export const VAULT_CHUNK_DELAY_MS = 20;
export const DEFAULT_MAX_VAULT_BYTES = 5 * 1024 * 1024;
export const VAULT_TRANSFER_TTL_MS = 30_000;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + '='.repeat(padding));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function assertSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API requires HTTPS or localhost for encrypted live sync.');
  }
  return subtle;
}

export function randomVaultNonce(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function generateVaultSecret(): string {
  return generateInviteSecret();
}

export function isValidVaultSecret(raw: string): boolean {
  return SECRET_PATTERN.test(raw.trim());
}

export function isValidCustomRelayUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'wss:') {
      return Boolean(parsed.hostname);
    }
    if (
      parsed.protocol === 'ws:' &&
      (parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function buildLiveSyncPairingUrl(
  origin: string,
  secret: string,
  customRelayUrl = '',
): string {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const params = new URLSearchParams();
  params.set('live-sync', secret);
  if (customRelayUrl.trim()) {
    params.set('relay', customRelayUrl.trim());
  }
  return `${normalizedOrigin}/tools#${params.toString()}`;
}

export interface LiveSyncPairingInfo {
  readonly secret: string;
  readonly customRelayUrl: string;
}

export function extractLiveSyncPairingFromHash(hash: string): LiveSyncPairingInfo | null {
  const cleaned = hash.replace(/^#/, '').trim();
  if (!cleaned) {
    return null;
  }
  const params = new URLSearchParams(cleaned);
  const secret = (params.get('live-sync') ?? '').trim();
  if (!isValidVaultSecret(secret)) {
    return null;
  }
  const rawRelay = (params.get('relay') ?? '').trim();
  const customRelayUrl = rawRelay && isValidCustomRelayUrl(rawRelay) ? rawRelay : '';
  return { secret, customRelayUrl };
}

export function extractLiveSyncPairing(raw: string): LiveSyncPairingInfo | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (isValidVaultSecret(trimmed)) {
    return { secret: trimmed, customRelayUrl: '' };
  }
  const fromHash = extractLiveSyncPairingFromHash(trimmed);
  if (fromHash) {
    return fromHash;
  }
  try {
    const parsed = new URL(trimmed);
    return extractLiveSyncPairingFromHash(parsed.hash);
  } catch {
    const hashIdx = trimmed.indexOf('#');
    if (hashIdx >= 0) {
      return extractLiveSyncPairingFromHash(trimmed.slice(hashIdx));
    }
    return null;
  }
}

export async function deriveVaultRoomId(secret: string): Promise<string> {
  const subtle = assertSubtleCrypto();
  const data = new TextEncoder().encode(`${VAULT_ROOM_HASH_DOMAIN}${secret}`);
  const digest = await subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

async function deriveAesKey(secret: string, domain: string): Promise<CryptoKey> {
  const subtle = assertSubtleCrypto();
  const data = new TextEncoder().encode(`${domain}${secret}`);
  const keyMaterial = await subtle.digest('SHA-256', data);
  return subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function gzipBytes(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer> | null> {
  if (typeof CompressionStream === 'undefined') {
    return null;
  }
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    const compressed = await new Response(stream).arrayBuffer();
    return new Uint8Array(compressed);
  } catch {
    return null;
  }
}

async function gunzipBytes(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support gzip decompression for live sync.');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const decompressed = await new Response(stream).arrayBuffer();
  return new Uint8Array(decompressed);
}

/**
 * Compresses (when supported) and encrypts a personal SyncSnapshot into an opaque
 * blob string stored verbatim by the blind sync peer.
 */
export async function encodeVaultBlob(snapshot: SyncSnapshot, secret: string): Promise<string> {
  const subtle = assertSubtleCrypto();
  const jsonBytes = new TextEncoder().encode(JSON.stringify(snapshot));
  const rawBuffer = new Uint8Array(new ArrayBuffer(jsonBytes.byteLength));
  rawBuffer.set(jsonBytes);

  const compressed = await gzipBytes(rawBuffer);
  const useGzip = compressed !== null && compressed.byteLength < rawBuffer.byteLength;
  const payloadBytes = useGzip ? compressed : rawBuffer;
  const prefix = useGzip ? BLOB_GZIP_PREFIX : BLOB_RAW_PREFIX;

  const key = await deriveAesKey(secret, VAULT_BLOB_KEY_DOMAIN);
  const iv = new Uint8Array(new ArrayBuffer(12));
  globalThis.crypto.getRandomValues(iv);
  const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv }, key, payloadBytes);
  return `${prefix}${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

export async function decodeVaultBlob(blob: string, secret: string): Promise<SyncSnapshot> {
  const subtle = assertSubtleCrypto();
  let isGzip = false;
  let body = '';
  if (blob.startsWith(BLOB_GZIP_PREFIX)) {
    isGzip = true;
    body = blob.slice(BLOB_GZIP_PREFIX.length);
  } else if (blob.startsWith(BLOB_RAW_PREFIX)) {
    body = blob.slice(BLOB_RAW_PREFIX.length);
  } else {
    throw new Error('Encrypted vault snapshot has an unsupported format.');
  }

  const parts = body.split('.');
  if (parts.length !== 2) {
    throw new Error('Encrypted vault snapshot is truncated.');
  }

  let iv: Uint8Array<ArrayBuffer>;
  let ciphertext: Uint8Array<ArrayBuffer>;
  try {
    iv = base64UrlToBytes(parts[0]);
    ciphertext = base64UrlToBytes(parts[1]);
  } catch {
    throw new Error('Encrypted vault snapshot could not be decoded.');
  }

  const key = await deriveAesKey(secret, VAULT_BLOB_KEY_DOMAIN);
  let decrypted: ArrayBuffer;
  try {
    decrypted = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  } catch {
    throw new Error('Could not decrypt vault snapshot — verify both devices use the same secret.');
  }

  const decryptedBytes = new Uint8Array(decrypted);
  const plainBytes = isGzip ? await gunzipBytes(decryptedBytes) : decryptedBytes;

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(plainBytes));
  } catch {
    throw new Error('Decrypted vault snapshot is corrupted.');
  }

  if (!isValidPersonalSnapshot(parsed)) {
    throw new Error('Vault snapshot does not contain a valid personal library payload.');
  }
  return parsed;
}

function isValidPersonalSnapshot(raw: unknown): raw is SyncSnapshot {
  if (!raw || typeof raw !== 'object') {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  const scope = obj['scope'] as Record<string, unknown> | undefined;
  return (
    obj['version'] === 2 &&
    typeof obj['senderDeviceId'] === 'string' &&
    typeof obj['sentAt'] === 'number' &&
    Array.isArray(obj['bookmarks']) &&
    Array.isArray(obj['tags']) &&
    Boolean(scope && scope['kind'] === 'personal')
  );
}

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

export async function encryptVaultEnvelope(
  envelope: VaultEnvelope,
  secret: string,
): Promise<string> {
  const subtle = assertSubtleCrypto();
  const key = await deriveAesKey(secret, VAULT_ENVELOPE_KEY_DOMAIN);
  const iv = new Uint8Array(new ArrayBuffer(12));
  globalThis.crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(envelope));
  const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return `${ENVELOPE_CIPHER_PREFIX}${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptVaultEnvelope(
  ciphertext: string,
  secret: string,
): Promise<VaultEnvelope> {
  const subtle = assertSubtleCrypto();
  if (!ciphertext.startsWith(ENVELOPE_CIPHER_PREFIX)) {
    throw new Error('Invalid vault envelope format.');
  }
  const parts = ciphertext.slice(ENVELOPE_CIPHER_PREFIX.length).split('.');
  if (parts.length !== 2) {
    throw new Error('Truncated vault envelope.');
  }
  const iv = base64UrlToBytes(parts[0]);
  const data = base64UrlToBytes(parts[1]);
  const key = await deriveAesKey(secret, VAULT_ENVELOPE_KEY_DOMAIN);
  const decrypted = await subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
  const parsed = JSON.parse(new TextDecoder().decode(decrypted));
  return validateVaultEnvelope(parsed);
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

  switch (d['type']) {
    case 'vault-hello':
      if (
        typeof d['deviceId'] === 'string' &&
        typeof d['stateHash'] === 'string' &&
        typeof d['knownRev'] === 'number' &&
        Number.isInteger(d['knownRev']) &&
        d['knownRev'] >= 0
      ) {
        return {
          version: 1,
          ...(msgId ? { msgId } : {}),
          type: 'vault-hello',
          fromId,
          deviceId: d['deviceId'],
          stateHash: d['stateHash'],
          knownRev: d['knownRev'],
        };
      }
      break;

    case 'vault-state':
      if (
        typeof d['serverId'] === 'string' &&
        typeof d['rev'] === 'number' &&
        Number.isInteger(d['rev']) &&
        d['rev'] >= 0 &&
        typeof d['stateHash'] === 'string' &&
        typeof d['updatedAt'] === 'number' &&
        typeof d['hasBlob'] === 'boolean'
      ) {
        return {
          version: 1,
          ...(msgId ? { msgId } : {}),
          type: 'vault-state',
          fromId,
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
        return {
          version: 1,
          ...(msgId ? { msgId } : {}),
          type: 'vault-pull-req',
          fromId,
          toId: d['toId'],
          requestId: d['requestId'],
        };
      }
      break;

    case 'vault-push-ack':
    case 'vault-push-conflict':
      if (
        typeof d['toId'] === 'string' &&
        d['toId'] &&
        typeof d['requestId'] === 'string' &&
        d['requestId'] &&
        typeof d['rev'] === 'number' &&
        Number.isInteger(d['rev']) &&
        d['rev'] >= 0 &&
        typeof d['stateHash'] === 'string' &&
        typeof d['updatedAt'] === 'number'
      ) {
        return {
          version: 1,
          ...(msgId ? { msgId } : {}),
          type: d['type'],
          fromId,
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
          version: 1,
          ...(msgId ? { msgId } : {}),
          type: 'vault-error',
          fromId,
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
        typeof d['index'] === 'number' &&
        Number.isInteger(d['index']) &&
        typeof d['total'] === 'number' &&
        Number.isInteger(d['total']) &&
        d['total'] > 0 &&
        d['index'] >= 0 &&
        d['index'] < d['total'] &&
        typeof d['data'] === 'string'
      ) {
        const rawMeta = d['meta'];
        const meta: VaultChunkMeta | undefined =
          rawMeta && typeof rawMeta === 'object' ? sanitizeChunkMeta(rawMeta) : undefined;
        return {
          version: 1,
          ...(msgId ? { msgId } : {}),
          type: 'vault-chunk',
          fromId,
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

function sanitizeChunkMeta(raw: object): VaultChunkMeta {
  const m = raw as Record<string, unknown>;
  return {
    ...(typeof m['requestId'] === 'string' ? { requestId: m['requestId'] } : {}),
    ...(typeof m['rev'] === 'number' && Number.isInteger(m['rev']) ? { rev: m['rev'] } : {}),
    ...(typeof m['baseRev'] === 'number' && Number.isInteger(m['baseRev'])
      ? { baseRev: m['baseRev'] }
      : {}),
    ...(typeof m['stateHash'] === 'string' ? { stateHash: m['stateHash'] } : {}),
    ...(typeof m['updatedAt'] === 'number' ? { updatedAt: m['updatedAt'] } : {}),
  };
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
  ) {}

  push(
    chunk: Extract<VaultEnvelope, { type: 'vault-chunk' }>,
    now = Date.now(),
  ): CompletedVaultTransfer | null {
    this.evictStale(now);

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

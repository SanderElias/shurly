import { SyncSnapshot } from '../models/sync.model';
import { generateInviteSecret } from './relay-signaling';
import { VaultEnvelope, validateVaultEnvelope } from './vault-protocol';

const ENVELOPE_CIPHER_PREFIX = 'v1.';
const BLOB_RAW_PREFIX = 'vb1.';
const BLOB_GZIP_PREFIX = 'vg1.';
const VAULT_ROOM_HASH_DOMAIN = 'shurly:vault:room:v1:';
const VAULT_ENVELOPE_KEY_DOMAIN = 'shurly:vault:key:v1:';
const VAULT_BLOB_KEY_DOMAIN = 'shurly:vault:blob:v1:';

const SECRET_PATTERN = /^[A-Za-z0-9_-]{24,128}$/;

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

export async function deriveVaultRoomId(secret: string): Promise<string> {
  const subtle = assertSubtleCrypto();
  const data = new TextEncoder().encode(`${VAULT_ROOM_HASH_DOMAIN}${secret}`);
  const digest = await subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Compresses (when supported) and encrypts a personal SyncSnapshot into an opaque
 * blob string stored verbatim by your self-hosted sync peer without schema parsing.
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

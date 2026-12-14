import { InjectionToken } from '@angular/core';
import { SignalPayload, SyncScope } from '../models/sync.model';
import { MqttRelayAdapter } from './mqtt-relay';
import {
  DEFAULT_RELAY_ENDPOINTS,
  RelayAdapter,
  RelayEndpoint,
  RelayPool,
} from './relay-adapter';

const CIPHER_PREFIX = 'v1.';
const ROOM_HASH_DOMAIN = 'shurly:signal:room:v1:';
const KEY_HASH_DOMAIN = 'shurly:signal:key:v1:';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(encoded: string): Uint8Array {
  const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + '='.repeat(padding));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomNonce(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

function assertSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API requires HTTPS or localhost for encrypted sync links.');
  }
  return subtle;
}

function validateScope(raw: unknown): SyncScope {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Decrypted invite is missing a valid sync scope.');
  }
  const candidate = raw as Record<string, unknown>;
  if (candidate['kind'] === 'personal') {
    return { kind: 'personal' };
  }
  if (
    candidate['kind'] === 'collection' &&
    typeof candidate['collectionId'] === 'string' &&
    candidate['collectionId'].trim().length > 0
  ) {
    return {
      kind: 'collection',
      collectionId: candidate['collectionId'].trim(),
      ...(typeof candidate['collectionLabel'] === 'string' && candidate['collectionLabel'].trim()
        ? { collectionLabel: candidate['collectionLabel'].trim() }
        : {}),
      ...(typeof candidate['collectionDescription'] === 'string' &&
      candidate['collectionDescription'].trim()
        ? { collectionDescription: candidate['collectionDescription'].trim() }
        : {}),
    };
  }
  throw new Error('Decrypted invite has an unsupported sync scope.');
}

function validateSignalPayload(raw: unknown): SignalPayload {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Decrypted signal payload is invalid.');
  }
  const data = raw as Record<string, unknown>;
  if (data['version'] !== 1) {
    throw new Error('Unsupported sync invite version.');
  }
  if (data['kind'] !== 'offer' && data['kind'] !== 'answer') {
    throw new Error('Invalid sync signal kind.');
  }
  if (typeof data['sdp'] !== 'string' || !data['sdp'].trim()) {
    throw new Error('Decrypted invite is missing WebRTC session details.');
  }
  return {
    version: 1,
    kind: data['kind'],
    scope: validateScope(data['scope']),
    sdp: data['sdp'],
    ...(typeof data['senderDeviceId'] === 'string' && data['senderDeviceId'].trim()
      ? { senderDeviceId: data['senderDeviceId'].trim() }
      : {}),
  };
}

export type RelayEnvelope =
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'presence';
      readonly fromId: string;
      readonly deviceId: string;
      readonly stateHash: string;
      readonly scope?: SyncScope;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'leave';
      readonly fromId: string;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'offer';
      readonly fromId: string;
      readonly toId: string;
      readonly payload: SignalPayload;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'answer';
      readonly fromId: string;
      readonly toId: string;
      readonly payload: SignalPayload;
    }
  | {
      readonly version: 1;
      readonly msgId?: string;
      readonly type: 'relay-frame';
      readonly fromId: string;
      readonly toId: string;
      readonly frame: string;
    };

function validateRelayEnvelope(raw: unknown): RelayEnvelope {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid relay envelope.');
  }
  const data = raw as Record<string, unknown>;
  if (data['version'] !== 1 || typeof data['fromId'] !== 'string' || !data['fromId']) {
    throw new Error('Invalid relay envelope metadata.');
  }

  const msgId = typeof data['msgId'] === 'string' && data['msgId'] ? data['msgId'] : undefined;

  if (data['type'] === 'leave') {
    return { version: 1, ...(msgId ? { msgId } : {}), type: 'leave', fromId: data['fromId'] };
  }

  if (
    data['type'] === 'presence' &&
    typeof data['deviceId'] === 'string' &&
    typeof data['stateHash'] === 'string'
  ) {
    return {
      version: 1,
      ...(msgId ? { msgId } : {}),
      type: 'presence',
      fromId: data['fromId'],
      deviceId: data['deviceId'],
      stateHash: data['stateHash'],
      ...(data['scope'] ? { scope: validateScope(data['scope']) } : {}),
    };
  }

  if (
    (data['type'] === 'offer' || data['type'] === 'answer') &&
    typeof data['toId'] === 'string' &&
    data['toId']
  ) {
    return {
      version: 1,
      ...(msgId ? { msgId } : {}),
      type: data['type'],
      fromId: data['fromId'],
      toId: data['toId'],
      payload: validateSignalPayload(data['payload']),
    };
  }

  if (
    data['type'] === 'relay-frame' &&
    typeof data['toId'] === 'string' &&
    data['toId'] &&
    typeof data['frame'] === 'string' &&
    data['frame'].length > 0
  ) {
    return {
      version: 1,
      ...(msgId ? { msgId } : {}),
      type: 'relay-frame',
      fromId: data['fromId'],
      toId: data['toId'],
      frame: data['frame'],
    };
  }

  throw new Error('Unsupported relay envelope type.');
}

export function generateInviteSecret(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function buildInviteUrl(origin: string, secret: string): string {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  return `${normalizedOrigin}/sync#invite=${encodeURIComponent(secret)}`;
}

const INVITE_SECRET_PATTERN = /^[A-Za-z0-9_-]{24,128}$/;

export function extractInviteSecretFromHash(hash: string): string | null {
  const cleaned = hash.replace(/^#/, '').trim();
  if (!cleaned) {
    return null;
  }
  const params = new URLSearchParams(cleaned);
  const candidate = params.get('invite')?.trim() ?? '';
  if (!candidate || !INVITE_SECRET_PATTERN.test(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * Extracts a valid 256-bit invite secret from either:
 * - a full invite URL on any domain (e.g. https://shurly.selias.dev/sync#invite=...)
 * - a web+shurly://sync link
 * - a `#invite=...` fragment
 * - or a raw invite code pasted directly.
 */
export function extractInviteSecret(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  if (INVITE_SECRET_PATTERN.test(trimmed)) {
    return trimmed;
  }

  const fromHash = extractInviteSecretFromHash(trimmed);
  if (fromHash) {
    return fromHash;
  }

  try {
    const parsed = new URL(trimmed);
    const hashSecret = extractInviteSecretFromHash(parsed.hash);
    if (hashSecret) {
      return hashSecret;
    }

    const queryCandidate = (
      parsed.searchParams.get('invite') ??
      parsed.searchParams.get('code') ??
      ''
    ).trim();
    if (queryCandidate && INVITE_SECRET_PATTERN.test(queryCandidate)) {
      return queryCandidate;
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    const lastSegment = segments[segments.length - 1]?.trim() ?? '';
    if (lastSegment && INVITE_SECRET_PATTERN.test(lastSegment)) {
      return lastSegment;
    }
  } catch {
    // Not a valid URL; check for inline #invite= substring.
    const hashIndex = trimmed.indexOf('#');
    if (hashIndex >= 0) {
      return extractInviteSecretFromHash(trimmed.slice(hashIndex));
    }
  }

  return null;
}

export async function deriveRoomId(secret: string): Promise<string> {
  const subtle = assertSubtleCrypto();
  const data = new TextEncoder().encode(`${ROOM_HASH_DOMAIN}${secret}`);
  const digest = await subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const subtle = assertSubtleCrypto();
  const data = new TextEncoder().encode(`${KEY_HASH_DOMAIN}${secret}`);
  const keyMaterial = await subtle.digest('SHA-256', data);
  return subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptJsonWithSecret(value: unknown, secret: string): Promise<string> {
  const subtle = assertSubtleCrypto();
  const key = await deriveAesKey(secret);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const encrypted = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return `${CIPHER_PREFIX}${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptJsonWithSecret(ciphertext: string, secret: string): Promise<unknown> {
  const subtle = assertSubtleCrypto();
  if (!ciphertext.startsWith(CIPHER_PREFIX)) {
    throw new Error('Encrypted payload has an invalid format.');
  }
  const parts = ciphertext.slice(CIPHER_PREFIX.length).split('.');
  if (parts.length !== 2) {
    throw new Error('Encrypted payload is truncated.');
  }

  let iv: Uint8Array;
  let data: Uint8Array;
  try {
    iv = base64UrlToBytes(parts[0]);
    data = base64UrlToBytes(parts[1]);
  } catch {
    throw new Error('Encrypted payload could not be decoded.');
  }

  const key = await deriveAesKey(secret);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      data as BufferSource,
    );
  } catch {
    throw new Error('Could not decrypt invite — the invite link may be incomplete or invalid.');
  }

  try {
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error('Decrypted invite data is corrupted.');
  }
}

export async function encryptSignalPayload(
  payload: SignalPayload,
  secret: string,
): Promise<string> {
  return encryptJsonWithSecret(payload, secret);
}

export async function decryptSignalPayload(
  ciphertext: string,
  secret: string,
): Promise<SignalPayload> {
  const parsed = await decryptJsonWithSecret(ciphertext, secret);
  return validateSignalPayload(parsed);
}

export interface RelayRoomHandle {
  readonly sessionId: string;
  readonly secret: string;
  readonly roomId: string;
  readonly inviteUrl: string;
  readonly connectedRelayCount: number;
  publishEnvelope(envelope: RelayEnvelope): Promise<void>;
  close(): void;
}

export interface RelaySignalingClient {
  joinRoom(
    secret: string | null,
    onEnvelope: (envelope: RelayEnvelope) => void,
  ): Promise<RelayRoomHandle>;
}

/**
 * Stateless, zero-backend E2EE many-to-many room signaling client backed by
 * a multi-relay pool (currently custom zero-dep MQTT-over-WSS; ready for
 * WebTorrent WSS trackers via RelayAdapter).
 */
export class MultiRelaySignalingClient implements RelaySignalingClient {
  constructor(
    private readonly resolveOrigin: () => string = () =>
      globalThis.location?.origin || 'https://shurly.selias.dev',
    private readonly endpoints: readonly RelayEndpoint[] = DEFAULT_RELAY_ENDPOINTS,
    private readonly adapters: readonly RelayAdapter[] = [new MqttRelayAdapter()],
  ) {}

  async joinRoom(
    existingSecret: string | null,
    onEnvelope: (envelope: RelayEnvelope) => void,
  ): Promise<RelayRoomHandle> {
    const secret = existingSecret ?? generateInviteSecret();
    const roomId = await deriveRoomId(secret);
    const sessionId = randomNonce();
    const inviteUrl = buildInviteUrl(this.resolveOrigin(), secret);
    let closed = false;
    const seenMsgIds = new Set<string>();

    const pool = new RelayPool(this.endpoints, this.adapters, roomId, (rawCiphertext) => {
      if (closed) return;
      void this.tryDecryptEnvelope(rawCiphertext, secret, sessionId).then((env) => {
        if (closed || !env) return;
        if (env.msgId) {
          if (seenMsgIds.has(env.msgId)) {
            return;
          }
          seenMsgIds.add(env.msgId);
          if (seenMsgIds.size > 300) {
            const oldest = seenMsgIds.values().next().value;
            if (oldest) seenMsgIds.delete(oldest);
          }
        }
        onEnvelope(env);
      });
    });

    try {
      await pool.ready;
    } catch (err) {
      pool.close();
      throw err;
    }

    const publishEnvelope = async (envelope: RelayEnvelope): Promise<void> => {
      if (closed) return;
      const stamped: RelayEnvelope = envelope.msgId
        ? envelope
        : { ...envelope, msgId: randomNonce() };
      const cipher = await encryptJsonWithSecret(stamped, secret);
      pool.publish(cipher);
    };

    return {
      sessionId,
      secret,
      roomId,
      inviteUrl,
      get connectedRelayCount() {
        return pool.connectedUrls.length;
      },
      publishEnvelope,
      close: () => {
        if (closed) return;
        closed = true;
        // Best-effort encrypted leave notice before closing brokers.
        void encryptJsonWithSecret(
          { version: 1, type: 'leave', fromId: sessionId } satisfies RelayEnvelope,
          secret,
        )
          .then((cipher) => pool.publish(cipher))
          .catch(() => undefined)
          .finally(() => pool.close());
      },
    };
  }

  private async tryDecryptEnvelope(
    rawCiphertext: string,
    secret: string,
    mySessionId: string,
  ): Promise<RelayEnvelope | null> {
    try {
      const parsed = await decryptJsonWithSecret(rawCiphertext, secret);
      const envelope = validateRelayEnvelope(parsed);
      if (envelope.fromId === mySessionId) {
        return null;
      }
      return envelope;
    } catch {
      return null;
    }
  }
}

export const RELAY_SIGNALING_CLIENT = new InjectionToken<RelaySignalingClient>(
  'RELAY_SIGNALING_CLIENT',
  {
    providedIn: 'root',
    factory: () => new MultiRelaySignalingClient(),
  },
);

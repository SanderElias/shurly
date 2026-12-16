import { SignalPayload, SignalingTransport, SyncScope } from '../models/sync.model';

const CODE_PREFIX = 'shurly1:';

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

async function compressBytes(
  input: Uint8Array,
): Promise<{ compressed: boolean; data: Uint8Array }> {
  if (typeof CompressionStream === 'undefined') {
    return { compressed: false, data: input };
  }
  try {
    const stream = new Blob([input as BlobPart])
      .stream()
      .pipeThrough(new CompressionStream('deflate-raw'));
    const buffer = await new Response(stream).arrayBuffer();
    const compressed = new Uint8Array(buffer);
    if (compressed.byteLength < input.byteLength) {
      return { compressed: true, data: compressed };
    }
    return { compressed: false, data: input };
  } catch {
    return { compressed: false, data: input };
  }
}

async function decompressBytes(input: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser does not support decoding compressed sync codes.');
  }
  const stream = new Blob([input as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

function validateScope(raw: unknown): SyncScope {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Sync code is missing a valid sync scope.');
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
    const scope: SyncScope = {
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
    return scope;
  }
  throw new Error('Sync code has an unsupported sync scope.');
}

function validateSignalPayload(raw: unknown): SignalPayload {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid sync code format.');
  }
  const data = raw as Record<string, unknown>;
  if (data['version'] !== 1) {
    throw new Error('Unsupported sync code version.');
  }
  if (data['kind'] !== 'offer' && data['kind'] !== 'answer') {
    throw new Error('Invalid sync code kind.');
  }
  if (typeof data['sdp'] !== 'string' || !data['sdp'].trim()) {
    throw new Error('Sync code is missing WebRTC session data.');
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

export async function encodeSignalCode(payload: SignalPayload): Promise<string> {
  const json = JSON.stringify(payload);
  const utf8 = new TextEncoder().encode(json);
  const { compressed, data } = await compressBytes(utf8);
  const mode = compressed ? 'z' : 'p';
  return `${CODE_PREFIX}${mode}:${bytesToBase64Url(data)}`;
}

export async function decodeSignalCode(raw: string): Promise<SignalPayload> {
  const cleaned = raw.replace(/\s+/g, '').trim();
  if (!cleaned.startsWith(CODE_PREFIX)) {
    throw new Error('Not a valid ShURLy sync code (expected a code starting with "shurly1:").');
  }

  const body = cleaned.slice(CODE_PREFIX.length);
  const mode = body.slice(0, 2);
  if (mode !== 'z:' && mode !== 'p:') {
    throw new Error('Sync code appears corrupted or truncated.');
  }

  let bytes: Uint8Array;
  try {
    bytes = base64UrlToBytes(body.slice(2));
  } catch {
    throw new Error('Sync code could not be decoded — check that the full code was copied.');
  }

  let decodedBytes: Uint8Array;
  try {
    decodedBytes = mode === 'z:' ? await decompressBytes(bytes) : bytes;
  } catch {
    throw new Error('Sync code could not be decompressed — check that the full code was copied.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(decodedBytes));
  } catch {
    throw new Error('Sync code contains invalid data.');
  }

  return validateSignalPayload(parsed);
}

/**
 * Option A SignalingTransport: zero-server manual copy/paste (and QR-ready)
 * compressed SDP offer/answer exchange.
 */
export class ManualSignalingTransport implements SignalingTransport {
  readonly id = 'manual';
  readonly label = 'Manual code (Zero-server copy/paste)';

  async createOffer(scope: SyncScope, sdp: string, senderDeviceId?: string): Promise<string> {
    return encodeSignalCode({
      version: 1,
      kind: 'offer',
      scope,
      sdp,
      ...(senderDeviceId ? { senderDeviceId } : {}),
    });
  }

  async acceptOffer(encodedOffer: string): Promise<SignalPayload> {
    const payload = await decodeSignalCode(encodedOffer);
    if (payload.kind !== 'offer') {
      throw new Error(
        'That looks like a reply code instead of an invite code. Paste the host’s invite code here.',
      );
    }
    return payload;
  }

  async createAnswer(scope: SyncScope, sdp: string, senderDeviceId?: string): Promise<string> {
    return encodeSignalCode({
      version: 1,
      kind: 'answer',
      scope,
      sdp,
      ...(senderDeviceId ? { senderDeviceId } : {}),
    });
  }

  async acceptAnswer(encodedAnswer: string): Promise<SignalPayload> {
    const payload = await decodeSignalCode(encodedAnswer);
    if (payload.kind !== 'answer') {
      throw new Error(
        'That looks like an invite code instead of a reply code. Paste the peer’s reply code here.',
      );
    }
    return payload;
  }
}

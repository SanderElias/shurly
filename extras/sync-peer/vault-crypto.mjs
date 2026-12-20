const ENVELOPE_CIPHER_PREFIX = 'v1.';
const VAULT_ROOM_HASH_DOMAIN = 'shurly:vault:room:v1:';
const VAULT_ENVELOPE_KEY_DOMAIN = 'shurly:vault:key:v1:';

export const SECRET_PATTERN = /^[A-Za-z0-9_-]{24,128}$/;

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

export function randomNonce() {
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

export async function deriveEnvelopeKey(secret) {
  const keyMaterial = await globalThis.crypto.subtle.digest(
    'SHA-256',
    textEncoder.encode(`${VAULT_ENVELOPE_KEY_DOMAIN}${secret}`),
  );
  return globalThis.crypto.subtle.importKey('raw', keyMaterial, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function encryptEnvelope(envelope, key) {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const plaintext = textEncoder.encode(JSON.stringify(envelope));
  const encrypted = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  return `${ENVELOPE_CIPHER_PREFIX}${bytesToBase64Url(iv)}.${bytesToBase64Url(new Uint8Array(encrypted))}`;
}

export async function decryptEnvelope(ciphertext, key) {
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

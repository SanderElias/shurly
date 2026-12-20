import { isValidVaultSecret } from './vault-crypto';

export interface LiveSyncPairingInfo {
  readonly secret: string;
  readonly customRelayUrl: string;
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

/**
 * Safely wraps a value in POSIX single quotes so shell metacharacters
 * (such as `$`, `;`, `&`, backticks, or spaces) can never be interpreted.
 */
export function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildSyncPeerCommand(
  secret: string,
  customRelayUrl = '',
  options?: { readonly maskSecret?: boolean },
): string {
  const secretValue = options?.maskSecret ? `${secret.slice(0, 4)}…${secret.slice(-4)}` : secret;
  const parts = [`SHURLY_SECRET=${quotePosixShellArg(secretValue)}`];
  const relay = customRelayUrl.trim();
  if (relay) {
    parts.push(`RELAYS=${quotePosixShellArg(relay)}`);
  }
  parts.push('node extras/sync-peer/server.mjs');
  return parts.join(' ');
}

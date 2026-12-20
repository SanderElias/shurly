import { Service, computed, signal } from '@angular/core';
import { normalizeUrl } from './models/bookmark.model';
import { generateVaultSecret, isValidVaultSecret } from './sync/vault-crypto';
import { isValidCustomRelayUrl } from './sync/vault-pairing';

const TITLE_ENDPOINT_KEY = 'shurly.titleEndpointUrl';
const SHOW_PREVIEW_IMAGES_KEY = 'shurly.showPreviewImages';
const LIVE_SYNC_CONFIG_KEY = 'shurly.liveSyncConfig';

export const PERSONAL_SYNC_PROFILE_ID = 'personal';

/**
 * Versioned live-sync server profile model.
 * Phase 1 uses the single `'personal'` profile; Phase 2 can add multiple
 * `'hosted-collection'` / `'subscribed-collection'` profiles in the same list.
 */
export type LiveSyncProfileKind = 'personal';

export interface LiveSyncProfile {
  readonly id: string;
  readonly kind: LiveSyncProfileKind;
  readonly label: string;
  readonly enabled: boolean;
  readonly secret: string;
  readonly customRelayUrl: string;
}

interface StoredLiveSyncConfigV1 {
  readonly version: 1;
  readonly profiles: readonly LiveSyncProfile[];
}

export function isValidTitleEndpoint(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.startsWith('/')) {
    return /^\/[^\s]*$/.test(trimmed);
  }
  const candidate = trimmed.replace('{url}', 'https://example.com');
  return normalizeUrl(candidate) !== null;
}

export { isValidCustomRelayUrl, isValidVaultSecret };

@Service()
export class SettingsStore {
  private readonly _titleEndpointUrl = signal<string>(this.readStoredEndpoint());
  private readonly _showPreviewImages = signal<boolean>(this.readShowPreviewImages());
  private readonly _liveSyncProfiles = signal<readonly LiveSyncProfile[]>(
    this.readStoredLiveSyncProfiles(),
  );

  readonly titleEndpointUrl = this._titleEndpointUrl.asReadonly();
  readonly showPreviewImages = this._showPreviewImages.asReadonly();
  readonly liveSyncProfiles = this._liveSyncProfiles.asReadonly();
  readonly personalLiveSync = computed<LiveSyncProfile | null>(
    () =>
      this._liveSyncProfiles().find(
        (profile) => profile.kind === 'personal' && profile.id === PERSONAL_SYNC_PROFILE_ID,
      ) ?? null,
  );

  setShowPreviewImages(enabled: boolean): void {
    this._showPreviewImages.set(enabled);
    try {
      globalThis.localStorage?.setItem(SHOW_PREVIEW_IMAGES_KEY, enabled ? 'true' : 'false');
    } catch {
      // Ignore storage errors in restricted browsing contexts.
    }
  }

  setTitleEndpointUrl(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
      this._titleEndpointUrl.set('');
      this.writeStoredEndpoint('');
      return '';
    }

    if (!isValidTitleEndpoint(trimmed)) {
      throw new Error('Enter a valid http(s) URL or a relative path like /api/title.');
    }

    const toStore =
      trimmed.startsWith('/') || trimmed.includes('{url}')
        ? trimmed
        : (normalizeUrl(trimmed) ?? trimmed);

    this._titleEndpointUrl.set(toStore);
    this.writeStoredEndpoint(toStore);
    return toStore;
  }

  clearTitleEndpointUrl(): void {
    this._titleEndpointUrl.set('');
    this.writeStoredEndpoint('');
  }

  savePersonalLiveSync(input: {
    readonly enabled: boolean;
    readonly secret: string;
    readonly customRelayUrl?: string;
    readonly label?: string;
  }): LiveSyncProfile {
    const secret = input.secret.trim();
    if (!isValidVaultSecret(secret)) {
      throw new Error('Enter or generate a valid 24–128 character URL-safe sync secret.');
    }

    const customRelayUrl = (input.customRelayUrl ?? '').trim();
    if (!isValidCustomRelayUrl(customRelayUrl)) {
      throw new Error('Custom relay must be a valid wss:// URL (or ws://localhost for local dev).');
    }

    const profile: LiveSyncProfile = {
      id: PERSONAL_SYNC_PROFILE_ID,
      kind: 'personal',
      label: (input.label ?? '').trim() || 'Personal Sync Server',
      enabled: Boolean(input.enabled),
      secret,
      customRelayUrl,
    };

    const next = [
      ...this._liveSyncProfiles().filter((p) => p.id !== PERSONAL_SYNC_PROFILE_ID),
      profile,
    ];
    this._liveSyncProfiles.set(next);
    this.writeStoredLiveSyncProfiles(next);
    return profile;
  }

  setPersonalLiveSyncEnabled(enabled: boolean): LiveSyncProfile | null {
    const existing = this.personalLiveSync();
    if (!existing) {
      return null;
    }
    return this.savePersonalLiveSync({
      ...existing,
      enabled,
    });
  }

  rotatePersonalLiveSyncSecret(): LiveSyncProfile {
    const existing = this.personalLiveSync();
    const secret = generateVaultSecret();
    return this.savePersonalLiveSync({
      enabled: existing?.enabled ?? true,
      secret,
      customRelayUrl: existing?.customRelayUrl ?? '',
      label: existing?.label ?? 'Personal Sync Server',
    });
  }

  clearPersonalLiveSync(): void {
    const next = this._liveSyncProfiles().filter((p) => p.id !== PERSONAL_SYNC_PROFILE_ID);
    this._liveSyncProfiles.set(next);
    this.writeStoredLiveSyncProfiles(next);
  }

  private readStoredEndpoint(): string {
    try {
      return globalThis.localStorage?.getItem(TITLE_ENDPOINT_KEY) ?? '';
    } catch {
      return '';
    }
  }

  private readShowPreviewImages(): boolean {
    try {
      const stored = globalThis.localStorage?.getItem(SHOW_PREVIEW_IMAGES_KEY);
      if (stored === 'false') {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  private writeStoredEndpoint(value: string): void {
    try {
      if (value) {
        globalThis.localStorage?.setItem(TITLE_ENDPOINT_KEY, value);
      } else {
        globalThis.localStorage?.removeItem(TITLE_ENDPOINT_KEY);
      }
    } catch {
      // Ignore storage errors in restricted browsing contexts.
    }
  }

  private readStoredLiveSyncProfiles(): readonly LiveSyncProfile[] {
    try {
      const raw = globalThis.localStorage?.getItem(LIVE_SYNC_CONFIG_KEY);
      if (!raw) {
        return [];
      }
      const parsed = JSON.parse(raw) as Partial<StoredLiveSyncConfigV1>;
      if (parsed?.version !== 1 || !Array.isArray(parsed.profiles)) {
        return [];
      }
      return parsed.profiles
        .filter((item): item is LiveSyncProfile => {
          if (!item || typeof item !== 'object') return false;
          return (
            typeof item.id === 'string' &&
            item.id.length > 0 &&
            item.kind === 'personal' &&
            typeof item.secret === 'string' &&
            isValidVaultSecret(item.secret) &&
            typeof item.enabled === 'boolean' &&
            typeof item.customRelayUrl === 'string' &&
            isValidCustomRelayUrl(item.customRelayUrl)
          );
        })
        .map((item) => ({
          id: item.id,
          kind: item.kind,
          label:
            typeof item.label === 'string' && item.label.trim()
              ? item.label.trim()
              : 'Personal Sync Server',
          enabled: item.enabled,
          secret: item.secret.trim(),
          customRelayUrl: item.customRelayUrl.trim(),
        }));
    } catch {
      return [];
    }
  }

  private writeStoredLiveSyncProfiles(profiles: readonly LiveSyncProfile[]): void {
    try {
      if (profiles.length === 0) {
        globalThis.localStorage?.removeItem(LIVE_SYNC_CONFIG_KEY);
      } else {
        const payload: StoredLiveSyncConfigV1 = { version: 1, profiles };
        globalThis.localStorage?.setItem(LIVE_SYNC_CONFIG_KEY, JSON.stringify(payload));
      }
    } catch {
      // Ignore storage errors in restricted browsing contexts.
    }
  }
}

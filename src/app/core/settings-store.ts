import { Service, signal } from '@angular/core';
import { normalizeUrl } from './models/bookmark.model';

const TITLE_ENDPOINT_KEY = 'shurly.titleEndpointUrl';
const SHOW_PREVIEW_IMAGES_KEY = 'shurly.showPreviewImages';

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

@Service()
export class SettingsStore {
  private readonly _titleEndpointUrl = signal<string>(this.readStoredEndpoint());
  private readonly _showPreviewImages = signal<boolean>(this.readShowPreviewImages());

  readonly titleEndpointUrl = this._titleEndpointUrl.asReadonly();
  readonly showPreviewImages = this._showPreviewImages.asReadonly();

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
}

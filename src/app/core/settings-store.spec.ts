import { TestBed } from '@angular/core/testing';
import { SettingsStore } from './settings-store';

describe('SettingsStore', () => {
  let store: SettingsStore;

  beforeEach(() => {
    globalThis.localStorage?.clear();
    TestBed.configureTestingModule({});
    store = TestBed.inject(SettingsStore);
  });

  it('stores and clears a normalized title endpoint URL', () => {
    expect(store.titleEndpointUrl()).toBe('');

    const saved = store.setTitleEndpointUrl('http://localhost:8787/title');
    expect(saved).toBe('http://localhost:8787/title');
    expect(store.titleEndpointUrl()).toBe('http://localhost:8787/title');

    store.clearTitleEndpointUrl();
    expect(store.titleEndpointUrl()).toBe('');
  });

  it('preserves explicit {url} template placeholders and relative /api/title paths', () => {
    expect(store.setTitleEndpointUrl('https://meta.example.com/lookup?target={url}')).toBe(
      'https://meta.example.com/lookup?target={url}',
    );
    expect(store.setTitleEndpointUrl('/api/title')).toBe('/api/title');
  });

  it('rejects non-http(s) URLs', () => {
    expect(() => store.setTitleEndpointUrl('javascript:alert(1)')).toThrow();
  });

  it('saves, toggles, rotates, and clears Personal Live Sync profiles', () => {
    expect(store.personalLiveSync()).toBeNull();
    expect(store.liveSyncProfiles()).toEqual([]);

    const saved = store.savePersonalLiveSync({
      enabled: true,
      secret: 'abcdefghijklmnopqrstuvwxyz123456',
      customRelayUrl: 'wss://broker.example.com/mqtt',
    });

    expect(saved.enabled).toBe(true);
    expect(saved.customRelayUrl).toBe('wss://broker.example.com/mqtt');
    expect(store.personalLiveSync()).toEqual(saved);
    expect(store.liveSyncProfiles()).toHaveLength(1);

    const paused = store.setPersonalLiveSyncEnabled(false);
    expect(paused?.enabled).toBe(false);

    const rotated = store.rotatePersonalLiveSyncSecret();
    expect(rotated.secret).not.toBe(saved.secret);
    expect(rotated.secret.length).toBeGreaterThanOrEqual(24);

    store.clearPersonalLiveSync();
    expect(store.personalLiveSync()).toBeNull();
    expect(store.liveSyncProfiles()).toEqual([]);
  });

  it('rejects invalid sync secrets and non-wss custom relays', () => {
    expect(() => store.savePersonalLiveSync({ enabled: true, secret: 'too-short' })).toThrow();
    expect(() =>
      store.savePersonalLiveSync({
        enabled: true,
        secret: 'abcdefghijklmnopqrstuvwxyz123456',
        customRelayUrl: 'http://192.168.1.10:8083/mqtt',
      }),
    ).toThrow();
  });

  it('defaults showPreviewImages to true and persists toggle changes', () => {
    expect(store.showPreviewImages()).toBe(true);
    store.setShowPreviewImages(false);
    expect(store.showPreviewImages()).toBe(false);
    expect(globalThis.localStorage?.getItem('shurly.showPreviewImages')).toBe('false');

    store.setShowPreviewImages(true);
    expect(store.showPreviewImages()).toBe(true);
    expect(globalThis.localStorage?.getItem('shurly.showPreviewImages')).toBe('true');
  });
});

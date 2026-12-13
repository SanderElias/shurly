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
});

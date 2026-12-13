import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { deriveTitleFromUrl } from './models/bookmark.model';
import {
  PageTitleFetcher,
  buildTitleEndpointRequestUrl,
  extractTitleFromHtml,
} from './page-title-fetcher';
import { SettingsStore } from './settings-store';

describe('PageTitleFetcher', () => {
  let service: PageTitleFetcher;
  let settings: SettingsStore;

  beforeEach(() => {
    globalThis.localStorage?.clear();
    TestBed.configureTestingModule({});
    settings = TestBed.inject(SettingsStore);
    service = TestBed.inject(PageTitleFetcher);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('extracts title from HTML without executing scripts', () => {
    const html = `<!doctype html><html><head>
      <script>window.__ran = true;</script>
      <title>  Open Props   Styles  </title>
    </head><body></body></html>`;

    expect(extractTitleFromHtml(html)).toBe('Open Props Styles');
    expect((globalThis as Record<string, unknown>)['__ran']).toBeUndefined();
  });

  it('falls back to og:title when title tag is empty', () => {
    const html = `<html><head><title>   </title><meta property="og:title" content="ShURLy OG Title"></head></html>`;
    expect(extractTitleFromHtml(html)).toBe('ShURLy OG Title');
  });

  it('uses configured title endpoint first when set', async () => {
    settings.setTitleEndpointUrl('http://localhost:8787/title');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ title: 'Proxied Page Title' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const title = await service.fetchTitle('https://angular.dev/overview');
    expect(title).toBe('Proxied Page Title');
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost:8787/title?url=https%3A%2F%2Fangular.dev%2Foverview',
      expect.any(Object),
    );
  });

  it('builds endpoint URLs for both query param and {url} templates', () => {
    expect(
      buildTitleEndpointRequestUrl('https://meta.example.com/title', 'https://angular.dev/'),
    ).toBe('https://meta.example.com/title?url=https%3A%2F%2Fangular.dev%2F');

    expect(
      buildTitleEndpointRequestUrl(
        'https://meta.example.com/get?u={url}',
        'https://angular.dev/',
      ),
    ).toBe('https://meta.example.com/get?u=https%3A%2F%2Fangular.dev%2F');
  });

  it('fetches and parses HTML title directly when no endpoint is configured', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html><head><title>Angular Docs</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    );

    const title = await service.fetchTitle('https://angular.dev');
    expect(title).toBe('Angular Docs');
  });

  it('returns null gracefully when fetch fails due to CORS or network error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));

    const title = await service.fetchTitle('https://example.com');
    expect(title).toBeNull();
  });

  it('ignores non-HTML responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"hello": "world"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const title = await service.fetchTitle('https://example.com/data.json');
    expect(title).toBeNull();
  });

  it('derives readable titles from URL slugs and falls back to hostname for opaque IDs', () => {
    expect(deriveTitleFromUrl('https://angular.dev/guide/forms/signal-forms')).toBe(
      'Signal forms — angular.dev',
    );
    expect(deriveTitleFromUrl('https://www.example.com/blog/open_props_guide.html')).toBe(
      'Open props guide — example.com',
    );
    expect(deriveTitleFromUrl('https://youtu.be/dQw4w9WgXcQ')).toBe('youtu.be');
    expect(deriveTitleFromUrl('https://open-props.style/')).toBe('open-props.style');
  });
});

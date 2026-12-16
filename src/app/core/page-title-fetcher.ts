import { Service, inject } from '@angular/core';
import { normalizeUrl } from './models/bookmark.model';
import { SettingsStore } from './settings-store';

const MAX_HTML_BYTES = 65_536;

export interface PageMetadata {
  readonly title: string | null;
  readonly imageUrl: string | null;
  readonly iconUrl: string | null;
}

const EMPTY_METADATA: PageMetadata = {
  title: null,
  imageUrl: null,
  iconUrl: null,
};

function resolveHttpMediaUrl(raw: string | null | undefined, baseUrl?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function deriveFallbackIconUrl(rawUrl: string): string | null {
  const normalized = normalizeUrl(rawUrl);
  if (!normalized) {
    return null;
  }
  try {
    const parsed = new URL(normalized);
    return `${parsed.origin}/favicon.ico`;
  } catch {
    return null;
  }
}

/**
 * Extracts page title, Open Graph / Twitter preview image, and favicon URL from raw HTML
 * using browser-native DOMParser (inert parsing; never executes embedded scripts).
 */
export function extractMetadataFromHtml(html: string, baseUrl?: string): PageMetadata {
  if (!html.trim()) {
    return EMPTY_METADATA;
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const titleCandidates = [
    doc.querySelector('title')?.textContent,
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content'),
    doc.querySelector('meta[name="twitter:title"]')?.getAttribute('content'),
  ];
  let title: string | null = null;
  for (const raw of titleCandidates) {
    const cleaned = raw?.replace(/\s+/g, ' ').trim();
    if (cleaned) {
      title = cleaned;
      break;
    }
  }

  const imageCandidates = [
    doc.querySelector('meta[property="og:image:secure_url"]')?.getAttribute('content'),
    doc.querySelector('meta[property="og:image"]')?.getAttribute('content'),
    doc.querySelector('meta[name="twitter:image"]')?.getAttribute('content'),
    doc.querySelector('meta[name="twitter:image:src"]')?.getAttribute('content'),
  ];
  let imageUrl: string | null = null;
  for (const raw of imageCandidates) {
    const resolved = resolveHttpMediaUrl(raw, baseUrl);
    if (resolved) {
      imageUrl = resolved;
      break;
    }
  }

  const iconCandidates = [
    doc.querySelector('link[rel~="icon"]')?.getAttribute('href'),
    doc.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href'),
  ];
  let iconUrl: string | null = null;
  for (const raw of iconCandidates) {
    const resolved = resolveHttpMediaUrl(raw, baseUrl);
    if (resolved) {
      iconUrl = resolved;
      break;
    }
  }
  if (!iconUrl && baseUrl) {
    iconUrl = deriveFallbackIconUrl(baseUrl);
  }

  return { title, imageUrl, iconUrl };
}

/**
 * Extracts a page title from raw HTML using browser-native DOMParser.
 */
export function extractTitleFromHtml(html: string): string | null {
  return extractMetadataFromHtml(html).title;
}

export function buildTitleEndpointRequestUrl(
  endpointTemplate: string,
  targetUrl: string,
  baseOrigin = globalThis.location?.origin || 'http://localhost',
): string {
  const encoded = encodeURIComponent(targetUrl);
  if (endpointTemplate.includes('{url}')) {
    const replaced = endpointTemplate.replace('{url}', encoded);
    return replaced.startsWith('/') ? `${baseOrigin}${replaced}` : replaced;
  }
  const parsed = new URL(endpointTemplate, baseOrigin);
  parsed.searchParams.set('url', targetUrl);
  return parsed.href;
}

@Service()
export class PageTitleFetcher {
  private readonly settings = inject(SettingsStore);

  /**
   * Resolves page title, preview image (og:image / twitter:image), and favicon URL
   * without executing target JavaScript:
   * 1. If a self-hosted lookup endpoint is configured, queries it first.
   * 2. Otherwise falls back to a direct CORS HTML fetch (first 64 KB).
   */
  async fetchMetadata(rawUrl: string, timeoutMs = 3000): Promise<PageMetadata> {
    const url = normalizeUrl(rawUrl);
    if (!url || typeof globalThis.fetch !== 'function') {
      return EMPTY_METADATA;
    }

    const endpoint = this.settings.titleEndpointUrl();
    if (endpoint) {
      const viaEndpoint = await this.fetchViaEndpoint(endpoint, url, timeoutMs);
      if (viaEndpoint && (viaEndpoint.title || viaEndpoint.imageUrl || viaEndpoint.iconUrl)) {
        return viaEndpoint;
      }
    }

    return this.fetchDirectHtml(url, timeoutMs);
  }

  async fetchTitle(rawUrl: string, timeoutMs = 3000): Promise<string | null> {
    const meta = await this.fetchMetadata(rawUrl, timeoutMs);
    return meta.title;
  }

  async testEndpoint(endpointTemplate: string, timeoutMs = 4000): Promise<string | null> {
    const meta = await this.fetchViaEndpoint(endpointTemplate, 'https://example.com/', timeoutMs);
    return meta?.title ?? null;
  }

  private async fetchViaEndpoint(
    endpointTemplate: string,
    targetUrl: string,
    timeoutMs: number,
  ): Promise<PageMetadata | null> {
    let requestUrl: string;
    try {
      requestUrl = buildTitleEndpointRequestUrl(endpointTemplate, targetUrl);
    } catch {
      return null;
    }

    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await globalThis.fetch(requestUrl, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        signal: controller.signal,
        headers: {
          Accept: 'application/json, text/plain;q=0.9',
        },
      });

      if (!response.ok) {
        return null;
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        const data = (await response.json()) as {
          title?: unknown;
          image?: unknown;
          icon?: unknown;
        };
        const title =
          typeof data?.title === 'string' ? data.title.replace(/\s+/g, ' ').trim() || null : null;
        const imageUrl =
          typeof data?.image === 'string' ? resolveHttpMediaUrl(data.image, targetUrl) : null;
        const iconUrl =
          typeof data?.icon === 'string' ? resolveHttpMediaUrl(data.icon, targetUrl) : null;
        return { title, imageUrl, iconUrl };
      }

      const text = (await response.text()).replace(/\s+/g, ' ').trim();
      return text ? { title: text, imageUrl: null, iconUrl: null } : null;
    } catch {
      return null;
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  private async fetchDirectHtml(url: string, timeoutMs: number): Promise<PageMetadata> {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await globalThis.fetch(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
        },
      });

      if (!response.ok) {
        return EMPTY_METADATA;
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType && !/html|xml/i.test(contentType)) {
        return EMPTY_METADATA;
      }

      const html = await this.readHtmlPrefix(response);
      return extractMetadataFromHtml(html, response.url || url);
    } catch {
      return EMPTY_METADATA;
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  private async readHtmlPrefix(response: Response): Promise<string> {
    if (!response.body || typeof response.body.getReader !== 'function') {
      return (await response.text()).slice(0, MAX_HTML_BYTES);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let html = '';
    let totalBytes = 0;

    try {
      while (totalBytes < MAX_HTML_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) {
          break;
        }
        totalBytes += value.byteLength;
        html += decoder.decode(value, { stream: true });
        if (/<\/head>/i.test(html)) {
          break;
        }
      }
      html += decoder.decode();
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    return html;
  }
}

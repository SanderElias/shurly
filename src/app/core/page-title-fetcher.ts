import { Service, inject } from '@angular/core';
import { normalizeUrl } from './models/bookmark.model';
import { SettingsStore } from './settings-store';

const MAX_HTML_BYTES = 65_536;

/**
 * Extracts a page title from raw HTML using browser-native DOMParser.
 * DOMParser parses HTML inertly and never executes embedded scripts.
 */
export function extractTitleFromHtml(html: string): string | null {
  if (!html.trim()) {
    return null;
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const candidates = [
    doc.querySelector('title')?.textContent,
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content'),
    doc.querySelector('meta[name="twitter:title"]')?.getAttribute('content'),
  ];

  for (const raw of candidates) {
    const cleaned = raw?.replace(/\s+/g, ' ').trim();
    if (cleaned) {
      return cleaned;
    }
  }

  return null;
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
   * Resolves a page title without executing target JavaScript:
   * 1. If a self-hosted title lookup endpoint is configured, queries it first.
   * 2. Otherwise falls back to a direct CORS HTML fetch (first 64 KB).
   */
  async fetchTitle(rawUrl: string, timeoutMs = 3000): Promise<string | null> {
    const url = normalizeUrl(rawUrl);
    if (!url || typeof globalThis.fetch !== 'function') {
      return null;
    }

    const endpoint = this.settings.titleEndpointUrl();
    if (endpoint) {
      const viaEndpoint = await this.fetchViaEndpoint(endpoint, url, timeoutMs);
      if (viaEndpoint) {
        return viaEndpoint;
      }
    }

    return this.fetchDirectHtml(url, timeoutMs);
  }

  async testEndpoint(endpointTemplate: string, timeoutMs = 4000): Promise<string | null> {
    return this.fetchViaEndpoint(endpointTemplate, 'https://example.com/', timeoutMs);
  }

  private async fetchViaEndpoint(
    endpointTemplate: string,
    targetUrl: string,
    timeoutMs: number,
  ): Promise<string | null> {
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
        const data = (await response.json()) as { title?: unknown };
        if (typeof data?.title === 'string') {
          const cleaned = data.title.replace(/\s+/g, ' ').trim();
          return cleaned || null;
        }
        return null;
      }

      const text = (await response.text()).replace(/\s+/g, ' ').trim();
      return text || null;
    } catch {
      return null;
    } finally {
      globalThis.clearTimeout(timer);
    }
  }

  private async fetchDirectHtml(url: string, timeoutMs: number): Promise<string | null> {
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
        return null;
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (contentType && !/html|xml/i.test(contentType)) {
        return null;
      }

      const html = await this.readHtmlPrefix(response);
      return extractTitleFromHtml(html);
    } catch {
      return null;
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
        if (/<\/head>/i.test(html) || /<\/title>/i.test(html)) {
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

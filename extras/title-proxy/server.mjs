import http from 'node:http';

const PORT = Number(process.env.PORT ?? 8787);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN ?? '*';
const MAX_HTML_BYTES = 65_536;
const TIMEOUT_MS = 4000;

const PRIVATE_HOST_RE =
  /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\]|::1|.*\.local$)/i;

function decodeHtmlEntities(input) {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

function extractTitle(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    const cleaned = decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
  }

  const ogMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  if (ogMatch?.[1]) {
    const cleaned = decodeHtmlEntities(ogMatch[1]).replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
  }

  return null;
}

function resolveSafeMediaUrl(raw, baseUrl) {
  if (!raw) return null;
  const cleaned = decodeHtmlEntities(raw).trim();
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned, baseUrl);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      PRIVATE_HOST_RE.test(parsed.hostname)
    ) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function extractImage(html, baseUrl) {
  const patterns = [
    /<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/i,
    /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image(?::src)?["']/i,
  ];
  for (const re of patterns) {
    const match = html.match(re)?.[1];
    const resolved = resolveSafeMediaUrl(match, baseUrl);
    if (resolved) return resolved;
  }
  return null;
}

function extractIcon(html, baseUrl) {
  const links = html.match(/<link\b[^>]*>/gi) ?? [];
  let apple = null;
  for (const tag of links) {
    const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? '';
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] ?? '';
    if (!href) continue;
    const tokens = rel.split(/\s+/);
    if (tokens.includes('icon')) {
      const resolved = resolveSafeMediaUrl(href, baseUrl);
      if (resolved) return resolved;
    } else if (!apple && tokens.includes('apple-touch-icon')) {
      apple = resolveSafeMediaUrl(href, baseUrl);
    }
  }
  return apple ?? resolveSafeMediaUrl('/favicon.ico', baseUrl);
}

async function fetchPageMetadata(rawUrl) {
  const empty = { title: null, image: null, icon: null };
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    return empty;
  }

  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return empty;
  }
  if (PRIVATE_HOST_RE.test(target.hostname)) {
    return empty;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(target.href, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'ShURLyTitleFetcher/1.0 (+local)',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      },
    });

    if (!res.ok) return empty;
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType && !/html|xml/i.test(contentType)) return empty;

    const finalUrl = res.url || target.href;
    let html = '';
    const reader = res.body?.getReader();
    if (!reader) {
      html = (await res.text()).slice(0, MAX_HTML_BYTES);
    } else {
      const decoder = new TextDecoder();
      let bytes = 0;
      try {
        while (bytes < MAX_HTML_BYTES) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          bytes += value.byteLength;
          html += decoder.decode(value, { stream: true });
          if (/<\/head>/i.test(html)) break;
        }
        html += decoder.decode();
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }

    return {
      title: extractTitle(html),
      image: extractImage(html, finalUrl),
      icon: extractIcon(html, finalUrl),
    };
  } catch {
    return empty;
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  if (req.method !== 'GET' || reqUrl.pathname !== '/title') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Use GET /title?url=https://example.com' }));
    return;
  }

  const targetUrl = reqUrl.searchParams.get('url') ?? '';
  const metadata = await fetchPageMetadata(targetUrl);

  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=3600',
  });
  res.end(JSON.stringify(metadata));
});

server.listen(PORT, () => {
  console.log(`ShURLy title proxy listening on http://localhost:${PORT}/title`);
});

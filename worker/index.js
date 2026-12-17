const MAX_HTML_BYTES = 65_536;
const FETCH_TIMEOUT_MS = 4000;
const CACHE_TTL_SECONDS = 86_400; // 24 hours

const PRIVATE_HOST_RE =
  /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\]|::1|.*\.local$|.*\.internal$)/i;

function isLocalDevOrigin(origin) {
  return /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin);
}

function resolveAllowedOrigin(request, env) {
  const origin = request.headers.get('Origin');
  const reqOrigin = new URL(request.url).origin;

  const configured = (env?.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  if (!origin) {
    const fetchSite = request.headers.get('Sec-Fetch-Site');
    if (fetchSite === 'cross-site') {
      return null;
    }
    return reqOrigin;
  }

  if (origin === reqOrigin || isLocalDevOrigin(origin)) {
    return origin;
  }

  if (configured.includes(origin)) {
    return origin;
  }

  return null;
}

function buildCorsHeaders(allowedOrigin) {
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Accept',
    Vary: 'Origin',
  };
}

function decodeEntities(input) {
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
    const cleaned = decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
  }

  const ogMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
  if (ogMatch?.[1]) {
    const cleaned = decodeEntities(ogMatch[1]).replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
  }

  const twitterMatch =
    html.match(/<meta[^>]+name=["']twitter:title["'][^>]+content=["']([^"']+)["']/i) ??
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:title["']/i);
  if (twitterMatch?.[1]) {
    const cleaned = decodeEntities(twitterMatch[1]).replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
  }

  return null;
}

function resolveSafeMediaUrl(raw, baseUrl) {
  if (!raw) return null;
  const cleaned = decodeEntities(raw).trim();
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

function matchMetaContent(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(
    `<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i',
  );
  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["']`,
    'i',
  );
  return html.match(re1)?.[1] ?? html.match(re2)?.[1] ?? null;
}

function extractImage(html, baseUrl) {
  const candidates = [
    matchMetaContent(html, 'property', 'og:image:secure_url'),
    matchMetaContent(html, 'property', 'og:image'),
    matchMetaContent(html, 'name', 'twitter:image'),
    matchMetaContent(html, 'name', 'twitter:image:src'),
  ];
  for (const raw of candidates) {
    const resolved = resolveSafeMediaUrl(raw, baseUrl);
    if (resolved) return resolved;
  }
  return null;
}

function extractIcon(html, baseUrl) {
  const linkTags = html.match(/<link\b[^>]*>/gi) ?? [];
  let fallbackApple = null;
  for (const tag of linkTags) {
    const rel = tag.match(/\brel=["']([^"']+)["']/i)?.[1]?.toLowerCase() ?? '';
    const href = tag.match(/\bhref=["']([^"']+)["']/i)?.[1] ?? '';
    if (!href) continue;
    const tokens = rel.split(/\s+/);
    if (tokens.includes('icon')) {
      const resolved = resolveSafeMediaUrl(href, baseUrl);
      if (resolved) return resolved;
    } else if (!fallbackApple && tokens.includes('apple-touch-icon')) {
      fallbackApple = resolveSafeMediaUrl(href, baseUrl);
    }
  }
  if (fallbackApple) return fallbackApple;
  return resolveSafeMediaUrl('/favicon.ico', baseUrl);
}

async function readHtmlPrefix(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return (await response.text()).slice(0, MAX_HTML_BYTES);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let html = '';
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

  return html;
}

async function handleTitleLookup(request, env, ctx) {
  const allowedOrigin = resolveAllowedOrigin(request, env);
  if (!allowedOrigin) {
    return Response.json({ error: 'Origin not allowed' }, { status: 403 });
  }

  const cors = buildCorsHeaders(allowedOrigin);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: cors });
  }

  if (request.method !== 'GET') {
    return Response.json({ error: 'Method not allowed' }, { status: 405, headers: cors });
  }

  const reqUrl = new URL(request.url);
  const rawTarget = reqUrl.searchParams.get('url') ?? '';

  let target;
  try {
    target = new URL(rawTarget);
  } catch {
    return Response.json({ title: null }, { status: 400, headers: cors });
  }

  if (
    (target.protocol !== 'http:' && target.protocol !== 'https:') ||
    PRIVATE_HOST_RE.test(target.hostname)
  ) {
    return Response.json({ title: null }, { status: 400, headers: cors });
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(
    `${reqUrl.origin}/api/title?v=2&url=${encodeURIComponent(target.href)}`,
    { method: 'GET' },
  );

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const cachedHeaders = new Headers(cached.headers);
      for (const [key, value] of Object.entries(cors)) {
        cachedHeaders.set(key, value);
      }
      return new Response(cached.body, {
        status: cached.status,
        headers: cachedHeaders,
      });
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const upstream = await fetch(target.href, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'ShURLyTitleFetcher/1.0',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      },
    });

    if (!upstream.ok) {
      return Response.json({ title: null }, { headers: cors });
    }

    const contentType = upstream.headers.get('content-type') ?? '';
    if (contentType && !/html|xml/i.test(contentType)) {
      return Response.json({ title: null }, { headers: cors });
    }

    const html = await readHtmlPrefix(upstream);
    const finalUrl = upstream.url || target.href;
    const title = extractTitle(html);
    const image = extractImage(html, finalUrl);
    const icon = extractIcon(html, finalUrl);

    const response = Response.json(
      { title, image, icon },
      {
        headers: {
          ...cors,
          'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`,
        },
      },
    );

    if (cache && (title || image || icon)) {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }

    return response;
  } catch {
    return Response.json({ title: null, image: null, icon: null }, { headers: cors });
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/title') {
      return handleTitleLookup(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};

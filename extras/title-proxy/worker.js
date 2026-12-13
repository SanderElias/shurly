const MAX_HTML_BYTES = 65_536;
const PRIVATE_HOST_RE =
  /^(?:localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[::1\]|::1|.*\.local$)/i;

function decodeEntities(input) {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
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
  return null;
}

export default {
  async fetch(request, env) {
    const cors = {
      'Access-Control-Allow-Origin': env?.ALLOWED_ORIGIN ?? '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Accept',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const reqUrl = new URL(request.url);
    const rawTarget = reqUrl.searchParams.get('url') ?? '';
    let target;
    try {
      target = new URL(rawTarget);
    } catch {
      return Response.json({ title: null }, { headers: cors });
    }

    if (
      (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      PRIVATE_HOST_RE.test(target.hostname)
    ) {
      return Response.json({ title: null }, { headers: cors });
    }

    try {
      const upstream = await fetch(target.href, {
        redirect: 'follow',
        headers: { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1' },
      });
      if (!upstream.ok) {
        return Response.json({ title: null }, { headers: cors });
      }
      const html = (await upstream.text()).slice(0, MAX_HTML_BYTES);
      return Response.json(
        { title: extractTitle(html) },
        { headers: { ...cors, 'Cache-Control': 'public, max-age=3600' } },
      );
    } catch {
      return Response.json({ title: null }, { headers: cors });
    }
  },
};

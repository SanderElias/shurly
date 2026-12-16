# ShURLy Title Lookup Endpoint (Optional)

A tiny, zero-dependency service that fetches only the first 64 KB of a page's HTML (never executing JavaScript), extracts `<title>` or `og:title`, and returns `{ "title": "..." }` with CORS headers.

## Run locally with Node.js

```bash
node extras/title-proxy/server.mjs
```

Optional environment variables:

- `PORT` (default `8787`)
- `ALLOWED_ORIGIN` (default `*`, set to your domain in production e.g. `https://shurly.example.com`)

Then open ShURLy → **Tools & Import** → **Title Lookup Endpoint** and enter:

```text
http://localhost:8787/title
```

## Deploy as a Cloudflare Worker

Deploy `extras/title-proxy/worker.js` to Cloudflare Workers and point ShURLy's endpoint setting to `https://your-worker.your-domain.com/title`.

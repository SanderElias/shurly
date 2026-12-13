<p align="center">
  <img src="public/icons/icon.svg" alt="ShURLy logo" width="88" height="88" />
</p>

# ShURLy

**Live app:** [https://shurly.selias.dev](https://shurly.selias.dev)

**ShURLy** is a local-first, browser-native URL favorites manager. Save links, organize them with tags, group tags into named collections, and keep everything under your own control on your own device(s)—no accounts, no mandatory backend, and no cloud shutdowns.

Inspired by classic web bookmarking tools like **del.icio.us** (flat tags and shared curation) and **Pinboard** (speed and portable data), reimagined around modern browser capabilities and peer-to-peer sync.

---

## Features

- **Local-first storage**: Stored directly in your browser's `IndexedDB` and hydrated in memory with Angular Signals for instant search and filtering—works offline once installed.
- **Tags & Named Collections**: Organize links with flat tags. Create named **Collections** defined by a set of tags (matches every bookmark carrying *at least one* of those tags) with explicit read-only or collaborative sharing modes.
- **Multiple ways to save links**:
  - Manual quick-add with best-effort title lookup and smart URL-slug fallback
  - Drag-to-toolbar **Bookmarklet** (captures URL & page title directly from any page)
  - **Browser bookmarks HTML import** (Chrome, Firefox, Edge, Safari — folder hierarchies automatically become tags)
  - **Android PWA Share Target**: Install ShURLy on Android to share links straight from Android's native Share sheet
- **Portable JSON backup & merge**: Export and merge full library snapshots (including tombstones and per-device usage counters).
- **Optional Title Lookup Endpoint**: Built-in `/api/title` Cloudflare Worker (origin-locked, SSRF-protected, 64 KB cap, 24 h edge cache, zero remote JS execution) or self-hosted local Node server (`extras/title-proxy/server.mjs`).
- **Open Props base theme**: Built on `open-props` and `open-props/normalize` with automatic and manual Light / Dark / Auto theme switching.

---

## Tech Stack

- **Angular 22** (standalone, zoneless, Signals, Signal Forms, `@angular/service-worker`)
- **Open Props** (`open-props/style`, `open-props/normalize`, `open-props/buttons`, light/dark switch layers)
- **Native browser APIs**: `IndexedDB`, `DOMParser`, Web App Manifest `share_target`, and (upcoming) `WebRTC`
- **Vitest** for unit testing, **pnpm** for package management

---

## Local Development

Requires **Node.js 24+** (see `.nvmrc`) and **pnpm**.

```bash
pnpm install
pnpm start
```

Open `http://localhost:4200/`.

### Scripts

| Command | Description |
| --- | --- |
| `pnpm start` | Run the Angular dev server with HMR |
| `pnpm test -- --watch=false` | Run unit tests with Vitest |
| `pnpm run build` | Build production PWA bundle into `dist/shurly/browser` |
| `node extras/title-proxy/server.mjs` | Optional local zero-dependency title lookup proxy on `http://localhost:8787/title` |

---

## Deployment (Cloudflare Workers with Static Assets)

ShURLy is configured for **Cloudflare Workers with Static Assets** via `wrangler.toml` and `worker/index.js`:

- **Build command**: `pnpm run build`
- **Deploy command**: `npx wrangler deploy`
- Static files and SPA routes (`/`, `/sync`, `/tools`, `/about`, `/share-target`) are served straight from Cloudflare's edge (`not_found_handling = "single-page-application"`, `0` Worker invocations).
- `/api/title` runs `worker/index.js` (`run_worker_first = ["/api/*"]`) with origin locking, SSRF protection, a 64 KB HTML cap, and 24-hour edge caching.

---

## Roadmap

1. **Phase 1 (Live)**: Core local-first app, IndexedDB + Signals store, tags, named collections, bookmarklet, HTML import, JSON backup/merge, PWA + Android Share Target, optional title lookup endpoint.
2. **Phase 2 (Live — Option A)**: Zero-server peer-to-peer WebRTC sync (`/sync`) with deterministic merge (LWW + tombstones + per-device usage counters), strict Personal vs. Collection isolation, read-only / collaborative shared collections, creator-only tag-rule enforcement, and a pluggable `SignalingTransport` ready for QR codes & automatic encrypted relay discovery (Option B).
3. **Phase 2.5 (Next)**: Automatic encrypted relay signaling (`Option B`), Web Crypto cryptographic ownership signatures, and async snapshot link sharing (`Option C`).
4. **Phase 3 (Later)**: Usage insights (`usedByMe` vs. `usedByOthers`), optional cloud file backups, and a companion browser extension.

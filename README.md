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
- **Tags & Named Collections**: Organize links with flat tags. Promote any tag into a shareable **Collection** (`isCollection: true`) to curate views locally and opt-in per link when sharing peer-to-peer.
- **Multiple ways to save links**:
  - Manual quick-add with best-effort title lookup and smart URL-slug fallback
  - Drag-to-toolbar **Bookmarklet** (captures URL & page title directly from any page)
  - **`web+shurly://` Protocol Handler** (desktop automation from scripts, Markdown notes, launchers, or browsers)
  - **Browser bookmarks HTML import** (Chrome, Firefox, Edge, Safari — folder hierarchies automatically become tags)
  - **Android PWA Share Target**: Install ShURLy on Android to share links straight from Android's native Share sheet
- **Zero-backend P2P WebRTC Sync (`/sync`)**: Many-to-many burst sync over an encrypted multi-broker MQTT-over-WSS relay pool with QR codes (centered ShURLy logo), invite links, copyable room codes for cross-domain syncing, an unchecked-by-default Review checklist for shared collections, and an offline `shurly1:` manual fallback.
- **Portable JSON backup & merge**: Export and merge full library snapshots (including tombstones and per-device usage counters).
- **Optional Title Lookup Endpoint**: Built-in `/api/title` Cloudflare Worker (origin-locked, SSRF-protected, 64 KB cap, 24 h edge cache, zero remote JS execution) or self-hosted local Node server (`extras/title-proxy/server.mjs`).
- **Open Props base theme**: Built on `open-props` and `open-props/normalize` with automatic and manual Light / Dark / Auto theme switching.

---

## Tech Stack

- **Angular 22** (standalone, zoneless, Signals, Signal Forms, `@angular/service-worker`)
- **Open Props** (`open-props/style`, `open-props/normalize`, `open-props/buttons`, light/dark switch layers)
- **Native browser APIs**: `IndexedDB`, `DOMParser`, Web Crypto (`AES-256-GCM` / `SHA-256`), `WebRTC` (`RTCDataChannel`), Web App Manifest `share_target` & `protocol_handlers`
- **Vitest** for unit tests, **Playwright** (Chromium + Firefox) for 3-way P2P E2E tests, **pnpm** for package management

---

## Automation & `web+shurly://` Protocol Handler

ShURLy registers the `web+shurly://` custom URL protocol (via `protocol_handlers` in `manifest.webmanifest` for installed desktop PWAs, and a one-click **Register `web+shurly://` handler** button on `/tools` for desktop browsers such as Firefox and Chrome).

Because browsers require custom web protocols to start with `web+`, all links use `web+shurly://` and route to `/share-target?protocol=%s`.

### Supported `web+shurly://` URLs

| Action                      | Example                                                                                                            | What it does                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| **Save a link (full)**      | `web+shurly://add?url=https%3A%2F%2Fangular.dev&title=Angular&tags=angular,docs&notes=Great+guide&collection=Work` | Opens the Save dialog pre-filled with URL, title, notes, tags, and matching existing collections (case-insensitive) |
| **Save a link (shorthand)** | `web+shurly://https://angular.dev/overview`                                                                        | Opens the Save dialog pre-filled with the target URL                                                                |
| **Join a P2P sync room**    | `web+shurly://sync#invite=<room-code>` (or `?invite=<room-code>` / `web+shurly://sync/<room-code>`)                | Redirects straight into `/sync` and joins the encrypted P2P room                                                    |

> **Note:** `/share-target` also accepts the same query parameters directly over HTTPS (`https://shurly.selias.dev/share-target?url=...&title=...&tags=...&notes=...&collection=...`), which works everywhere—including mobile browsers, bookmarklets, and Apple Shortcuts on iOS.

### Query parameters for `web+shurly://add`

- `url` (or `u`): Target `http(s)` URL to save
- `title` (or `t`): Optional bookmark title
- `notes` (or `description` / `text`): Optional notes
- `tags`: Comma-separated list of tags (e.g. `tags=dev,css`)
- `collection` (or `collections`): Comma-separated names of existing collections to pre-select

### Try it (save the ShURLy About page)

Once you've registered the handler on `/tools` (or installed the desktop PWA), paste or open either URL in your browser address bar, terminal, or Markdown notes:

```text
web+shurly://add?url=https%3A%2F%2Fshurly.selias.dev%2Fabout&title=About%20ShURLy&tags=shurly,bookmarks
```

Shorthand form:

```text
web+shurly://https://shurly.selias.dev/about
```

Or try the equivalent HTTPS link directly (works on GitHub and mobile too, since GitHub strips non-HTTP link schemes):
[Save ShURLy About page to ShURLy](https://shurly.selias.dev/share-target?url=https%3A%2F%2Fshurly.selias.dev%2Fabout&title=About%20ShURLy&tags=shurly,bookmarks)

### Example: Quick shell helper (Linux / macOS)

```bash
# Open ShURLy with a URL and tags pre-filled (requires installed PWA or registered handler)
xdg-open "web+shurly://add?url=https%3A%2F%2Fshurly.selias.dev%2Fabout&title=About%20ShURLy&tags=shurly,bookmarks"
```

> **Platform note:** OS-level `web+` protocol handlers are supported on desktop Chromium (installed PWA) and desktop Firefox/Chrome (`navigator.registerProtocolHandler`). Mobile browsers (Android / iOS) do not allow web apps to register custom URL schemes—on Android use the native PWA Share Sheet, and on iOS use an Apple Shortcut opening `https://shurly.selias.dev/share-target?url=...`.

---

## Local Development

Requires **Node.js 24+** (see `.nvmrc`) and **pnpm**.

```bash
pnpm install
pnpm start
```

Open `http://localhost:4200/`.

### Scripts

| Command                              | Description                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------- |
| `pnpm start`                         | Run the Angular dev server with HMR                                                |
| `pnpm test -- --watch=false`         | Run unit tests with Vitest                                                         |
| `pnpm run test:e2e`                  | Run 3-way P2P Playwright E2E tests (Chromium + Firefox)                            |
| `pnpm run build`                     | Build production PWA bundle into `dist/shurly/browser`                             |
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
2. **Phase 2 (Live)**: Zero-backend many-to-many WebRTC burst sync (`/sync`) over a zero-dependency multi-broker MQTT-over-WSS relay pool with automatic E2EE relay fallback and Option A manual code fallback; mobile-first shell with bottom tab bar; private `usage_events` log + `personalDeviceIds`; URL & case-insensitive tag deduplication with per-field LWW and Tools duplicate merger.
3. **Phase 2.5 (Next)**: WebTorrent WSS tracker adapter alongside MQTT, custom relay settings, and further personal-sync refinements.
4. **Phase 3 (Later)**: Usage insights (`usedByMe` vs. `usedByOthers`), optional cloud file backups, and a companion browser extension.

---

## Contributing & Developer Docs

ShURLy follows a strict **no third parties** policy—zero runtime dependencies beyond Angular + Open Props, and zero trackers or data-storing third-party services.

- **[Architecture & Developer Guide](docs/ARCHITECTURE.md)** — system map, IndexedDB v4 schema, two-tier usage log, P2P sync protocols, and merge invariants
- **[Contributing Guide](CONTRIBUTING.md)** — core values, Angular 22 & Open Props conventions, mobile/WCAG AA rules, and PR checklist
- **[AGENTS.md](AGENTS.md)** & **[.github/copilot-instructions.md](.github/copilot-instructions.md)** — AI coding & GitHub Copilot PR review instructions

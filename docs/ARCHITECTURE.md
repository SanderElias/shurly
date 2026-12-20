# ShURLy Architecture & Developer Guide

This document explains how ShURLy is built, why key architectural choices were made, and which invariants must hold across all contributions.

---

## 1. Core Values & Non-Negotiable Rules

### The "No Third Parties" Rule

ShURLy is intentionally built on **web standards** and **minimal dependencies** so the app stays fast, auditable, private, and resilient against ecosystem churn:

1. **Runtime npm dependencies**: Only **Angular** (`@angular/*`, `rxjs`, `tslib`) and **Open Props** (`open-props`) are permitted in `package.json` `dependencies`.
   - Do **not** add runtime packages for state management, IndexedDB wrappers, QR generation, MQTT/WebSocket clients, WebRTC wrappers, crypto, HTML parsing, icon packs, or CSS utility frameworks.
   - Everything outside Angular + Open Props is implemented in pure TypeScript on top of native browser APIs (`IndexedDB`, `Web Crypto`, `WebRTC`, `WebSocket`, `DOMParser`, `SVG`, Web App Manifest).
   - Adding _any_ new runtime dependency requires explicit maintainer approval in a GitHub Issue before opening a PR.
2. **External services, trackers, & CDNs**:
   - **Zero** third-party analytics, telemetry, error trackers, ad scripts, external font CDNs, auth providers, or data-storing backends.
   - **One intentional transport exception**: P2P discovery & signaling uses public **STUN** servers and public **MQTT-over-WSS** brokers strictly as **blind, zero-knowledge encrypted relays**. Every message crossing a relay is encrypted end-to-end with `AES-256-GCM` using a secret kept solely in the URL `#fragment` (never sent to HTTP servers). An offline zero-relay manual code exchange (`shurly1:`) is always preserved as a fallback.

### Local-First & Privacy by Isolation

- Every user owns their bookmark library in their browser's `IndexedDB`. The app works offline once installed.
- **Personal Library Sync** (your own devices) is strictly isolated from **Shared Collection Sync** (sharing a single collection with other people). Unrelated bookmarks, private `usage_events` timestamps, and `personalDeviceIds` never leave a device during Shared Collection Sync.

---

## 2. Repository Map

```text
shurly/
├── src/
│   ├── index.html                        # PWA meta tags, viewport-fit=cover, theme-color
│   ├── styles.css                        # Open Props layers (style, normalize, buttons, light/dark)
│   ├── styles/theme.css                  # Shared tokens, primitives, mobile touch targets & bottom sheets
│   └── app/
│       ├── app.ts / app.html / app.css   # Shell: sticky top bar + responsive 5-tab mobile bottom bar
│       ├── app.routes.ts                 # Lazy-loaded standalone routes
│       ├── core/
│       │   ├── indexed-db.ts             # Native IndexedDB wrapper (DB_VERSION = 4) + memory fallback
│       │   ├── library-store.ts          # Central Signal-based store & persistence orchestration
│       │   ├── duplicate-finder.ts       # Pure duplicate URL & case-insensitive tag group finder
│       │   ├── v1-migration.ts           # Automatic v1 -> v2 schema & backup migration
│       │   ├── bookmark-importer.ts      # Native DOMParser Netscape bookmarks HTML importer
│       │   ├── page-title-fetcher.ts     # Best-effort title lookup + URL-slug fallback
│       │   ├── protocol-handler.ts       # web+shurly:// parser (add & sync invites)
│       │   ├── pwa-install.ts            # Platform detection & beforeinstallprompt handling
│       │   ├── settings-store.ts         # Local preferences (title lookup endpoint)
│       │   ├── theme-store.ts            # Auto / Light / Dark theme switching
│       │   ├── models/
│       │   │   ├── bookmark.model.ts     # Bookmark, UsageEvent, URL normalization, getUsageSummary
│       │   │   ├── tag.model.ts          # Tag (regular + isCollection=true), lookup normalization
│       │   │   ├── sync.model.ts         # SyncScope, SyncSnapshot, SyncReviewDiff contracts
│       │   │   └── library-backup.model.ts # v1 & v2 JSON backup formats
│       │   └── sync/
│       │       ├── sync-engine.ts        # Pure deterministic merge, dedup, state hash & review diff
│       │       ├── sync-session.ts       # Many-to-many burst mesh, WebRTC -> E2EE relay fallback
│       │       ├── personal-live-sync.ts # Optional foreground-only Personal Live Sync client (DestroyRef + CAS)
│       │       ├── tab-leader.ts         # Web Locks + BroadcastChannel multi-tab leadership & lifecycle helper
│       │       ├── vault-crypto.ts       # Domain-separated E2EE room/blob AES-256-GCM + gzip codec
│       │       ├── vault-pairing.ts      # #live-sync fragment pairing URL & custom relay validation
│       │       ├── vault-protocol.ts     # Vault wire envelope schemas, validation & TTL chunk reassembler
│       │       ├── peer-transport.ts     # Native RTCPeerConnection + chunked RTCDataChannel framing
│       │       ├── relay-signaling.ts    # AES-256-GCM room crypto, room ID derivation, envelope validation
│       │       ├── relay-adapter.ts      # Multi-broker RelayPool + deduplication
│       │       ├── mqtt-relay.ts         # Zero-dependency MQTT 3.1.1 over WSS + auto-reconnect
│       │       ├── manual-signaling.ts   # Zero-relay shurly1: offline offer/answer fallback
│       │       └── qr-code.ts            # Pure TypeScript QR Code SVG matrix generator
│       ├── shared/                       # Reusable UI components (qr-code, theme-toggle, live-sync-badge)
│       └── features/
│           ├── library/                  # Main bookmarks view, search-first mobile UX, editor modals
│           ├── tags/                     # Tag management page
│           ├── sync/                     # P2P Sync & Sharing room UI + 3-state review checklist
│           ├── tools/                    # Install PWA, bookmarklet, protocol handler, PersonalSyncCard & title config, import/backup, duplicate merger
│           ├── share-target/             # Android Share Target & web+shurly:// landing page
│           └── about/                    # Philosophy & prior art
├── worker/index.js                       # Cloudflare Worker for optional /api/title endpoint
├── extras/title-proxy/server.mjs         # Optional self-hosted Node.js title proxy
├── extras/sync-peer/                     # Optional zero-dep Node.js Personal Sync Peer daemon (server, mqtt-client, vault-crypto, vault-store)
├── e2e/                                  # Multi-browser P2P & Live Sync Playwright E2E tests (Chromium + Firefox) + in-memory MQTT broker
├── wrangler.toml                         # Cloudflare Workers with Static Assets config
└── ngsw-config.json                      # Angular Service Worker PWA caching config
```

---

## 3. Data Model & IndexedDB Schema (`shurly-db`, Version 4)

All state is persisted in IndexedDB via [indexed-db.ts](file:///home/sander/Documenten/oss/shurly/src/app/core/indexed-db.ts) (which automatically falls back to in-memory Maps in `jsdom` unit tests) and hydrated into Angular Signals inside [library-store.ts](file:///home/sander/Documenten/oss/shurly/src/app/core/library-store.ts).

### Object Stores

| Store          | Key Path                      | Purpose                                                                                                                                                                 |
| -------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bookmarks`    | `id`                          | Bookmarks with soft-delete tombstones (`deletedAt`), `tagIds`, `removedTagIds`, per-field timestamps (`fieldUpdatedAt`, `tagUpdatedAt`), and aggregate `usage` counters |
| `tags`         | `id`                          | Unified tags & collections (`isCollection: boolean`), personal labels/descriptions, soft-delete tombstones                                                              |
| `usage_events` | `id` (index: `by_bookmarkId`) | Append-only private click log `{ id, bookmarkId, deviceId, usedAt }`                                                                                                    |
| `meta`         | `key`                         | Local metadata: `deviceId` (UUID) and `personalDeviceIds` (`string[]` of all your synced personal devices)                                                              |

### Collections as First-Class Tags

A **Collection** is simply a `Tag` with `isCollection: true`.

- Bookmarks opt into a collection by carrying that tag's `id` in `bookmark.tagIds`.
- Every user keeps personal control over a tag's `label`, `description`, and `isCollection` flag locally.

### Two-Tier Usage Counting (Privacy-Preserving)

- **Personal clicks (`usedByMe`)**: Recorded as append-only rows in `usage_events` (`{ id, bookmarkId, deviceId, usedAt }`). During **Personal Sync**, `usage_events` are merged by set union on `id`, and `personalDeviceIds` are unioned so clicks across your laptop, phone, and desktop all roll up into `usedByMe`.
- **Other people's clicks (`usedByOthers`)**: During **Shared Collection Sync**, `usage_events` and `personalDeviceIds` are **never transmitted**. Only per-device aggregate grand totals in `bookmark.usage` (`Record<deviceId, number>`) are exchanged and merged via `Math.max` per `deviceId`. `usedByOthers` is the sum across all `deviceId`s not in `personalDeviceIds`.

---

## 4. P2P Sync Architecture

### Transport Layer (`src/app/core/sync/`)

1. **Room Secret & E2EE (`relay-signaling.ts`)**:
   - A 256-bit random invite secret stays strictly in the URL `#fragment` (`/sync#invite=<secret>`).
   - `roomId = SHA-256("shurly:signal:room:v1:" + secret)` (public MQTT topic: `shurly/v1/<roomId>`).
   - `aesKey = SHA-256("shurly:signal:key:v1:" + secret)` (imported as `AES-256-GCM`).
   - All envelopes (`presence`, `leave`, `offer`, `answer`, `relay-frame`) are encrypted client-side with a fresh 96-bit random IV per message.
2. **Multi-Broker MQTT-over-WSS Pool (`mqtt-relay.ts`, `relay-adapter.ts`)**:
   - Pure TypeScript MQTT 3.1.1 packet encoder/decoder over native `WebSocket` connected to multiple public brokers simultaneously with message-ID deduplication, 60s keepalive, exponential-backoff auto-reconnect, and `visibilitychange` foreground recovery.
3. **Many-to-Many Burst Mesh & Automatic Relay Fallback (`sync-session.ts`, `peer-transport.ts`)**:
   - Peers broadcast encrypted `presence` beacons containing a deterministic `stateHash`.
   - When hashes differ, the peer with the lexicographically higher `sessionId` initiates a short-lived WebRTC burst (`RTCPeerConnection` + chunked `RTCDataChannel`, non-trickle SDP with 2s ICE gather cap).
   - If direct WebRTC ICE fails or stalls (e.g. UniFi NAT hairpinning, 5G CGNAT, mDNS privacy), **either peer** automatically tears down the stuck ICE attempt and switches that burst to chunked, `AES-256-GCM`-encrypted `relay-frame` messages over the MQTT room.
   - Bursts close immediately after snapshot exchange + `sync-ack`.
4. **Offline Manual Fallback (`manual-signaling.ts`)**:
   - Zero-relay copy/paste `shurly1:` offer/answer exchange for air-gapped or fully relay-blocked environments.

### Merge Semantics (`sync-engine.ts`)

#### Shared Collection Sync (`scope.kind === 'collection'`)

Strictly scoped to bookmarks carrying `scope.collectionId` and their referenced tags, presented in an **unchecked-by-default Review checklist** (3-state selection: `Select additions & edits` → `Include removals` → `Select none`):

- **Bookmarks**:
  - Matched by `id` or normalized `url`.
  - If the URL already exists locally and is active: keep local `id`, `url`, and `title`; fill `description` **only when local description is empty**; add missing tags add-only (respecting `removedTagIds`, never removing local tags); merge aggregate `usage` via `Math.max` per `deviceId`.
  - If the URL exists locally as a soft-deleted tombstone (`deletedAt !== null`): **stay deleted** (never resurrect).
- **Tags**:
  - Matched by `id` or lowercase label (`normalizeTagLookupKey`).
  - Keep local label casing and local `isCollection` flag (**never promote** an existing regular tag to a collection).
  - Fill tag `description` **only when local description is empty**.
  - **Never remove tags** on sync (tag removal is personal).

#### Personal Library Sync (`scope.kind === 'personal'`)

Keeps all of your own devices converged to identical DB state:

- **Deterministic deduplication**: Independent creations of the same lowercase tag label or normalized URL collapse to the same canonical ID (oldest `createdAt`, tie-break smaller `id`) across both devices, rewriting bookmark `tagIds` and `usage_events.bookmarkId`.
- **Per-field & per-tag LWW**: `url`, `title`, and individual tag additions/removals (`tagUpdatedAt`) merge independently so editing a title on one device and tags on another preserves both edits.
- **Safe concurrent description merge (Option 2)**: Single-device edits fast-forward cleanly via `descriptionPrevHash`; true concurrent offline edits or URL collisions deterministically concatenate both notes separated by `\n\n---\n\n` so notes are never silently lost.
- **Usage & devices**: Unions `usage_events` by `id` and `personalDeviceIds`.

---

## 5. UI, Styling, Mobile & PWA Architecture

- **Angular 22**: Standalone components everywhere (no `NgModules`, no explicit `standalone: true` or `ChangeDetectionStrategy.OnPush` as both are defaults), zoneless change detection, Signals (`signal`, `computed`, `linkedSignal`, `input`, `output`, `model`), Signal Forms (`@angular/forms/signals`), `@Service()` singleton services, and `inject()`.
- **Open Props Styling**: Layered in [src/styles.css](file:///home/sander/Documenten/oss/shurly/src/styles.css) + [src/styles/theme.css](file:///home/sander/Documenten/oss/shurly/src/styles/theme.css). Component stylesheets stay under Angular's **4 kB** warning budget (`angular.json`).
- **Mobile-first ergonomics**:
  - Desktop (`> 720px`): Single-row sticky header with brand, nav links, `+ Add`, and theme toggle; two-column Library layout.
  - Mobile (`≤ 720px`): Slim `57px` top bar + fixed 5-tab bottom navigation bar (`Library`, `Tags`, `Sync`, `Tools`, `About`) with safe-area insets; search-first Library with horizontal scrollable collection pills and collapsible Filters panel; bottom-sheet modals with sticky action footers; touch targets sized for coarse pointers; zero horizontal overflow (`360px`+).
- **PWA & Automation**:
  - `manifest.webmanifest` configures `share_target` (Android Share sheet) and `protocol_handlers` (`web+shurly://`).
  - `ngsw-config.json` excludes `/api/**` from navigation fallback so the title endpoint always reaches the Worker.

---

## 6. Optional Title Lookup Endpoint (`worker/index.js`)

Deployed on **Cloudflare Workers with Static Assets** (`wrangler.toml`):

- Static SPA assets are served from the edge with `0` Worker invocations (`not_found_handling = "single-page-application"`).
- `/api/title?url=...` runs `worker/index.js` (`run_worker_first = ["/api/*"]`) with strict protections:
  - Origin allowlisting (same-origin, `localhost`/`127.0.0.1`, or `ALLOWED_ORIGINS` env var).
  - SSRF blocklist rejecting private/loopback/internal IP & host patterns.
  - 4s fetch timeout, 64 KB streaming HTML cap (stopping at `</title>` or `</head>`), zero JS execution, and 24-hour Cloudflare edge cache.

---

## 7. Testing & Verification

| Suite                       | Command                           | What it verifies                                                                                                                                                                                |
| --------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit tests (Vitest + jsdom) | `pnpm exec ng test --watch=false` | Sync engine merge/dedup/privacy rules, IndexedDB & LibraryStore, duplicate merger, MQTT packet codec & reconnect, QR encoder, protocol handler, HTML importer, v1 migration, and all components |
| Production PWA build        | `pnpm run build`                  | TypeScript strict mode, AOT compilation, service worker manifest, and bundle/CSS budgets (must exit with **0 warnings**)                                                                        |
| 3-way P2P E2E (Playwright)  | `pnpm run test:e2e`               | Real multi-browser-context 3-way Personal Sync and Shared Collection Sync over an in-memory MQTT broker (`e2e/mqtt-test-broker.ts`) in both **Chromium** and **Firefox**                        |

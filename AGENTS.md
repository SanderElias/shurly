# AGENTS.md — ShURLy Instructions for AI Coding Agents

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [CONTRIBUTING.md](CONTRIBUTING.md) before making non-trivial changes.

## Hard Rules (Never Violate)

1. **No Third Parties**:
   - **Dependencies**: Do **not** add any runtime package to `package.json` `dependencies` beyond `@angular/*`, `open-props`, `rxjs`, and `tslib`. Implement everything else using native browser APIs (`IndexedDB`, `Web Crypto`, `WebRTC`, `WebSocket`, `DOMParser`, inline SVG) and pure TypeScript.
   - **External services**: Never add analytics, telemetry, CDNs, external fonts, auth, or data-storing backends. Public STUN + MQTT-over-WSS relays are strictly blind, zero-knowledge `AES-256-GCM` transports with a zero-relay manual fallback.
2. **Privacy Isolation**:
   - Shared Collection Sync (`scope.kind === 'collection'`) must **only** transmit bookmarks carrying `scope.collectionId` and their referenced tags, plus aggregate per-device `usage` totals.
   - **Never** send `usageEvents` timestamps or `personalDeviceIds` in Shared Collection snapshots.
3. **Sync Invariants** (`src/app/core/sync/sync-engine.ts`):
   - **Shared Collection Sync**: Match bookmarks by `id` or normalized `url` (keep local `id`/`url`/`title`, fill `description` only when local is empty, add tags add-only respecting `removedTagIds`, keep locally deleted bookmarks deleted). Match tags by `id` or lowercase label (`normalizeTagLookupKey`), preserve local label casing and `isCollection` (never promote), fill tag `description` only when empty, and never remove tags on sync.
   - **Personal Sync**: Deterministic canonical ID dedup on lowercase tag label and normalized URL (rewriting `tagIds` and `usageEvents.bookmarkId`), per-field & per-tag LWW (`fieldUpdatedAt`, `tagUpdatedAt`), Option 2 safe description merge (fast-forward via `descriptionPrevHash`, concatenate with `\n\n---\n\n` only on true concurrent edits), plus `usageEvents` and `personalDeviceIds` union.
4. **Angular 22 & Styling Conventions**:
   - Standalone components only; omit `standalone: true` and `changeDetection: ChangeDetectionStrategy.OnPush` (both are defaults).
   - Use Signals (`signal`, `computed`, `linkedSignal`, `input`, `output`, `model`), Signal Forms (`@angular/forms/signals`), `@Service()`, `inject()`, native control flow (`@if`, `@for`, `@switch`, `@let`), `host` object (no `@HostBinding`/`@HostListener`), and `class`/`style` bindings (no `ngClass`/`ngStyle`/`CommonModule`).
   - Use **Open Props** tokens; keep every component stylesheet under **4 kB** (`ng build` must produce **0 warnings**).
5. **Mobile-First & Accessibility**:
   - All views and dialogs must work cleanly on phones (`360px`+ width, `0px` horizontal overflow, touch-friendly targets, bottom tab bar clearance, WCAG AA contrast & ARIA).

## Required Verification Before Finishing

- Formatting: `pnpm run format:check` (fix with `pnpm run format`)
- Unit tests: `CI=true pnpm exec ng test --watch=false`
- Production build (0 warnings): `CI=true pnpm run build`
- 3-way P2P E2E (when touching sync, store, routing, or shell): `CI=true pnpm run test:e2e`

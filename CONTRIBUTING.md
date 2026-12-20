# Contributing to ShURLy

Thank you for your interest in contributing to **ShURLy**! Before opening a pull request, please read this guide and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) so your changes align with ShURLy's principles.

---

## Core Values (Please Read First)

### 1. Strict "No Third Parties" Policy

ShURLy is designed to be lightweight, transparent, and self-contained on native web standards:

- **Zero extra runtime npm dependencies**: `package.json` `dependencies` must stay strictly limited to **Angular** (`@angular/*`, `rxjs`, `tslib`) and **Open Props** (`open-props`).
  - Do **not** add libraries for IndexedDB, QR codes, MQTT/WebSockets, WebRTC, cryptography, icons, state management, or CSS frameworks.
  - Prefer native browser APIs (`IndexedDB`, `Web Crypto`, `WebRTC`, `WebSocket`, `DOMParser`, inline SVG, CSS Grid/Flexbox + Open Props tokens).
  - If you believe a new dependency is genuinely unavoidable, **open an issue and get maintainer approval first**—unapproved dependency additions will be rejected.
- **Zero third-party services, trackers, or CDNs**:
  - Never add analytics, telemetry, crash reporters, third-party fonts/scripts, auth providers, or data-storing backends.
  - **Only intentional transport exception**: Public STUN servers and public MQTT-over-WSS brokers used strictly as **blind, zero-knowledge `AES-256-GCM` relays** (room keys remain in the URL `#fragment`, and the zero-relay manual fallback must always keep working).

### 2. Local-First & Privacy by Isolation

- Every feature must work **locally in the browser** and offline once installed.
- **Shared Collection Sync** must never expose unrelated bookmarks, private `usage_events` timestamps, or `personalDeviceIds`.
- Personal tag names, descriptions, `isCollection` flags, and tag removals are owned by each user locally—never silently overwritten by peers.

### 3. Mobile-First & Accessible (WCAG AA)

- ShURLy is a PWA used heavily on phones as well as desktops.
- Every UI change must work cleanly down to **`360px` viewport width** with **zero horizontal overflow**, touch-friendly tap targets, dark & light mode support, keyboard navigation, and WCAG AA contrast / ARIA semantics.

---

## Development Setup

Requires **Node.js 24+** (see `.nvmrc`) and **pnpm**.

```bash
pnpm install
pnpm start
```

Open `http://localhost:4200/`.

### Verification Commands (Run Before Opening a PR)

```bash
# 1. Check formatting (run `pnpm run format` to auto-fix)
pnpm run format:check

# 2. Unit tests (Vitest)
CI=true pnpm exec ng test --watch=false

# 3. Production PWA build (must pass with 0 warnings, including 4 kB component CSS budgets)
CI=true pnpm run build

# 4. 3-way P2P E2E tests (Playwright — Chromium & Firefox)
CI=true pnpm run test:e2e
```

---

## Coding Conventions

### TypeScript & Angular 22

- Strict TypeScript (`tsconfig.json`); avoid `any` (use `unknown` and narrow explicitly).
- **Standalone components only** (no `NgModules`).
- Do **not** write `standalone: true` or `changeDetection: ChangeDetectionStrategy.OnPush`—both are defaults in Angular 22.
- Use `inject()` instead of constructor injection, and `@Service()` for new root singletons.
- Use **Signals** (`signal`, `computed`, `linkedSignal`, `input`, `output`, `model`) and native template control flow (`@if`, `@for`, `@switch`, `@let`).
- Prefer **Signal Forms** (`@angular/forms/signals`) for new forms.
- Use `class` and `style` bindings instead of `ngClass` / `ngStyle`; do not import `CommonModule`.
- Put host bindings/listeners in the decorator `host` object rather than `@HostBinding` / `@HostListener`.
- Lazy-load feature routes in [src/app/app.routes.ts](src/app/app.routes.ts).

### Code Style & Architecture Guidelines

ShURLy follows the [code-guidish](https://samples.selias.dev/blog/code-guidish) principles:

- **No `ALL_CAPS` identifiers (hard rule)**: Never mint `ALL_CAPS` variable or constant names—not even for `const` values (this intentionally overrides the Angular Style Guide). External/handed-down names (env vars, protocol strings, platform tokens) are only accepted at the boundary where required.
- **Naming**: Follow the modern [Angular Style Guide](https://angular.dev/style-guide), preferring file-name classification suffixes (`*.component.ts`, `*.service.ts`, `*.model.ts`) while keeping class names clean and functional without redundant suffixes (`BookmarkCard`, `LibraryStore`).
- **Comments & TSDoc**: Explain the _why_, not the _what_. Use TSDoc on public APIs for contracts, invariants, and side effects—skip boilerplate `@param`/`@returns` tags that merely repeat TypeScript types. Link issues or 3rd-party bug reports for workarounds.
- **Smell triggers, not rigid targets**: Treat production functions >15–25 lines, production files >~150 lines, and >4 indentation levels (including nested functions/classes) as signals to check responsibilities—not ceilings to game by fragmenting cohesive logic. Size triggers do not apply to test/spec files (or schemas, though schemas >~125 lines suggest a data-modeling smell).
- **Composition & small APIs**: Prefer composition over inheritance and aim for 3–5 combined inputs/outputs/parameters. Cohesive domain/value objects are great; avoid grab-bag `config`/`params` objects. For UI components, 6–7 inputs/outputs on a genuine, stable leaf widget is fine; when likely to grow past that, switch to compound components (`ng-content` / composable directives).

### Styling & Budgets

- Style with **Open Props** tokens and shared primitives in [src/styles/theme.css](src/styles/theme.css).
- Keep every component stylesheet under Angular's **4 kB** budget (`angular.json`); promote reusable patterns to `src/styles/theme.css` instead of duplicating them across features.
- Remember mobile viewport rules: keep the bottom tab bar unobstructed, avoid fixed-width elements that cause horizontal overflow, and ensure inputs stay `>= 16px` to prevent iOS Safari focus zoom.

### Sync & Storage Changes

- Keep merge/deduplication logic pure and deterministic in [src/app/core/sync/sync-engine.ts](src/app/core/sync/sync-engine.ts) with unit tests in `sync-engine.spec.ts`.
- Any IndexedDB schema change in [src/app/core/indexed-db.ts](src/app/core/indexed-db.ts) must bump `DB_VERSION`, upgrade cleanly in `onupgradeneeded` without losing user data, and update the in-memory fallback used by unit tests.
- Keep JSON backup export/import backward-compatible with older backup snapshots.

---

## Pull Request Process

1. For larger features or architectural changes, open an issue first to align on design.
2. Keep PRs focused, include unit tests (and E2E tests for sync/UX flows where relevant), and verify `ng test --watch=false` and `ng build` pass with **0 warnings**.
3. Fill out the PR template checklist honestly—especially confirming no third-party runtime dependencies or trackers were added, mobile layout was checked, and privacy isolation is preserved.

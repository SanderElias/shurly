# GitHub Copilot Instructions for ShURLy

You are reviewing or contributing to **ShURLy**, a local-first, browser-native URL favorites manager built with **Angular 22**, **Open Props**, and **native browser APIs**. Read `docs/ARCHITECTURE.md` and `CONTRIBUTING.md` for full system context.

---

## What NOT to Flag (Handled by CI & Angular 22 Defaults)

Do **not** waste review comments on things CI already enforces deterministically or on outdated Angular assumptions:

- **Do not check syntax, compilation, TypeScript types, missing imports, Prettier formatting, or test execution**: GitHub Actions (`verify` + `e2e`) already runs `check:deps`, `format:check`, strict TypeScript / Angular AOT `ng build`, Vitest unit tests, and Playwright E2E tests on every PR. Do not attempt to run tests or claim code "won't compile".
- **Do not flag Angular 22 syntax or defaults**: This repo runs **Angular 22** (`@angular/core ^22.2.0`).
  - **NEVER** ask to add `standalone: true` (default since Angular 19/20; explicitly omitted here).
  - **NEVER** ask to add `changeDetection: ChangeDetectionStrategy.OnPush` (default in Angular 22; explicitly omitted here).
  - **NEVER** flag `@Service()`, Signal Forms (`@angular/forms/signals`, `form()`, `submit()`, `[formField]`), `linkedSignal()`, `input()`/`output()`/`model()`, or native control flow (`@if`, `@for`, `@switch`, `@let`) as invalid or non-compiling.
- **Focus your review strictly on high-value human/architectural judgment**: the "No Third Parties" spirit (e.g. external trackers/CDNs/SDKs), privacy isolation in Shared Collection Sync, subtle sync/merge/dedup edge cases, security (XSS/SSRF/crypto), mobile ergonomics (`360px`+), accessibility (WCAG AA), and IndexedDB migration safety.

---

## Core Values & Strict Enforcement Rules

### 1. Strict "No Third Parties" Rule (HIGHEST PRIORITY)

Always flag PRs that violate this rule:

- **Runtime npm dependencies (`package.json` → `dependencies`)**: ONLY **Angular** (`@angular/*`, `rxjs`, `tslib`) and **Open Props** (`open-props`) are allowed.
  - Flag **any** new runtime library (e.g., IndexedDB wrappers, QR libraries, MQTT/WebSocket clients, WebRTC wrappers, crypto libraries, state libraries, icon packages, CSS frameworks) as a blocking concern unless the PR explicitly links to a maintainer-approved issue.
  - Prefer native browser APIs (`IndexedDB`, `Web Crypto`, `WebRTC`, `WebSocket`, `DOMParser`, inline SVG) and pure TypeScript.
- **External runtime services, trackers, & CDNs**:
  - Flag **any** analytics, telemetry, error tracking, third-party CDN scripts/fonts/styles, external auth, or data-storing backends.
  - **Intentional transport exception (do NOT false-flag)**: Public STUN servers and public MQTT-over-WSS relays in `src/app/core/sync/` are permitted strictly as **blind, zero-knowledge relays** carrying only `AES-256-GCM` ciphertext whose key stays in the URL `#fragment`, alongside the zero-relay `shurly1:` manual fallback. Flag any change that sends plaintext user data, room secrets over HTTP/query strings, or breaks the manual fallback.

### 2. Local-First & Privacy Isolation

- Every feature must work locally in the browser and offline once installed.
- **Shared Collection Sync (`scope.kind === 'collection'`)**:
  - Must NEVER include bookmarks that do not carry `scope.collectionId`.
  - Must NEVER include private `usageEvents` timestamps or `personalDeviceIds`—only aggregate per-device counts in `bookmark.usage` (merged via `Math.max` per `deviceId`).
  - Incoming shared changes must go through the unchecked-by-default Review checklist before mutating local state.
- **Deduplication & Ownership Invariants**:
  - Shared Collection Sync: match bookmarks by `id` or normalized `url`; if URL already exists locally, preserve local `id`/`url`/`title`, fill `description` only when local is empty, add tags add-only (respecting `removedTagIds`), and keep locally deleted URLs deleted. Match tags by `id` or lowercase label (`normalizeTagLookupKey`), preserve local casing & `isCollection` (never promote regular tags), fill tag `description` only when empty, and never remove tags on sync.
  - Personal Sync (`scope.kind === 'personal'`): deterministic canonical ID dedup for lowercase tags & normalized URLs (rewriting `tagIds` and `usageEvents.bookmarkId`), per-field & per-tag LWW (`fieldUpdatedAt`, `tagUpdatedAt`), safe Option 2 concurrent description merge (fast-forward via `descriptionPrevHash`, `\n\n---\n\n` concatenation only on true concurrent edits), and union of `usageEvents` + `personalDeviceIds`.

### 3. Security & Input Validation

- Bookmark URLs must be validated to `http:` or `https:` only (`normalizeUrl`)—never allow `javascript:` or `data:` links in saved bookmarks.
- Avoid `innerHTML` / `bypassSecurityTrustHtml` (only the bookmarklet in `tools.ts` uses `bypassSecurityTrustUrl` for its static `javascript:` bookmarklet href).
- In `worker/index.js` (`/api/title`), preserve origin allowlisting, SSRF private-host blocking, 4s timeout, 64 KB HTML read cap, and zero remote JS execution.

### 4. Angular 22, TypeScript & Styling Standards

- Strict TypeScript; flag any new `any` type (prefer `unknown` with narrowing).
- **No `ALL_CAPS` identifiers (hard rule)**: Flag newly minted `ALL_CAPS` variable or constant names—not even for `const` values (this intentionally overrides the Angular Style Guide). Do **not** flag external/handed-down names required at boundaries (env vars, protocol strings like `'AES-GCM'`, or framework tokens).
- **Standalone components only** (no `NgModules`).
- Do **not** set `standalone: true` or `changeDetection: ChangeDetectionStrategy.OnPush` explicitly (both are Angular 22 defaults).
- Prefer Signals (`signal`, `computed`, `linkedSignal`, `input`, `output`, `model`), Signal Forms (`@angular/forms/signals`), `@Service()`, `inject()`, native template control flow (`@if`, `@for`, `@switch`, `@let`), `host` metadata (no `@HostBinding`/`@HostListener`), and direct `class`/`style` bindings (no `ngClass`/`ngStyle`/`CommonModule`).
- **Naming**: Follow the modern [Angular Style Guide](https://angular.dev/style-guide), preferring file-name classification suffixes (`*.component.ts`, `*.service.ts`, `*.model.ts`) while keeping class names clean and functional without redundant suffixes (`BookmarkCard`, `LibraryStore`).
- **Code-guidish smell triggers (non-blocking suggestions, not rigid rules)**: Adapted from [code-guidish](https://samples.selias.dev/blog/code-guidish) — production functions >15–25 lines, production files >~150 lines (excludes tests/specs and schemas, though schemas >~125 lines hint at a data-modeling smell), >4 levels of indentation (including nested functions/classes), or >3–5 combined inputs/outputs/parameters (6–7 is fine on genuine, stable leaf UI widgets; suggest compound components when likely to grow; allow cohesive domain/value objects, flag grab-bag `config`/`params` objects). Only raise these when there is a real responsibility/readability problem—never ask to fragment cohesive linear logic just to hit a number.
- **Comments & TSDoc**: Comment the _why_, not the _what_; omit boilerplate `@param`/`@returns` tags that repeat TypeScript types.
- Style with **Open Props** tokens and shared primitives in `src/styles/theme.css`.
- Flag component stylesheets approaching or exceeding the **4 kB** budget (`angular.json`); suggest moving shared primitives to `src/styles/theme.css`.

### 5. Mobile-First UX & Accessibility (WCAG AA)

- Mobile is a first-class target (`360px`+ viewport width): flag fixed widths or unwrapping flex rows that can cause horizontal overflow, sticky/fixed bars overlapping the mobile bottom tab bar (`@media (max-width: 720px)`), inputs with `font-size < 16px` (iOS auto-zoom), or undersized touch targets.
- Check accessibility: semantic landmarks, `<label>`/`<fieldset>`/`<legend>`, `aria-live` status updates, keyboard navigation, focus outlines, and WCAG AA contrast in both Light and Dark themes.

### 6. Storage, Migrations & Tests

- IndexedDB schema changes in `src/app/core/indexed-db.ts` must bump `DB_VERSION`, upgrade losslessly in `onupgradeneeded`, and keep the in-memory test fallback in sync.
- Verify unit tests cover new logic (`pnpm exec ng test --watch=false`) and `pnpm run build` passes with **0 warnings**.

---

## PR Review Response Style

- Be concise, direct, and constructive.
- Clearly distinguish **blocking** issues (No Third Parties violations, privacy/data-loss bugs, security issues, build/budget failures) from **non-blocking** polish suggestions.
- Reference concrete file paths and explain _why_ a rule matters in ShURLy's local-first design.

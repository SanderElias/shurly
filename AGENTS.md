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
6. **No `ALL_CAPS` Identifiers**:
   - Never mint `ALL_CAPS` variable or constant names — not even for `const` values (`const` already signals immutability). This intentionally overrides the Angular Style Guide wherever they conflict.
   - Only use external/handed-down `ALL_CAPS` names (such as env vars, protocol strings like `'AES-GCM'`, or framework tokens) at the boundary where required.

## Code Style & Architecture Guidelines

Adapted from [code-guidish](https://samples.selias.dev/blog/code-guidish). Unlike the Hard Rules above, the numerical limits below are **code-smell triggers and heuristics**, not rigid targets to game. Optimize for clarity and cohesion rather than splitting cohesive logic just to satisfy a count.

1. **Documentation & TSDoc**:
   - Comment the _why_, not the _what_, and keep comments in sync with code changes.
   - Use TSDoc on public APIs to explain contracts, invariants, side effects, and non-obvious intent; omit boilerplate `@param`/`@returns` tags that merely repeat TypeScript types.
   - Link the relevant issue or 3rd-party bug report when implementing a fix or workaround.
2. **Modern Angular Style Guide & Naming**:
   - Follow the modern [Angular Style Guide](https://angular.dev/style-guide), with two intentional divergences: no `ALL_CAPS` identifiers (Hard Rule 6), and prefer **file-name suffixes as classification** (e.g. `*.component.ts`, `*.service.ts`, `*.model.ts`) while keeping **class names clean and functional** without redundant `Component`/`Service` suffixes (e.g. `BookmarkCard`, `LibraryStore`).
3. **Small Functions & Files (Production Code Only)**:
   - Treat production functions >15–25 lines and production files >~150 lines as **smell triggers** to check for multiple responsibilities — do **not** fragment cohesive linear logic into single-use micro-helpers or artificial `*-helpers` files just to hit a line count.
   - Does not apply to test/spec files or schemas (though schemas >~125 lines still indicate a data-modeling smell).
4. **Shallow Indentation**:
   - Aim for at most 4 levels of indentation; prefer early returns and guard clauses.
   - Nested functions or classes declared inside other functions, methods, or classes still count toward nesting depth — extract them to module scope instead of resetting the counter.
5. **Composition Over Inheritance**:
   - Prefer small, reusable components, `ng-content`, and composable directives over inheritance or monolithic components.
6. **Small API Surfaces (3–5 Combined Inputs/Outputs/Parameters)**:
   - Treat >3–5 combined parameters/inputs/outputs as an early warning sign of excess responsibility.
   - Cohesive domain/value objects are encouraged; optional options bags are valid when all grouped fields are related, optional, and the object itself is optional. Never dump unrelated parameters into a grab-bag `config`/`params` object to dodge the limit.
   - **UI components**: 3–5 combined is the default; 6–7 on a genuine, stable leaf widget is acceptable (prefer explicit inputs/outputs over injecting stateful services into presentational components or collapsing distinct outputs into a vague `(action)` event). When an API is likely to grow beyond that, switch to **compound components** (`ng-content` / composable directives).

## Required Verification Before Finishing

- Formatting: `pnpm run format:check` (fix with `pnpm run format`)
- Unit tests: `CI=true pnpm exec ng test --watch=false`
- Production build (0 warnings): `CI=true pnpm run build`
- 3-way P2P E2E (when touching sync, store, routing, or shell): `CI=true pnpm run test:e2e`

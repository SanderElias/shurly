## Summary

<!-- Briefly describe what this PR changes and why. Link any related issue: Closes #123 -->

## Checklist

- [ ] **No third parties**: No new runtime npm dependencies in `package.json`, and no third-party trackers, analytics, CDNs, or data-storing services added.
- [ ] **Local-first & privacy**: Works offline; Shared Collection Sync does not expose unrelated bookmarks, `usageEvents`, or `personalDeviceIds`.
- [ ] **Mobile & accessibility**: Verified layout on narrow phone screens (`360px`+ width, no horizontal overflow, bottom tab bar unobstructed, Light & Dark mode, WCAG AA / keyboard accessible).
- [ ] **Tests, formatting & build**:
  - [ ] `pnpm run format:check` passes
  - [ ] `CI=true pnpm exec ng test --watch=false` passes
  - [ ] `CI=true pnpm run build` passes with **0 warnings**
  - [ ] `CI=true pnpm run test:e2e` passes (required for sync, store, routing, or shell changes)

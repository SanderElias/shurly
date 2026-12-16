---
applyTo: 'src/app/core/sync/**,src/app/core/library-store.ts,src/app/core/indexed-db.ts,src/app/core/duplicate-finder.ts'
---

# Sync & Storage Review Rules

When reviewing or modifying sync, IndexedDB, or store files, verify all of the following invariants:

1. **Zero-Knowledge Encryption**:
   - Invite secrets must stay strictly in the URL `#fragment` (`#invite=...`) and never appear in HTTP request paths, query parameters to external servers, or MQTT topic names in plaintext.
   - Room IDs (`SHA-256`) and `AES-256-GCM` keys must use separate domain prefixes with fresh 96-bit random nonces per message.
   - Do not break the offline `shurly1:` manual signaling fallback or the automatic WebRTC → E2EE `relay-frame` fallback.
2. **Strict Privacy Isolation**:
   - `extractSyncSnapshot` with `scope.kind === 'collection'` must **never** include out-of-scope bookmarks, `usageEvents`, or `personalDeviceIds`.
   - `mergeSyncSnapshot` with `scope.kind === 'collection'` must reject incoming bookmarks lacking `scope.collectionId`.
3. **Deduplication & Merge Determinism**:
   - Both devices merging the same two snapshots must produce identical canonical IDs, identical merged descriptions (Option 2 in personal sync), and identical `computeScopeStateHash` fingerprints (preventing burst loops).
   - Shared Collection Sync must never promote existing local regular tags to `isCollection: true`, never overwrite non-empty local descriptions or label casing, never remove tags, and never resurrect locally soft-deleted URLs.
4. **Usage Log Integrity**:
   - Local visits must append to `usage_events` (`{ id, bookmarkId, deviceId, usedAt }`) without bumping `bookmark.updatedAt` (so opening a link never overrides content edits in LWW).
   - Merging duplicate bookmarks (in sync or Tools) must rewrite `usage_events.bookmarkId` to the kept bookmark ID.
5. **IndexedDB Safety**:
   - Any new object store or index must increment `DB_VERSION`, remain idempotent in `onupgradeneeded`, and update the in-memory test fallback.

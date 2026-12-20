import { DOCUMENT } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormField, form, submit, validate } from '@angular/forms/signals';
import { DomSanitizer, SafeUrl } from '@angular/platform-browser';
import { parseNetscapeBookmarksHtml } from '../../../core/bookmark-importer';
import { DuplicateBookmarkGroup, DuplicateTagGroup } from '../../../core/duplicate-finder';
import { LibraryStore } from '../../../core/library-store';
import { AnyLibraryBackup } from '../../../core/models/library-backup.model';
import { PageTitleFetcher } from '../../../core/page-title-fetcher';
import { SHURLY_PROTOCOL_SCHEME } from '../../../core/protocol-handler';
import { PwaInstallService } from '../../../core/pwa-install';
import { SettingsStore, isValidTitleEndpoint } from '../../../core/settings-store';
import { PersonalSyncCard } from '../personal-sync-card/personal-sync-card';

@Component({
  imports: [FormField, PersonalSyncCard],
  selector: 'app-tools',
  styleUrl: './tools.css',
  templateUrl: './tools.html',
})
export class Tools {
  protected readonly store = inject(LibraryStore);
  protected readonly settings = inject(SettingsStore);
  protected readonly pwaInstall = inject(PwaInstallService);
  private readonly titleFetcher = inject(PageTitleFetcher);
  private readonly doc = inject(DOCUMENT);
  private readonly sanitizer = inject(DomSanitizer);

  protected readonly installMessage = signal('');
  protected readonly protocolMessage = signal('');
  protected readonly protocolError = signal('');
  protected readonly htmlImportMessage = signal('');
  protected readonly htmlImportError = signal('');
  protected readonly backupMessage = signal('');
  protected readonly backupError = signal('');
  protected readonly duplicateMessage = signal('');
  protected readonly copiedNotice = signal('');

  protected readonly selectedKeepBookmarkByUrl = signal<Readonly<Record<string, string>>>({});
  protected readonly selectedKeepTagByKey = signal<Readonly<Record<string, string>>>({});

  protected readonly endpointMessage = signal('');
  protected readonly endpointError = signal('');
  protected readonly testingEndpoint = signal(false);

  protected readonly endpointModel = signal({
    url: this.settings.titleEndpointUrl(),
  });

  protected readonly endpointForm = form(this.endpointModel, (schema) => {
    validate(schema.url, ({ value }) =>
      isValidTitleEndpoint(value())
        ? undefined
        : {
            kind: 'invalidUrl',
            message: 'Enter a valid http(s) URL or a relative path like /api/title',
          },
    );
  });

  protected readonly canRegisterProtocol = computed(
    () => typeof globalThis.navigator?.registerProtocolHandler === 'function',
  );

  protected readonly bookmarkletCode = computed(() => {
    const base = this.doc.location?.origin || 'https://shurly.selias.dev';
    const target = `${base}/share-target`;
    return (
      `javascript:(()=>{const u=encodeURIComponent(location.href);` +
      `const t=encodeURIComponent(document.title||'');` +
      `const s=encodeURIComponent((window.getSelection?.()?.toString()||'').slice(0,400));` +
      `window.open('${target}?url='+u+'&title='+t+'&text='+s,'_blank','noopener');})();`
    );
  });

  protected readonly safeBookmarkletHref = computed<SafeUrl>(() =>
    this.sanitizer.bypassSecurityTrustUrl(this.bookmarkletCode()),
  );

  protected getSelectedBookmarkId(group: DuplicateBookmarkGroup): string {
    const picked = this.selectedKeepBookmarkByUrl()[group.url];
    if (picked && group.bookmarks.some((b) => b.id === picked)) {
      return picked;
    }
    return group.bookmarks[0]?.id ?? '';
  }

  protected selectKeepBookmark(url: string, bookmarkId: string): void {
    this.selectedKeepBookmarkByUrl.update((map) => ({ ...map, [url]: bookmarkId }));
  }

  protected getSelectedTagId(group: DuplicateTagGroup): string {
    const picked = this.selectedKeepTagByKey()[group.key];
    if (picked && group.tags.some((t) => t.id === picked)) {
      return picked;
    }
    return group.tags[0]?.id ?? '';
  }

  protected selectKeepTag(key: string, tagId: string): void {
    this.selectedKeepTagByKey.update((map) => ({ ...map, [key]: tagId }));
  }

  protected async mergeBookmarkGroup(group: DuplicateBookmarkGroup): Promise<void> {
    this.duplicateMessage.set('');
    const keepId = this.getSelectedBookmarkId(group);
    if (!keepId) {
      return;
    }
    const keepBm = group.bookmarks.find((b) => b.id === keepId);
    const dupIds = group.bookmarks.filter((b) => b.id !== keepId).map((b) => b.id);
    const result = await this.store.mergeDuplicateBookmarks(keepId, dupIds);
    this.duplicateMessage.set(
      `Merged ${result.bookmarksRemoved} duplicate ${result.bookmarksRemoved === 1 ? 'bookmark' : 'bookmarks'} into "${keepBm?.title ?? group.url}"` +
        (result.eventsReassigned > 0
          ? ` (${result.eventsReassigned} visit ${result.eventsReassigned === 1 ? 'log' : 'logs'} reassigned).`
          : '.'),
    );
  }

  protected async mergeTagGroup(group: DuplicateTagGroup): Promise<void> {
    this.duplicateMessage.set('');
    const keepId = this.getSelectedTagId(group);
    if (!keepId) {
      return;
    }
    const keepTag = group.tags.find((t) => t.id === keepId);
    const dupIds = group.tags.filter((t) => t.id !== keepId).map((t) => t.id);
    const result = await this.store.mergeDuplicateTags(keepId, dupIds);
    this.duplicateMessage.set(
      `Merged ${result.tagsRemoved} duplicate ${result.tagsRemoved === 1 ? 'tag' : 'tags'} into "${keepTag?.label ?? group.key}"` +
        (result.bookmarksUpdated > 0
          ? ` (updated ${result.bookmarksUpdated} ${result.bookmarksUpdated === 1 ? 'bookmark' : 'bookmarks'}).`
          : '.'),
    );
  }

  protected togglePreviewImages(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.settings.setShowPreviewImages(input.checked);
  }

  protected saveTitleEndpoint(event: Event): void {
    event.preventDefault();
    this.endpointMessage.set('');
    this.endpointError.set('');

    submit(this.endpointForm, async () => {
      try {
        const saved = this.settings.setTitleEndpointUrl(this.endpointModel().url);
        this.endpointModel.set({ url: saved });
        this.endpointMessage.set(
          saved ? 'Title lookup endpoint saved.' : 'Title lookup endpoint cleared.',
        );
      } catch (err) {
        this.endpointError.set(err instanceof Error ? err.message : 'Invalid endpoint URL.');
      }
    });
  }

  protected useBuiltInEndpoint(): void {
    const saved = this.settings.setTitleEndpointUrl('/api/title');
    this.endpointModel.set({ url: saved });
    this.endpointError.set('');
    this.endpointMessage.set('Enabled same-origin /api/title endpoint.');
  }

  protected clearTitleEndpoint(): void {
    this.settings.clearTitleEndpointUrl();
    this.endpointModel.set({ url: '' });
    this.endpointError.set('');
    this.endpointMessage.set('Title lookup endpoint cleared.');
  }

  protected async testTitleEndpoint(): Promise<void> {
    this.endpointMessage.set('');
    this.endpointError.set('');

    const raw = this.endpointModel().url.trim();
    if (!raw) {
      this.endpointError.set('Enter an endpoint URL first.');
      return;
    }

    this.testingEndpoint.set(true);
    try {
      const title = await this.titleFetcher.testEndpoint(raw);
      if (title) {
        this.endpointMessage.set(`Success! Resolved example.com as "${title}".`);
      } else {
        this.endpointError.set(
          'Endpoint did not return a title (check CORS headers and that the service is running).',
        );
      }
    } finally {
      this.testingEndpoint.set(false);
    }
  }

  protected async installApp(): Promise<void> {
    this.installMessage.set('');
    const outcome = await this.pwaInstall.promptInstall();
    if (outcome === 'accepted') {
      this.installMessage.set('ShURLy is being installed on this device.');
    } else if (outcome === 'dismissed') {
      this.installMessage.set(
        'Install dismissed — you can install anytime from your browser menu.',
      );
    }
  }

  protected registerProtocolHandler(): void {
    this.protocolMessage.set('');
    this.protocolError.set('');
    if (typeof globalThis.navigator?.registerProtocolHandler !== 'function') {
      this.protocolError.set('This browser does not support custom web protocol handlers.');
      return;
    }

    try {
      const origin = this.doc.location?.origin || 'https://shurly.selias.dev';
      globalThis.navigator.registerProtocolHandler(
        SHURLY_PROTOCOL_SCHEME,
        `${origin}/share-target?protocol=%s`,
      );
      this.protocolMessage.set(`Registered ${SHURLY_PROTOCOL_SCHEME}:// links to open in ShURLy.`);
    } catch (err) {
      this.protocolError.set(
        err instanceof Error ? err.message : `Could not register ${SHURLY_PROTOCOL_SCHEME}://.`,
      );
    }
  }

  protected async copyBookmarklet(): Promise<void> {
    await this.copyToClipboard(this.bookmarkletCode(), 'Bookmarklet code copied.');
  }

  protected async onHtmlFileSelected(event: Event): Promise<void> {
    this.htmlImportMessage.set('');
    this.htmlImportError.set('');

    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) {
      return;
    }

    try {
      const content = await file.text();
      const drafts = parseNetscapeBookmarksHtml(content);
      if (drafts.length === 0) {
        this.htmlImportError.set('No valid http(s) bookmarks were found in that HTML file.');
        return;
      }

      const result = await this.store.importBookmarkDrafts(drafts);
      this.htmlImportMessage.set(
        `Imported ${result.added} ${result.added === 1 ? 'bookmark' : 'bookmarks'}` +
          (result.skipped > 0 ? ` (${result.skipped} already saved or skipped).` : '.'),
      );
    } catch {
      this.htmlImportError.set('Could not read that bookmarks file.');
    } finally {
      input.value = '';
    }
  }

  protected exportJsonBackup(): void {
    this.backupMessage.set('');
    this.backupError.set('');

    const backup = this.store.exportBackup();
    const json = JSON.stringify(backup, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const anchor = this.doc.createElement('a');
    const dateStamp = new Date(backup.exportedAt).toISOString().slice(0, 10);
    anchor.href = url;
    anchor.download = `shurly-backup-${dateStamp}.json`;
    anchor.click();

    URL.revokeObjectURL(url);
    this.backupMessage.set('Downloaded local JSON backup.');
  }

  protected async onBackupFileSelected(event: Event): Promise<void> {
    this.backupMessage.set('');
    this.backupError.set('');

    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) {
      return;
    }

    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as AnyLibraryBackup;
      const result = await this.store.importBackup(parsed);
      this.backupMessage.set(
        `Merged ${result.bookmarksMerged} bookmarks and ${result.tagsMerged} tags.`,
      );
    } catch (err) {
      this.backupError.set(err instanceof Error ? err.message : 'Invalid ShURLy JSON backup file.');
    } finally {
      input.value = '';
    }
  }

  private async copyToClipboard(text: string, message: string): Promise<void> {
    try {
      await globalThis.navigator?.clipboard?.writeText(text);
      this.copiedNotice.set(message);
    } catch {
      this.copiedNotice.set('Copy failed — select and copy manually.');
    }
  }
}

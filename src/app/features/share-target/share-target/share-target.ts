import { Component, computed, effect, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { extractSharedUrl } from '../../../core/bookmark-importer';
import { LibraryStore } from '../../../core/library-store';
import { BookmarkDraft } from '../../../core/models/bookmark.model';
import { normalizeTagLookupKey, parseTagLabelsInput } from '../../../core/models/tag.model';
import { parseShurlyProtocolUrl } from '../../../core/protocol-handler';
import { BookmarkEditor } from '../../library/bookmark-editor/bookmark-editor';

@Component({
  imports: [BookmarkEditor, RouterLink],
  selector: 'app-share-target',
  styleUrl: './share-target.css',
  templateUrl: './share-target.html',
})
export class ShareTarget {
  protected readonly store = inject(LibraryStore);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  private readonly queryParams = toSignal(this.route.queryParamMap);

  protected readonly availableTagLabels = computed(() =>
    this.store.regularTags().map((tag) => tag.label),
  );

  private readonly parsedProtocol = computed(() => {
    const raw = this.queryParams()?.get('protocol') ?? '';
    return raw ? parseShurlyProtocolUrl(raw) : null;
  });

  protected readonly initialDraft = computed<Partial<BookmarkDraft>>(() => {
    const protocol = this.parsedProtocol();
    if (protocol?.kind === 'add') {
      return {
        url: protocol.url,
        title: protocol.title,
        description: protocol.description,
        tags: [...protocol.tags],
        collectionIds: this.matchCollectionIds(protocol.collectionNames),
      };
    }

    const params = this.queryParams();
    const rawUrl = params?.get('url') ?? '';
    const rawTitle = params?.get('title') ?? '';
    const rawText = params?.get('text') ?? '';
    const rawNotes = params?.get('notes') ?? params?.get('description') ?? '';
    const rawTags = params?.get('tags') ?? '';
    const rawCollections = params?.get('collections') ?? params?.get('collection') ?? '';

    const { url } = extractSharedUrl(rawUrl, rawText);
    return {
      url,
      title: rawTitle.trim(),
      description: rawNotes.trim(),
      tags: parseTagLabelsInput(rawTags),
      collectionIds: this.matchCollectionIds(parseTagLabelsInput(rawCollections)),
    };
  });

  constructor() {
    effect(() => {
      const protocol = this.parsedProtocol();
      if (protocol?.kind === 'sync') {
        void this.router.navigate(['/sync'], {
          fragment: `invite=${encodeURIComponent(protocol.secret)}`,
          replaceUrl: true,
        });
      }
    });
  }

  protected async handleSave(draft: BookmarkDraft): Promise<void> {
    await this.store.addBookmark(draft);
    await this.router.navigateByUrl('/');
  }

  protected async handleCancel(): Promise<void> {
    await this.router.navigateByUrl('/');
  }

  private matchCollectionIds(names: readonly string[]): string[] {
    if (names.length === 0) {
      return [];
    }
    const wantedKeys = new Set(names.map(normalizeTagLookupKey));
    return this.store
      .collections()
      .filter((col) => wantedKeys.has(normalizeTagLookupKey(col.label)))
      .map((col) => col.id);
  }
}

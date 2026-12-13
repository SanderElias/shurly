import { Component, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { LibraryStore } from '../../../core/library-store';
import { Bookmark, BookmarkDraft } from '../../../core/models/bookmark.model';
import {
  Collection,
  CollectionDraft,
  bookmarkMatchesCollection,
} from '../../../core/models/collection.model';
import { BookmarkCard } from '../bookmark-card/bookmark-card';
import { BookmarkEditor } from '../bookmark-editor/bookmark-editor';
import { CollectionEditor } from '../collection-editor/collection-editor';

@Component({
  imports: [BookmarkCard, BookmarkEditor, CollectionEditor, RouterLink],
  selector: 'app-library',
  styleUrl: './library.css',
  templateUrl: './library.html',
  host: {
    '(document:keydown.escape)': 'closeModals()',
  },
})
export class Library {
  protected readonly store = inject(LibraryStore);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  private readonly queryParams = toSignal(this.route.queryParamMap);

  protected readonly searchQuery = signal('');
  protected readonly selectedCollectionId = signal<string | null>(null);
  protected readonly selectedTags = signal<string[]>([]);
  protected readonly statusMessage = signal('');

  protected readonly bookmarkModalOpen = signal(false);
  protected readonly editingBookmark = signal<Bookmark | null>(null);
  protected readonly bookmarkModalCollectionId = signal<string | null>(null);

  protected readonly collectionModalOpen = signal(false);
  protected readonly editingCollection = signal<Collection | null>(null);

  protected readonly activeCollection = computed<Collection | null>(() => {
    const id = this.selectedCollectionId();
    if (!id) {
      return null;
    }
    return this.store.collections().find((c) => c.id === id) ?? null;
  });

  protected readonly modalCollection = computed<Collection | null>(() => {
    const id = this.bookmarkModalCollectionId();
    if (!id) {
      return null;
    }
    return this.store.collections().find((c) => c.id === id) ?? null;
  });

  protected readonly availableTagNames = computed(() =>
    this.store.allTags().map((summary) => summary.name),
  );

  protected readonly selectedTagSet = computed(() => new Set(this.selectedTags()));

  protected readonly filteredBookmarks = computed(() => {
    let items = this.store.bookmarks();
    const collection = this.activeCollection();

    if (collection) {
      items = items.filter((b) => bookmarkMatchesCollection(b, collection));
    }

    const activeTags = this.selectedTags();
    if (activeTags.length > 0) {
      items = items.filter((b) => activeTags.every((tag) => b.tags.includes(tag)));
    }

    const query = this.searchQuery().trim().toLowerCase();
    if (query) {
      items = items.filter(
        (b) =>
          b.title.toLowerCase().includes(query) ||
          b.url.toLowerCase().includes(query) ||
          b.description.toLowerCase().includes(query) ||
          b.tags.some((tag) => tag.includes(query)),
      );
    }

    return items;
  });

  protected readonly bookmarkEditorInitialDraft = computed<Partial<BookmarkDraft>>(() => {
    const editing = this.editingBookmark();
    if (editing) {
      return {
        url: editing.url,
        title: editing.title,
        description: editing.description,
        tags: editing.tags,
      };
    }

    const activeTags = this.selectedTags();
    if (!this.modalCollection() && activeTags.length > 0) {
      return { tags: activeTags };
    }

    return {};
  });

  protected readonly canEditCollectionRules = computed(() => {
    const editing = this.editingCollection();
    return editing ? this.store.isCollectionOwner(editing) : true;
  });

  constructor() {
    effect(() => {
      const params = this.queryParams();
      if (!params) {
        return;
      }
      if (params.get('add') === '1') {
        this.openAddBookmark();
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { add: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
      }
    });
  }

  protected selectAllBookmarks(): void {
    this.selectedCollectionId.set(null);
    this.selectedTags.set([]);
  }

  protected selectCollection(collectionId: string): void {
    this.selectedCollectionId.set(collectionId);
    this.selectedTags.set([]);
  }

  protected toggleTagFilter(tag: string): void {
    this.selectedTags.update((tags) =>
      tags.includes(tag) ? tags.filter((t) => t !== tag) : [...tags, tag],
    );
  }

  protected onSearchInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.searchQuery.set(input.value);
  }

  protected clearFilters(): void {
    this.searchQuery.set('');
    this.selectedTags.set([]);
  }

  protected openAddBookmark(collectionId: string | null = null): void {
    this.editingBookmark.set(null);
    this.bookmarkModalCollectionId.set(collectionId);
    this.bookmarkModalOpen.set(true);
  }

  protected openEditBookmark(bookmark: Bookmark): void {
    this.editingBookmark.set(bookmark);
    this.bookmarkModalCollectionId.set(null);
    this.bookmarkModalOpen.set(true);
  }

  protected async handleSaveBookmark(draft: BookmarkDraft): Promise<void> {
    const editing = this.editingBookmark();
    if (editing) {
      await this.store.updateBookmark(editing.id, draft);
      this.announce(`Updated "${draft.title || draft.url}".`);
    } else {
      const created = await this.store.addBookmark(draft);
      this.announce(`Saved "${created.title}".`);
    }
    this.closeModals();
  }

  protected async handleDeleteBookmark(bookmark: Bookmark): Promise<void> {
    await this.store.deleteBookmark(bookmark.id);
    this.announce(`Deleted "${bookmark.title}".`);
  }

  protected async handleOpenBookmark(bookmarkId: string): Promise<void> {
    await this.store.recordUsage(bookmarkId);
  }

  protected openCreateCollection(): void {
    this.editingCollection.set(null);
    this.collectionModalOpen.set(true);
  }

  protected openEditCollection(collection: Collection): void {
    this.editingCollection.set(collection);
    this.collectionModalOpen.set(true);
  }

  protected async handleSaveCollection(draft: CollectionDraft): Promise<void> {
    const editing = this.editingCollection();
    if (editing) {
      await this.store.updateCollection(editing.id, draft);
      this.announce(`Updated collection "${draft.name}".`);
    } else {
      const created = await this.store.addCollection(draft);
      this.selectedCollectionId.set(created.id);
      this.announce(`Created collection "${created.name}".`);
    }
    this.closeModals();
  }

  protected async handleDeleteCollection(collection: Collection): Promise<void> {
    await this.store.deleteCollection(collection.id);
    if (this.selectedCollectionId() === collection.id) {
      this.selectedCollectionId.set(null);
    }
    this.announce(`Deleted collection "${collection.name}".`);
  }

  protected closeModals(): void {
    this.bookmarkModalOpen.set(false);
    this.editingBookmark.set(null);
    this.bookmarkModalCollectionId.set(null);
    this.collectionModalOpen.set(false);
    this.editingCollection.set(null);
  }

  private announce(message: string): void {
    this.statusMessage.set(message);
  }
}

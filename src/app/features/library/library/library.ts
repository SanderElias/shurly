import { Component, computed, effect, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { LibraryStore } from '../../../core/library-store';
import { Bookmark, BookmarkDraft } from '../../../core/models/bookmark.model';
import { Tag, TagDraft } from '../../../core/models/tag.model';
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
  protected readonly selectedTagIds = signal<string[]>([]);
  protected readonly statusMessage = signal('');
  protected readonly mobileFiltersOpen = signal(false);

  protected readonly bookmarkModalOpen = signal(false);
  protected readonly editingBookmark = signal<Bookmark | null>(null);
  protected readonly bookmarkModalCollectionId = signal<string | null>(null);

  protected readonly tagModalOpen = signal(false);
  protected readonly editingTag = signal<Tag | null>(null);
  protected readonly defaultModalIsCollection = signal(true);

  protected readonly activeCollection = computed<Tag | null>(() => {
    const id = this.selectedCollectionId();
    if (!id) {
      return null;
    }
    const tag = this.store.getTagById(id);
    return tag?.isCollection ? tag : null;
  });

  protected readonly activeSingleRegularTag = computed<Tag | null>(() => {
    if (this.activeCollection()) {
      return null;
    }
    const ids = this.selectedTagIds();
    if (ids.length !== 1) {
      return null;
    }
    return this.store.getTagById(ids[0]) ?? null;
  });

  protected readonly availableRegularTagLabels = computed(() =>
    this.store.regularTags().map((tag) => tag.label),
  );

  protected readonly selectedTagIdSet = computed(() => new Set(this.selectedTagIds()));

  protected readonly activeFilterCount = computed(
    () => (this.activeCollection() ? 1 : 0) + this.selectedTagIds().length,
  );

  protected readonly activeFilterTagIds = computed(() => {
    const ids = [...this.selectedTagIds()];
    const colId = this.selectedCollectionId();
    if (colId && !ids.includes(colId)) {
      ids.push(colId);
    }
    return ids;
  });

  protected readonly filteredBookmarks = computed(() => {
    let items = this.store.bookmarks();
    const collection = this.activeCollection();

    if (collection) {
      items = items.filter((b) => b.tagIds.includes(collection.id));
    }

    const activeTagIds = this.selectedTagIds();
    if (activeTagIds.length > 0) {
      items = items.filter((b) => activeTagIds.every((tagId) => b.tagIds.includes(tagId)));
    }

    const query = this.searchQuery().trim().toLowerCase();
    if (query) {
      const tagMap = this.store.tagMap();
      items = items.filter(
        (b) =>
          b.title.toLowerCase().includes(query) ||
          b.url.toLowerCase().includes(query) ||
          b.description.toLowerCase().includes(query) ||
          b.tagIds.some((tid) => tagMap.get(tid)?.label.toLowerCase().includes(query)),
      );
    }

    return items;
  });

  protected readonly bookmarkEditorInitialDraft = computed<Partial<BookmarkDraft>>(() => {
    const editing = this.editingBookmark();
    if (editing) {
      const resolved = this.store.resolveBookmarkTags(editing);
      return {
        url: editing.url,
        title: editing.title,
        description: editing.description,
        imageUrl: editing.imageUrl ?? '',
        iconUrl: editing.iconUrl ?? '',
        tags: resolved.filter((t) => !t.isCollection).map((t) => t.label),
        collectionIds: resolved.filter((t) => t.isCollection).map((t) => t.id),
      };
    }

    const colId = this.bookmarkModalCollectionId();
    const selectedRegularLabels = this.selectedTagIds()
      .map((id) => this.store.getTagById(id))
      .filter((t): t is Tag => Boolean(t && !t.isCollection))
      .map((t) => t.label);

    return {
      tags: selectedRegularLabels,
      collectionIds: colId ? [colId] : [],
    };
  });

  constructor() {
    effect(() => {
      const params = this.queryParams();
      if (!params) {
        return;
      }
      if (params.get('add') === '1') {
        this.openAddBookmark(this.activeCollection()?.id ?? null);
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
    this.selectedTagIds.set([]);
    this.mobileFiltersOpen.set(false);
  }

  protected selectCollection(collectionId: string): void {
    this.selectedCollectionId.set(collectionId);
    this.selectedTagIds.set([]);
    this.mobileFiltersOpen.set(false);
  }

  protected toggleMobileFilters(): void {
    this.mobileFiltersOpen.update((open) => !open);
  }

  protected toggleTagFilter(tagId: string): void {
    this.selectedTagIds.update((ids) =>
      ids.includes(tagId) ? ids.filter((id) => id !== tagId) : [...ids, tagId],
    );
  }

  protected handleCardTagClick(tag: Tag): void {
    if (tag.isCollection) {
      this.selectCollection(tag.id);
    } else {
      this.toggleTagFilter(tag.id);
    }
  }

  protected onSearchInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.searchQuery.set(input.value);
  }

  protected clearFilters(): void {
    this.searchQuery.set('');
    this.selectedTagIds.set([]);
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
    this.editingTag.set(null);
    this.defaultModalIsCollection.set(true);
    this.tagModalOpen.set(true);
  }

  protected openEditTag(tag: Tag): void {
    this.editingTag.set(tag);
    this.defaultModalIsCollection.set(tag.isCollection);
    this.tagModalOpen.set(true);
  }

  protected async handleSaveTag(draft: TagDraft): Promise<void> {
    const editing = this.editingTag();
    if (editing) {
      const updated = await this.store.updateTag(editing.id, draft);
      if (updated) {
        if (this.selectedCollectionId() === updated.id && !updated.isCollection) {
          this.selectedCollectionId.set(null);
          this.selectedTagIds.set([updated.id]);
        } else if (updated.isCollection && this.selectedTagIds().includes(updated.id)) {
          this.selectedTagIds.set([]);
          this.selectedCollectionId.set(updated.id);
        }
      }
      this.announce(`Updated "${draft.label}".`);
    } else {
      const created = await this.store.addTag(draft);
      if (created.isCollection) {
        this.selectedCollectionId.set(created.id);
        this.selectedTagIds.set([]);
      }
      this.announce(`Created ${created.isCollection ? 'collection' : 'tag'} "${created.label}".`);
    }
    this.closeModals();
  }

  protected async handleDeleteTag(tag: Tag): Promise<void> {
    await this.store.deleteTag(tag.id);
    if (this.selectedCollectionId() === tag.id) {
      this.selectedCollectionId.set(null);
    }
    this.selectedTagIds.update((ids) => ids.filter((id) => id !== tag.id));
    this.announce(`Deleted ${tag.isCollection ? 'collection' : 'tag'} "${tag.label}".`);
  }

  protected closeModals(): void {
    this.bookmarkModalOpen.set(false);
    this.editingBookmark.set(null);
    this.bookmarkModalCollectionId.set(null);
    this.tagModalOpen.set(false);
    this.editingTag.set(null);
  }

  private announce(message: string): void {
    this.statusMessage.set(message);
  }
}

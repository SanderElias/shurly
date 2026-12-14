import { Component, computed, inject, signal } from '@angular/core';
import { LibraryStore } from '../../../core/library-store';
import { Tag, TagDraft } from '../../../core/models/tag.model';
import { CollectionEditor } from '../../library/collection-editor/collection-editor';

@Component({
  imports: [CollectionEditor],
  selector: 'app-tags',
  styleUrl: './tags.css',
  templateUrl: './tags.html',
  host: {
    '(document:keydown.escape)': 'closeModal()',
  },
})
export class TagsPage {
  protected readonly store = inject(LibraryStore);

  protected readonly searchQuery = signal('');
  protected readonly statusMessage = signal('');

  protected readonly modalOpen = signal(false);
  protected readonly editingTag = signal<Tag | null>(null);

  protected readonly filteredTags = computed(() => {
    let list = this.store.regularTags();

    const query = this.searchQuery().trim().toLowerCase();
    if (query) {
      list = list.filter(
        (tag) =>
          tag.label.toLowerCase().includes(query) ||
          tag.description.toLowerCase().includes(query),
      );
    }

    const counts = this.store.tagBookmarkCounts();
    return [...list].sort((a, b) => {
      const countDiff = (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0);
      return countDiff !== 0 ? countDiff : a.label.localeCompare(b.label);
    });
  });

  protected onSearchInput(event: Event): void {
    this.searchQuery.set((event.target as HTMLInputElement).value);
  }

  protected openCreateTag(): void {
    this.editingTag.set(null);
    this.modalOpen.set(true);
  }

  protected openEditTag(tag: Tag): void {
    this.editingTag.set(tag);
    this.modalOpen.set(true);
  }

  protected closeModal(): void {
    this.modalOpen.set(false);
    this.editingTag.set(null);
  }

  protected async handleSaveTag(draft: TagDraft): Promise<void> {
    const editing = this.editingTag();
    const regularDraft: TagDraft = {
      label: draft.label,
      description: draft.description,
      isCollection: false,
    };

    if (editing) {
      await this.store.updateTag(editing.id, regularDraft);
      this.statusMessage.set(`Updated tag "${regularDraft.label}".`);
    } else {
      const created = await this.store.addTag(regularDraft);
      this.statusMessage.set(`Created tag "${created.label}".`);
    }
    this.closeModal();
  }

  protected async handleDeleteTag(tag: Tag): Promise<void> {
    await this.store.deleteTag(tag.id);
    this.statusMessage.set(`Deleted tag "${tag.label}" (bookmarks kept).`);
  }
}

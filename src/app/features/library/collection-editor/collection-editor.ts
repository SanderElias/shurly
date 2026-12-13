import { Component, computed, effect, input, output, signal } from '@angular/core';
import { FormField, form, readonly, required, submit, validate } from '@angular/forms/signals';
import { parseTagsInput } from '../../../core/models/bookmark.model';
import {
  Collection,
  CollectionDraft,
  CollectionShareMode,
} from '../../../core/models/collection.model';

interface CollectionFormModel {
  name: string;
  description: string;
  tagsText: string;
  shareMode: CollectionShareMode;
}

@Component({
  imports: [FormField],
  selector: 'app-collection-editor',
  styleUrl: './collection-editor.css',
  templateUrl: './collection-editor.html',
})
export class CollectionEditor {
  readonly editingCollection = input<Collection | null>(null);
  readonly canEditRules = input<boolean>(true);
  readonly availableTags = input<readonly string[]>([]);

  readonly saved = output<CollectionDraft>();
  readonly cancelled = output<void>();

  protected readonly model = signal<CollectionFormModel>({
    name: '',
    description: '',
    tagsText: '',
    shareMode: 'readonly',
  });

  protected readonly collectionForm = form(this.model, (schema) => {
    required(schema.name, { message: 'Collection name is required' });
    validate(schema.tagsText, ({ value }) =>
      parseTagsInput(value()).length > 0
        ? undefined
        : { kind: 'tagsRequired', message: 'Add at least one tag to define this collection' },
    );
    readonly(schema.tagsText, () => !this.canEditRules());
    readonly(schema.shareMode, () => !this.canEditRules());
  });

  protected readonly heading = computed(() =>
    this.editingCollection() ? 'Edit collection' : 'New collection',
  );

  protected readonly currentTagSet = computed(() => new Set(parseTagsInput(this.model().tagsText)));

  constructor() {
    effect(() => {
      const existing = this.editingCollection();
      if (existing) {
        this.model.set({
          name: existing.name,
          description: existing.description,
          tagsText: existing.tags.join(', '),
          shareMode: existing.shareMode,
        });
      } else {
        this.model.set({
          name: '',
          description: '',
          tagsText: '',
          shareMode: 'readonly',
        });
      }
    });
  }

  protected toggleTag(tag: string): void {
    if (!this.canEditRules()) {
      return;
    }
    const current = parseTagsInput(this.model().tagsText);
    const next = current.includes(tag)
      ? current.filter((t) => t !== tag)
      : [...current, tag];

    this.model.update((m) => ({
      ...m,
      tagsText: next.join(', '),
    }));
  }

  protected onSubmit(event: Event): void {
    event.preventDefault();
    submit(this.collectionForm, async () => {
      const data = this.model();
      this.saved.emit({
        name: data.name,
        description: data.description,
        tags: parseTagsInput(data.tagsText),
        shareMode: data.shareMode,
      });
    });
  }
}

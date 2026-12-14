import { Component, computed, effect, input, output, signal } from '@angular/core';
import { FormField, form, required, submit } from '@angular/forms/signals';
import { Tag, TagDraft } from '../../../core/models/tag.model';

interface TagFormModel {
  label: string;
  description: string;
  isCollection: boolean;
}

@Component({
  imports: [FormField],
  selector: 'app-collection-editor',
  styleUrl: './collection-editor.css',
  templateUrl: './collection-editor.html',
})
export class CollectionEditor {
  readonly editingTag = input<Tag | null>(null);
  readonly defaultIsCollection = input<boolean>(true);

  readonly saved = output<TagDraft>();
  readonly cancelled = output<void>();

  protected readonly model = signal<TagFormModel>({
    label: '',
    description: '',
    isCollection: true,
  });

  protected readonly tagForm = form(this.model, (schema) => {
    required(schema.label, { message: 'Name is required' });
  });

  protected readonly heading = computed(() => {
    const editing = this.editingTag();
    if (editing) {
      return editing.isCollection ? 'Edit collection' : 'Edit tag';
    }
    return this.defaultIsCollection() ? 'New collection' : 'New tag';
  });

  constructor() {
    effect(() => {
      const existing = this.editingTag();
      if (existing) {
        this.model.set({
          label: existing.label,
          description: existing.description,
          isCollection: existing.isCollection,
        });
      } else {
        this.model.set({
          label: '',
          description: '',
          isCollection: this.defaultIsCollection(),
        });
      }
    });
  }

  protected onSubmit(event: Event): void {
    event.preventDefault();
    submit(this.tagForm, async () => {
      const data = this.model();
      this.saved.emit({
        label: data.label,
        description: data.description,
        isCollection: data.isCollection,
      });
    });
  }
}

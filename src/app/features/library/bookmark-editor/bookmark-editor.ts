import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormField, form, required, submit, validate } from '@angular/forms/signals';
import {
  BookmarkDraft,
  normalizeTags,
  normalizeUrl,
  parseTagsInput,
} from '../../../core/models/bookmark.model';
import { PageTitleFetcher } from '../../../core/page-title-fetcher';

interface BookmarkFormModel {
  url: string;
  title: string;
  description: string;
  tagsText: string;
}

@Component({
  imports: [FormField],
  selector: 'app-bookmark-editor',
  styleUrl: './bookmark-editor.css',
  templateUrl: './bookmark-editor.html',
})
export class BookmarkEditor {
  private readonly titleFetcher = inject(PageTitleFetcher);

  readonly initialDraft = input<Partial<BookmarkDraft>>({});
  readonly heading = input<string>('Add bookmark');
  readonly submitLabel = input<string>('Save bookmark');
  readonly showCancel = input<boolean>(true);
  readonly availableTags = input<readonly string[]>([]);
  readonly requiredAnyTags = input<readonly string[]>([]);
  readonly collectionName = input<string>('');

  readonly saved = output<BookmarkDraft>();
  readonly cancelled = output<void>();

  protected readonly fetchingTitle = signal(false);
  protected readonly titleFetchHint = signal('');
  private lastAttemptedUrl = '';

  protected readonly model = signal<BookmarkFormModel>({
    url: '',
    title: '',
    description: '',
    tagsText: '',
  });

  protected readonly bookmarkForm = form(this.model, (schema) => {
    required(schema.url, { message: 'URL is required' });
    validate(schema.url, ({ value }) => {
      const raw = value();
      if (!raw.trim()) {
        return undefined;
      }
      return normalizeUrl(raw)
        ? undefined
        : { kind: 'invalidUrl', message: 'Enter a valid http(s) URL' };
    });

    validate(schema.tagsText, ({ value }) => {
      const requiredTags = this.requiredAnyTags();
      if (requiredTags.length === 0) {
        return undefined;
      }
      const selected = new Set(parseTagsInput(value()));
      const hasMatch = requiredTags.some((tag) => selected.has(tag));
      if (!hasMatch) {
        return {
          kind: 'missingCollectionTag',
          message: `Include at least one tag from "${this.collectionName() || 'this collection'}"`,
        };
      }
      return undefined;
    });
  });

  protected readonly currentTags = computed(() => parseTagsInput(this.model().tagsText));
  protected readonly currentTagSet = computed(() => new Set(this.currentTags()));
  protected readonly canFetchTitle = computed(
    () => !this.fetchingTitle() && normalizeUrl(this.model().url) !== null,
  );

  protected readonly suggestedTags = computed(() => {
    const merged = new Set<string>([...this.requiredAnyTags(), ...this.availableTags()]);
    return Array.from(merged).slice(0, 24);
  });

  constructor() {
    effect(() => {
      const draft = this.initialDraft();
      const requiredTags = this.requiredAnyTags();
      const baseTags =
        draft.tags && draft.tags.length > 0
          ? normalizeTags(draft.tags)
          : requiredTags.length > 0
            ? [requiredTags[0]]
            : [];

      this.lastAttemptedUrl = '';
      this.titleFetchHint.set('');
      this.model.set({
        url: draft.url ?? '',
        title: draft.title ?? '',
        description: draft.description ?? '',
        tagsText: baseTags.join(', '),
      });

      if (draft.url && !draft.title?.trim()) {
        void this.tryFetchTitle(false);
      }
    });
  }

  protected onUrlBlur(): void {
    if (!this.model().title.trim()) {
      void this.tryFetchTitle(false);
    }
  }

  protected async fetchTitleExplicit(): Promise<void> {
    await this.tryFetchTitle(true);
  }

  protected toggleTag(tag: string): void {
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
    submit(this.bookmarkForm, async () => {
      let title = this.model().title.trim();
      const normalizedUrl = normalizeUrl(this.model().url);

      if (!title && normalizedUrl && this.lastAttemptedUrl !== normalizedUrl) {
        this.fetchingTitle.set(true);
        try {
          this.lastAttemptedUrl = normalizedUrl;
          const fetched = await this.titleFetcher.fetchTitle(normalizedUrl, 2000);
          if (fetched) {
            title = fetched;
          }
        } finally {
          this.fetchingTitle.set(false);
        }
      }

      const data = this.model();
      this.saved.emit({
        url: data.url,
        title,
        description: data.description,
        tags: parseTagsInput(data.tagsText),
      });
    });
  }

  private async tryFetchTitle(showUnavailableMessage: boolean): Promise<void> {
    const normalized = normalizeUrl(this.model().url);
    if (!normalized) {
      return;
    }
    if (!showUnavailableMessage && this.lastAttemptedUrl === normalized) {
      return;
    }

    this.lastAttemptedUrl = normalized;
    this.fetchingTitle.set(true);
    this.titleFetchHint.set('Looking up page title...');

    try {
      const fetched = await this.titleFetcher.fetchTitle(normalized);
      // Only overwrite title if the user requested it explicitly or left the title empty.
      if (fetched && (showUnavailableMessage || !this.model().title.trim())) {
        this.model.update((m) => ({ ...m, title: fetched }));
        this.titleFetchHint.set('Title fetched from page HTML.');
      } else if (showUnavailableMessage) {
        this.titleFetchHint.set(
          'Could not fetch title directly (site blocks browser cross-origin reads).',
        );
      } else {
        this.titleFetchHint.set('');
      }
    } finally {
      this.fetchingTitle.set(false);
    }
  }
}

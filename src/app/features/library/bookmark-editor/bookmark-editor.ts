import {
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormField, form, required, submit, validate } from '@angular/forms/signals';
import { BookmarkDraft, normalizeUrl } from '../../../core/models/bookmark.model';
import { Tag, normalizeTagLookupKey, parseTagLabelsInput } from '../../../core/models/tag.model';
import { PageTitleFetcher } from '../../../core/page-title-fetcher';

interface BookmarkFormModel {
  url: string;
  title: string;
  description: string;
  imageUrl: string;
  iconUrl: string;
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
  readonly collections = input<readonly Tag[]>([]);

  readonly saved = output<BookmarkDraft>();
  readonly cancelled = output<void>();

  protected readonly fetchingTitle = signal(false);
  protected readonly titleFetchHint = signal('');
  protected readonly selectedCollectionIds = signal<string[]>([]);
  private lastAttemptedUrl = '';

  protected readonly model = signal<BookmarkFormModel>({
    url: '',
    title: '',
    description: '',
    imageUrl: '',
    iconUrl: '',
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
    validate(schema.imageUrl, ({ value }) => {
      const raw = value();
      if (!raw.trim()) {
        return undefined;
      }
      return normalizeUrl(raw)
        ? undefined
        : { kind: 'invalidImageUrl', message: 'Enter a valid http(s) image URL' };
    });
  });

  protected readonly selectedCollectionSet = computed(() => new Set(this.selectedCollectionIds()));
  protected readonly currentTagKeys = computed(
    () => new Set(parseTagLabelsInput(this.model().tagsText).map(normalizeTagLookupKey)),
  );
  protected readonly canFetchTitle = computed(
    () => !this.fetchingTitle() && normalizeUrl(this.model().url) !== null,
  );
  protected readonly validPreviewImageUrl = computed(() => {
    const raw = this.model().imageUrl.trim();
    return raw ? normalizeUrl(raw) : null;
  });
  protected readonly previewFailed = linkedSignal({
    source: () => this.validPreviewImageUrl() ?? '',
    computation: () => false,
  });

  protected readonly suggestedTags = computed(() => this.availableTags().slice(0, 24));

  constructor() {
    effect(() => {
      const draft = this.initialDraft();
      this.lastAttemptedUrl = '';
      this.titleFetchHint.set('');
      this.selectedCollectionIds.set([...(draft.collectionIds ?? [])]);
      this.model.set({
        url: draft.url ?? '',
        title: draft.title ?? '',
        description: draft.description ?? '',
        imageUrl: draft.imageUrl ?? '',
        iconUrl: draft.iconUrl ?? '',
        tagsText: (draft.tags ?? []).join(', '),
      });

      if (draft.url && !draft.title?.trim()) {
        untracked(() => {
          void this.tryFetchMetadata(false);
        });
      }
    });
  }

  protected onUrlBlur(): void {
    const m = this.model();
    if (!m.title.trim()) {
      void this.tryFetchMetadata(false);
    }
  }

  protected async fetchTitleExplicit(): Promise<void> {
    await this.tryFetchMetadata(true);
  }

  protected clearImageUrl(): void {
    this.model.update((m) => ({ ...m, imageUrl: '' }));
  }

  protected toggleCollection(collectionId: string): void {
    this.selectedCollectionIds.update((ids) =>
      ids.includes(collectionId) ? ids.filter((id) => id !== collectionId) : [...ids, collectionId],
    );
  }

  protected toggleTag(tagLabel: string): void {
    const targetKey = normalizeTagLookupKey(tagLabel);
    const current = parseTagLabelsInput(this.model().tagsText);
    const exists = current.some((label) => normalizeTagLookupKey(label) === targetKey);
    const next = exists
      ? current.filter((label) => normalizeTagLookupKey(label) !== targetKey)
      : [...current, tagLabel];

    this.model.update((m) => ({
      ...m,
      tagsText: next.join(', '),
    }));
  }

  protected onSubmit(event: Event): void {
    event.preventDefault();
    submit(this.bookmarkForm, async () => {
      let title = this.model().title.trim();
      let imageUrl = this.model().imageUrl.trim();
      let iconUrl = this.model().iconUrl.trim();
      const normalizedUrl = normalizeUrl(this.model().url);

      if (!title && normalizedUrl && this.lastAttemptedUrl !== normalizedUrl) {
        this.fetchingTitle.set(true);
        try {
          this.lastAttemptedUrl = normalizedUrl;
          const fetched = await this.titleFetcher.fetchMetadata(normalizedUrl, 2000);
          if (!title && fetched.title) {
            title = fetched.title;
          }
          if (!imageUrl && fetched.imageUrl) {
            imageUrl = fetched.imageUrl;
          }
          if (!iconUrl && fetched.iconUrl) {
            iconUrl = fetched.iconUrl;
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
        imageUrl,
        iconUrl,
        tags: parseTagLabelsInput(data.tagsText),
        collectionIds: this.selectedCollectionIds(),
      });
    });
  }

  private async tryFetchMetadata(showUnavailableMessage: boolean): Promise<void> {
    const normalized = normalizeUrl(this.model().url);
    if (!normalized) {
      return;
    }
    if (!showUnavailableMessage && this.lastAttemptedUrl === normalized) {
      return;
    }

    this.lastAttemptedUrl = normalized;
    this.fetchingTitle.set(true);
    this.titleFetchHint.set('Looking up page info...');

    try {
      const fetched = await this.titleFetcher.fetchMetadata(normalized);
      const current = this.model();
      const nextTitle =
        fetched.title && (showUnavailableMessage || !current.title.trim())
          ? fetched.title
          : current.title;
      const nextImage =
        fetched.imageUrl && (showUnavailableMessage || !current.imageUrl.trim())
          ? fetched.imageUrl
          : current.imageUrl;
      const nextIcon =
        fetched.iconUrl && (showUnavailableMessage || !current.iconUrl.trim())
          ? fetched.iconUrl
          : current.iconUrl;

      const updatedAnything =
        nextTitle !== current.title ||
        nextImage !== current.imageUrl ||
        nextIcon !== current.iconUrl;

      if (updatedAnything) {
        this.model.update((m) => ({
          ...m,
          title: nextTitle,
          imageUrl: nextImage,
          iconUrl: nextIcon,
        }));
        const parts: string[] = [];
        if (nextTitle !== current.title) parts.push('title');
        if (nextImage !== current.imageUrl) parts.push('preview image');
        if (nextIcon !== current.iconUrl && parts.length === 0) parts.push('favicon');
        this.titleFetchHint.set(
          parts.length > 0 ? `Fetched ${parts.join(' & ')} from page HTML.` : '',
        );
      } else if (showUnavailableMessage) {
        this.titleFetchHint.set(
          'Could not fetch page info directly (site blocks browser cross-origin reads).',
        );
      } else {
        this.titleFetchHint.set('');
      }
    } finally {
      this.fetchingTitle.set(false);
    }
  }
}

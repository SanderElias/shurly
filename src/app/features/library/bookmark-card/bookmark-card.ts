import { Component, computed, inject, input, linkedSignal, output } from '@angular/core';
import {
  Bookmark,
  UsageSummary,
  extractHostname,
  getUsageSummary,
} from '../../../core/models/bookmark.model';
import { Tag } from '../../../core/models/tag.model';
import { NetworkStatus } from '../../../core/network-status';
import { deriveFallbackIconUrl } from '../../../core/page-title-fetcher';
import { SettingsStore } from '../../../core/settings-store';

const DATE_FORMATTER = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

@Component({
  selector: 'app-bookmark-card',
  styleUrl: './bookmark-card.css',
  templateUrl: './bookmark-card.html',
})
export class BookmarkCard {
  protected readonly settings = inject(SettingsStore);
  protected readonly network = inject(NetworkStatus);

  readonly bookmark = input.required<Bookmark>();
  readonly tags = input<readonly Tag[]>([]);
  readonly deviceId = input<string>('');
  readonly usageSummary = input<UsageSummary | null>(null);
  readonly activeTagIds = input<readonly string[]>([]);

  readonly tagSelected = output<Tag>();
  readonly opened = output<string>();
  readonly editRequested = output<Bookmark>();
  readonly deleteRequested = output<Bookmark>();

  protected readonly hostname = computed(() => extractHostname(this.bookmark().url));
  protected readonly usage = computed(
    () => this.usageSummary() ?? getUsageSummary(this.bookmark(), this.deviceId()),
  );
  protected readonly formattedDate = computed(() =>
    DATE_FORMATTER.format(this.bookmark().createdAt),
  );
  protected readonly activeTagSet = computed(() => new Set(this.activeTagIds()));

  protected readonly previewImageUrl = computed(() => this.bookmark().imageUrl ?? null);
  protected readonly showPreviewSlot = computed(
    () => this.settings.showPreviewImages() && Boolean(this.previewImageUrl()),
  );
  protected readonly resolvedIconUrl = computed(
    () => this.bookmark().iconUrl || deriveFallbackIconUrl(this.bookmark().url),
  );

  // Automatically reset error states when the bookmark URL/media or online status changes.
  protected readonly imageFailed = linkedSignal({
    source: () => `${this.previewImageUrl() ?? ''}|${this.network.isOnline()}`,
    computation: () => false,
  });

  protected readonly iconFailed = linkedSignal({
    source: () => `${this.resolvedIconUrl() ?? ''}|${this.network.isOnline()}`,
    computation: () => false,
  });

  protected onOpenLink(): void {
    this.opened.emit(this.bookmark().id);
  }
}

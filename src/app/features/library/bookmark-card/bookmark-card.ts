import { Component, computed, input, output } from '@angular/core';
import {
  Bookmark,
  UsageSummary,
  extractHostname,
  getUsageSummary,
} from '../../../core/models/bookmark.model';
import { Tag } from '../../../core/models/tag.model';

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

  protected onOpenLink(): void {
    this.opened.emit(this.bookmark().id);
  }
}

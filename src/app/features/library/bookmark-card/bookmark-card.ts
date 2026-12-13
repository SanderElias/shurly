import { Component, computed, input, output } from '@angular/core';
import {
  Bookmark,
  extractHostname,
  getUsageSummary,
} from '../../../core/models/bookmark.model';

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
  readonly deviceId = input<string>('');
  readonly activeTags = input<readonly string[]>([]);

  readonly tagSelected = output<string>();
  readonly opened = output<string>();
  readonly editRequested = output<Bookmark>();
  readonly deleteRequested = output<Bookmark>();

  protected readonly hostname = computed(() => extractHostname(this.bookmark().url));
  protected readonly usage = computed(() => getUsageSummary(this.bookmark(), this.deviceId()));
  protected readonly formattedDate = computed(() =>
    DATE_FORMATTER.format(this.bookmark().createdAt),
  );
  protected readonly activeTagSet = computed(() => new Set(this.activeTags()));

  protected onOpenLink(): void {
    this.opened.emit(this.bookmark().id);
  }
}

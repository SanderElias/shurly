import { Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { extractSharedUrl } from '../../../core/bookmark-importer';
import { LibraryStore } from '../../../core/library-store';
import { BookmarkDraft } from '../../../core/models/bookmark.model';
import { BookmarkEditor } from '../../library/bookmark-editor/bookmark-editor';

@Component({
  imports: [BookmarkEditor, RouterLink],
  selector: 'app-share-target',
  styleUrl: './share-target.css',
  templateUrl: './share-target.html',
})
export class ShareTarget {
  protected readonly store = inject(LibraryStore);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  private readonly queryParams = toSignal(this.route.queryParamMap);

  protected readonly availableTagNames = computed(() =>
    this.store.allTags().map((summary) => summary.name),
  );

  protected readonly initialDraft = computed<Partial<BookmarkDraft>>(() => {
    const params = this.queryParams();
    const rawUrl = params?.get('url') ?? '';
    const rawTitle = params?.get('title') ?? '';
    const rawText = params?.get('text') ?? '';

    const { url } = extractSharedUrl(rawUrl, rawText);
    return {
      url,
      title: rawTitle.trim(),
      description: '',
      tags: [],
    };
  });

  protected async handleSave(draft: BookmarkDraft): Promise<void> {
    await this.store.addBookmark(draft);
    await this.router.navigateByUrl('/');
  }

  protected async handleCancel(): Promise<void> {
    await this.router.navigateByUrl('/');
  }
}

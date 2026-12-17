import { ComponentFixture, TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { BookmarkDraft } from '../../../core/models/bookmark.model';
import { PageTitleFetcher } from '../../../core/page-title-fetcher';
import { BookmarkEditor } from './bookmark-editor';

describe('BookmarkEditor', () => {
  let component: BookmarkEditor;
  let fixture: ComponentFixture<BookmarkEditor>;
  let fetchMetadataSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    fetchMetadataSpy = vi.fn().mockResolvedValue({
      title: 'Fetched Title',
      imageUrl: 'https://example.com/og.png',
      iconUrl: 'https://example.com/favicon.ico',
    });

    await TestBed.configureTestingModule({
      imports: [BookmarkEditor],
      providers: [
        {
          provide: PageTitleFetcher,
          useValue: { fetchMetadata: fetchMetadataSpy },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(BookmarkEditor);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('edits an existing bookmark title and cleared preview image without auto-refetching', async () => {
    fixture.componentRef.setInput('initialDraft', {
      url: 'https://open-props.style/',
      title: 'Open Props',
      description: '',
      imageUrl: 'https://open-props.style/og.png',
      iconUrl: 'https://open-props.style/favicon.ico',
      tags: ['css'],
    });
    await fixture.whenStable();

    const emitted: BookmarkDraft[] = [];
    component.saved.subscribe((draft) => emitted.push(draft));

    const el = fixture.nativeElement as HTMLElement;
    const titleInput = el.querySelector<HTMLInputElement>('#bm-title')!;
    titleInput.value = 'Open Props v2';
    titleInput.dispatchEvent(new Event('input'));

    const clearBtn = Array.from(el.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear',
    );
    clearBtn?.click();
    fixture.detectChanges();

    const formEl = el.querySelector<HTMLFormElement>('form')!;
    formEl.dispatchEvent(new Event('submit'));
    await fixture.whenStable();

    expect(fetchMetadataSpy).not.toHaveBeenCalled();
    expect(emitted.length).toBe(1);
    expect(emitted[0].title).toBe('Open Props v2');
    expect(emitted[0].imageUrl).toBe('');
  });
});

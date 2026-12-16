import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Bookmark } from '../../../core/models/bookmark.model';
import { Tag } from '../../../core/models/tag.model';
import { SettingsStore } from '../../../core/settings-store';
import { BookmarkCard } from './bookmark-card';

const SAMPLE_TAGS: Tag[] = [
  {
    id: 'tag-css',
    label: 'css',
    description: '',
    isCollection: false,
    createdAt: 1765000000000,
    updatedAt: 1765000000000,
    deletedAt: null,
  },
  {
    id: 'tag-design',
    label: 'Design Gems',
    description: 'Curated design links',
    isCollection: true,
    createdAt: 1765000000000,
    updatedAt: 1765000000000,
    deletedAt: null,
  },
];

const SAMPLE_BOOKMARK: Bookmark = {
  id: 'bm-1',
  url: 'https://open-props.style/',
  title: 'Open Props',
  description: 'Sub-atomic styles',
  tagIds: ['tag-css', 'tag-design'],
  removedTagIds: [],
  createdAt: 1765000000000,
  updatedAt: 1765000000000,
  deletedAt: null,
  usage: { 'device-1': 3 },
};

describe('BookmarkCard', () => {
  let component: BookmarkCard;
  let fixture: ComponentFixture<BookmarkCard>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [BookmarkCard],
    }).compileComponents();

    fixture = TestBed.createComponent(BookmarkCard);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('bookmark', SAMPLE_BOOKMARK);
    fixture.componentRef.setInput('tags', SAMPLE_TAGS);
    fixture.componentRef.setInput('deviceId', 'device-1');
    await fixture.whenStable();
  });

  it('renders title, host, tags, collections, and visit badge', () => {
    expect(component).toBeTruthy();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Open Props');
    expect(el.textContent).toContain('open-props.style');
    expect(el.textContent).toContain('css');
    expect(el.textContent).not.toContain('#css');
    expect(el.textContent).toContain('Design Gems');
    expect(el.textContent).toContain('3 visits');
  });

  it('renders rounded preview image and favicon with no-referrer and falls back to SVG placeholders', async () => {
    fixture.componentRef.setInput('bookmark', {
      ...SAMPLE_BOOKMARK,
      imageUrl: 'https://open-props.style/og.png',
      iconUrl: 'https://open-props.style/favicon.svg',
    });
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const img = el.querySelector('img.thumb-img') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(img.getAttribute('loading')).toBe('lazy');

    // Simulate broken preview image -> switches to inline SVG placeholder
    img.dispatchEvent(new Event('error'));
    await fixture.whenStable();
    expect(el.querySelector('img.thumb-img')).toBeNull();
    expect(el.querySelector('.thumb-placeholder svg')).toBeTruthy();

    // Disabling preview images hides external thumbnail and uses SVG favicon placeholder
    const settings = TestBed.inject(SettingsStore);
    settings.setShowPreviewImages(false);
    await fixture.whenStable();
    expect(el.querySelector('.card-thumb')).toBeNull();
    expect(el.querySelector('img.bookmark-favicon')).toBeNull();
    expect(el.querySelector('.favicon-placeholder')).toBeTruthy();
    settings.setShowPreviewImages(true);
  });

  it('shows distinct offline SVG placeholders when offline', async () => {
    fixture.componentRef.setInput('bookmark', {
      ...SAMPLE_BOOKMARK,
      imageUrl: 'https://open-props.style/og.png',
    });
    globalThis.dispatchEvent(new Event('offline'));
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('img.thumb-img')).toBeNull();
    expect(el.querySelector('.thumb-placeholder.is-offline')).toBeTruthy();
    expect(el.querySelector('.favicon-placeholder.is-offline')).toBeTruthy();

    globalThis.dispatchEvent(new Event('online'));
    await fixture.whenStable();
    expect(el.querySelector('img.thumb-img')).toBeTruthy();
  });
});

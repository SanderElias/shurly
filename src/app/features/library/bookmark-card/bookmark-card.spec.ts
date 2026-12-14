import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Bookmark } from '../../../core/models/bookmark.model';
import { Tag } from '../../../core/models/tag.model';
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
});

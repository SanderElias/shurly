import { ComponentFixture, TestBed } from '@angular/core/testing';
import { LibraryStore } from '../../../core/library-store';
import { TagsPage } from './tags';

describe('TagsPage', () => {
  let component: TagsPage;
  let fixture: ComponentFixture<TagsPage>;
  let store: LibraryStore;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TagsPage],
    }).compileComponents();

    store = TestBed.inject(LibraryStore);
    await store.whenReady;

    fixture = TestBed.createComponent(TagsPage);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('lists regular tags and excludes collections', async () => {
    expect(component).toBeTruthy();

    await store.addTag({ label: 'angular', description: 'Framework docs', isCollection: false });
    await store.addTag({ label: 'Work', description: 'Team links', isCollection: true });
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('angular');
    expect(text).toContain('Framework docs');
    expect(text).not.toContain('Work');
  });

  it('deletes a regular tag when clicking Delete', async () => {
    const tag = await store.addTag({
      label: 'css',
      description: 'Styles & layout',
      isCollection: false,
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const deleteBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Delete css"]');
    expect(deleteBtn).toBeTruthy();

    deleteBtn!.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(store.getTagById(tag.id)).toBeUndefined();
  });
});

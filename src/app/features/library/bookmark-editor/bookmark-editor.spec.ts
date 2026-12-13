import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BookmarkEditor } from './bookmark-editor';

describe('BookmarkEditor', () => {
  let component: BookmarkEditor;
  let fixture: ComponentFixture<BookmarkEditor>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [BookmarkEditor],
    }).compileComponents();

    fixture = TestBed.createComponent(BookmarkEditor);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});

import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CollectionEditor } from './collection-editor';

describe('CollectionEditor', () => {
  let component: CollectionEditor;
  let fixture: ComponentFixture<CollectionEditor>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CollectionEditor],
    }).compileComponents();

    fixture = TestBed.createComponent(CollectionEditor);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});

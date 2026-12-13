import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { ShareTarget } from './share-target';

describe('ShareTarget', () => {
  let component: ShareTarget;
  let fixture: ComponentFixture<ShareTarget>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ShareTarget],
      providers: [provideRouter([])],
    }).compileComponents();

    fixture = TestBed.createComponent(ShareTarget);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});

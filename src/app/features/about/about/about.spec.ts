import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { About } from './about';

describe('About', () => {
  let component: About;
  let fixture: ComponentFixture<About>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [About],
      providers: [provideRouter([])],
    }).compileComponents();

    fixture = TestBed.createComponent(About);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('renders prior art, design principles, and GitHub links', () => {
    expect(component).toBeTruthy();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('del.icio.us');
    expect(el.textContent).toContain('Browser-first & local-first');
    expect(el.querySelector('a[href="https://github.com/SanderElias/shurly"]')).toBeTruthy();
    expect(
      el.querySelector('a[href="https://github.com/SanderElias/shurly/issues/new/choose"]'),
    ).toBeTruthy();
  });
});

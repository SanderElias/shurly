import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BeforeInstallPromptEvent } from '../../../core/pwa-install';
import { Tools } from './tools';

describe('Tools', () => {
  let component: Tools;
  let fixture: ComponentFixture<Tools>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [Tools],
    }).compileComponents();

    fixture = TestBed.createComponent(Tools);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('renders an Install ShURLy button when beforeinstallprompt is captured and switches to Installed after acceptance', async () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Install ShURLy');

    const promptEvent = new Event('beforeinstallprompt', {
      cancelable: true,
    }) as BeforeInstallPromptEvent;
    Object.defineProperty(promptEvent, 'platforms', { value: ['web'] });
    Object.defineProperty(promptEvent, 'userChoice', {
      value: Promise.resolve({ outcome: 'accepted', platform: 'web' }),
    });
    promptEvent.prompt = async () => {};

    window.dispatchEvent(promptEvent);
    fixture.detectChanges();

    const installBtn = Array.from(el.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Install ShURLy'),
    );
    expect(installBtn).toBeTruthy();

    installBtn!.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.textContent).toContain('Installed');
    expect(el.textContent).toContain('ShURLy is being installed on this device.');
  });
});

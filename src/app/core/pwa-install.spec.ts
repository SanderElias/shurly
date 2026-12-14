import { TestBed } from '@angular/core/testing';
import {
  BeforeInstallPromptEvent,
  PwaInstallService,
  detectPwaPlatform,
} from './pwa-install';

function createBeforeInstallPromptEvent(
  outcome: 'accepted' | 'dismissed',
): BeforeInstallPromptEvent & { promptCalled: boolean } {
  const event = new Event('beforeinstallprompt', { cancelable: true }) as BeforeInstallPromptEvent & {
    promptCalled: boolean;
  };
  event.promptCalled = false;
  Object.defineProperty(event, 'platforms', { value: ['web'] });
  Object.defineProperty(event, 'userChoice', {
    value: Promise.resolve({ outcome, platform: 'web' }),
  });
  event.prompt = async () => {
    event.promptCalled = true;
  };
  return event;
}

describe('detectPwaPlatform', () => {
  it('identifies iOS, Android, and desktop browsers accurately', () => {
    expect(
      detectPwaPlatform(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('ios');

    // iPadOS reports Macintosh UA with touch points > 1
    expect(
      detectPwaPlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        5,
      ),
    ).toBe('ios');

    expect(
      detectPwaPlatform(
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36',
      ),
    ).toBe('android-chromium');

    expect(
      detectPwaPlatform(
        'Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0',
      ),
    ).toBe('android-firefox');

    expect(
      detectPwaPlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        0,
      ),
    ).toBe('desktop-safari');

    expect(
      detectPwaPlatform(
        'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
      ),
    ).toBe('desktop-firefox');

    expect(
      detectPwaPlatform(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      ),
    ).toBe('desktop-chromium');
  });
});

describe('PwaInstallService', () => {
  let service: PwaInstallService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(PwaInstallService);
  });

  it('captures beforeinstallprompt and marks installed when accepted', async () => {
    expect(service.canPromptInstall()).toBe(false);

    const promptEvent = createBeforeInstallPromptEvent('accepted');
    window.dispatchEvent(promptEvent);

    expect(promptEvent.defaultPrevented).toBe(true);
    expect(service.canPromptInstall()).toBe(true);

    const outcome = await service.promptInstall();
    expect(promptEvent.promptCalled).toBe(true);
    expect(outcome).toBe('accepted');
    expect(service.isInstalled()).toBe(true);
    expect(service.canPromptInstall()).toBe(false);
  });

  it('clears the deferred prompt when dismissed without marking installed', async () => {
    const promptEvent = createBeforeInstallPromptEvent('dismissed');
    window.dispatchEvent(promptEvent);
    expect(service.canPromptInstall()).toBe(true);

    const outcome = await service.promptInstall();
    expect(outcome).toBe('dismissed');
    expect(service.isInstalled()).toBe(false);
    expect(service.canPromptInstall()).toBe(false);
  });

  it('updates installed state when appinstalled fires', () => {
    window.dispatchEvent(createBeforeInstallPromptEvent('dismissed'));
    expect(service.canPromptInstall()).toBe(true);

    window.dispatchEvent(new Event('appinstalled'));
    expect(service.isInstalled()).toBe(true);
    expect(service.canPromptInstall()).toBe(false);
  });
});

import { DOCUMENT } from '@angular/common';
import { DestroyRef, Service, computed, inject, signal } from '@angular/core';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: readonly string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt(): Promise<void>;
}

export type PwaPlatform =
  | 'android-chromium'
  | 'android-firefox'
  | 'android-other'
  | 'ios'
  | 'desktop-safari'
  | 'desktop-firefox'
  | 'desktop-chromium'
  | 'other';

export type InstallOutcome = 'accepted' | 'dismissed' | 'unavailable';

export function detectPwaPlatform(userAgent: string, maxTouchPoints = 0): PwaPlatform {
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1)) {
    return 'ios';
  }

  if (/Android/i.test(userAgent)) {
    if (/Firefox/i.test(userAgent)) {
      return 'android-firefox';
    }
    if (/Chrome|Chromium|EdgA|SamsungBrowser|OPR/i.test(userAgent)) {
      return 'android-chromium';
    }
    return 'android-other';
  }

  if (/Firefox/i.test(userAgent)) {
    return 'desktop-firefox';
  }

  if (/Safari/i.test(userAgent) && !/Chrome|Chromium|CriOS|Edg|OPR|Brave/i.test(userAgent)) {
    return 'desktop-safari';
  }

  if (/Chrome|Chromium|Edg|OPR/i.test(userAgent)) {
    return 'desktop-chromium';
  }

  return 'other';
}

function isRunningStandalone(win: Window | null): boolean {
  if (!win) {
    return false;
  }

  const nav = win.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) {
    return true;
  }

  return Boolean(
    win.matchMedia?.('(display-mode: standalone)')?.matches ||
      win.matchMedia?.('(display-mode: window-controls-overlay)')?.matches,
  );
}

@Service()
export class PwaInstallService {
  private readonly doc = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _deferredPrompt = signal<BeforeInstallPromptEvent | null>(null);
  private readonly _isInstalled = signal<boolean>(false);
  private readonly _isPrompting = signal<boolean>(false);
  private readonly _platform = signal<PwaPlatform>('other');

  readonly isInstalled = this._isInstalled.asReadonly();
  readonly isPrompting = this._isPrompting.asReadonly();
  readonly platform = this._platform.asReadonly();

  readonly canPromptInstall = computed(
    () => !this._isInstalled() && this._deferredPrompt() !== null,
  );

  readonly isAndroid = computed(() => {
    const p = this._platform();
    return p === 'android-chromium' || p === 'android-firefox' || p === 'android-other';
  });

  readonly isIos = computed(() => this._platform() === 'ios');

  constructor() {
    const win = this.doc.defaultView;
    if (!win) {
      return;
    }

    this._platform.set(
      detectPwaPlatform(win.navigator.userAgent ?? '', win.navigator.maxTouchPoints ?? 0),
    );
    this._isInstalled.set(isRunningStandalone(win));

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      this._deferredPrompt.set(event as BeforeInstallPromptEvent);
    };

    const onAppInstalled = () => {
      this._deferredPrompt.set(null);
      this._isInstalled.set(true);
    };

    win.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    win.addEventListener('appinstalled', onAppInstalled);

    const standaloneQuery = win.matchMedia?.('(display-mode: standalone)');
    const onDisplayModeChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        this._deferredPrompt.set(null);
        this._isInstalled.set(true);
      }
    };
    standaloneQuery?.addEventListener?.('change', onDisplayModeChange);

    this.destroyRef.onDestroy(() => {
      win.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      win.removeEventListener('appinstalled', onAppInstalled);
      standaloneQuery?.removeEventListener?.('change', onDisplayModeChange);
    });
  }

  async promptInstall(): Promise<InstallOutcome> {
    const promptEvent = this._deferredPrompt();
    if (!promptEvent || this._isInstalled()) {
      return 'unavailable';
    }

    this._isPrompting.set(true);
    this._deferredPrompt.set(null);

    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === 'accepted') {
        this._isInstalled.set(true);
      }
      return choice.outcome;
    } finally {
      this._isPrompting.set(false);
    }
  }
}

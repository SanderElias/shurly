import { OnDestroy, Service, signal } from '@angular/core';

@Service()
export class NetworkStatus implements OnDestroy {
  private readonly _isOnline = signal<boolean>(
    typeof globalThis.navigator?.onLine === 'boolean' ? globalThis.navigator.onLine : true,
  );

  readonly isOnline = this._isOnline.asReadonly();

  private readonly onOnline = () => this._isOnline.set(true);
  private readonly onOffline = () => this._isOnline.set(false);

  constructor() {
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('online', this.onOnline);
      globalThis.addEventListener('offline', this.onOffline);
    }
  }

  ngOnDestroy(): void {
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('online', this.onOnline);
      globalThis.removeEventListener('offline', this.onOffline);
    }
  }
}

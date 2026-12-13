import { DOCUMENT } from '@angular/common';
import { Service, effect, inject, signal } from '@angular/core';

export type ThemeMode = 'system' | 'light' | 'dark';

const STORAGE_KEY = 'shurly.theme';

@Service()
export class ThemeStore {
  private readonly doc = inject(DOCUMENT);
  private readonly _mode = signal<ThemeMode>(this.readInitialMode());

  readonly mode = this._mode.asReadonly();

  constructor() {
    effect(() => {
      const current = this._mode();
      const root = this.doc.documentElement;
      if (current === 'system') {
        root.removeAttribute('data-theme');
      } else {
        root.setAttribute('data-theme', current);
      }
      this.persistMode(current);
    });
  }

  setMode(mode: ThemeMode): void {
    this._mode.set(mode);
  }

  cycleMode(): void {
    const order: readonly ThemeMode[] = ['system', 'light', 'dark'];
    const nextIndex = (order.indexOf(this._mode()) + 1) % order.length;
    this._mode.set(order[nextIndex]);
  }

  private readInitialMode(): ThemeMode {
    try {
      const stored = globalThis.localStorage?.getItem(STORAGE_KEY);
      if (stored === 'light' || stored === 'dark' || stored === 'system') {
        return stored;
      }
    } catch {
      // Ignore storage errors in restricted browsing contexts.
    }
    return 'system';
  }

  private persistMode(mode: ThemeMode): void {
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, mode);
    } catch {
      // Ignore storage errors in restricted browsing contexts.
    }
  }
}

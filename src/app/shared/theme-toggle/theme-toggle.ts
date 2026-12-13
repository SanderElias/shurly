import { Component, computed, inject } from '@angular/core';
import { ThemeMode, ThemeStore } from '../../core/theme-store';

const LABELS: Record<ThemeMode, string> = {
  system: 'Auto',
  light: 'Light',
  dark: 'Dark',
};

const ICONS: Record<ThemeMode, string> = {
  system: '◐',
  light: '☀',
  dark: '☾',
};

@Component({
  selector: 'app-theme-toggle',
  styleUrl: './theme-toggle.css',
  templateUrl: './theme-toggle.html',
})
export class ThemeToggle {
  private readonly themeStore = inject(ThemeStore);

  protected readonly mode = this.themeStore.mode;
  protected readonly label = computed(() => LABELS[this.mode()]);
  protected readonly icon = computed(() => ICONS[this.mode()]);
  protected readonly ariaLabel = computed(
    () => `Color theme: ${LABELS[this.mode()]}. Click to switch theme.`,
  );

  protected cycleTheme(): void {
    this.themeStore.cycleMode();
  }
}

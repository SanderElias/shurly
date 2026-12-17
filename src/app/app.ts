import { NgOptimizedImage } from '@angular/common';
import { Component, inject } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { ThemeStore } from './core/theme-store';
import { LiveSyncBadge } from './shared/live-sync-badge/live-sync-badge';
import { ThemeToggle } from './shared/theme-toggle/theme-toggle';

@Component({
  selector: 'app-root',
  imports: [
    NgOptimizedImage,
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    LiveSyncBadge,
    ThemeToggle,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  // Eagerly instantiate ThemeStore so the saved theme applies immediately on boot.
  protected readonly themeStore = inject(ThemeStore);
}

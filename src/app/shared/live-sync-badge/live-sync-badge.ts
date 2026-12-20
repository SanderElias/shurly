import { Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PersonalLiveSyncService } from '../../core/sync/personal-live-sync';

@Component({
  selector: 'app-live-sync-badge',
  imports: [RouterLink],
  template: `
    @if (liveSync.isEnabled()) {
      <a
        class="live-sync-pill"
        [class]="'live-sync-pill is-' + tone()"
        routerLink="/tools"
        fragment="personal-sync"
        [attr.title]="tooltip()"
        [attr.aria-label]="tooltip()"
      >
        <span class="live-sync-dot" aria-hidden="true"></span>
        <span class="live-sync-text">{{ label() }}</span>
      </a>
    }
  `,
  styleUrl: './live-sync-badge.css',
})
export class LiveSyncBadge {
  protected readonly liveSync = inject(PersonalLiveSyncService);

  protected readonly label = computed(() => {
    switch (this.liveSync.status()) {
      case 'synced':
        return 'Synced';
      case 'syncing':
      case 'connecting':
        return 'Syncing';
      case 'waiting-server':
        return 'Standby';
      case 'offline':
        return 'Offline';
      case 'error':
        return 'Sync issue';
      default:
        return 'Live sync';
    }
  });

  protected readonly tone = computed<'ok' | 'busy' | 'warn' | 'error'>(() => {
    switch (this.liveSync.status()) {
      case 'synced':
        return 'ok';
      case 'syncing':
      case 'connecting':
        return 'busy';
      case 'error':
        return 'error';
      default:
        return 'warn';
    }
  });

  protected readonly tooltip = computed(() => {
    const err = this.liveSync.lastError();
    if (err && this.liveSync.status() === 'error') {
      return `Personal live sync error: ${err}`;
    }
    switch (this.liveSync.status()) {
      case 'synced':
        return 'Personal live sync: up to date with your sync server';
      case 'syncing':
        return 'Personal live sync: syncing changes…';
      case 'connecting':
        return 'Personal live sync: connecting to relay…';
      case 'waiting-server':
        return 'Personal live sync: waiting for your home sync server';
      case 'offline':
        return 'Personal live sync: offline (working locally)';
      default:
        return 'Personal live sync settings';
    }
  });
}

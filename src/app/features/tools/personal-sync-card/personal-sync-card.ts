import { DOCUMENT } from '@angular/common';
import { Component, computed, effect, inject, output, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormField, form, submit, validate } from '@angular/forms/signals';
import { ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';
import {
  SettingsStore,
  isValidCustomRelayUrl,
  isValidVaultSecret,
} from '../../../core/settings-store';
import { PersonalLiveSyncService } from '../../../core/sync/personal-live-sync';
import { generateVaultSecret } from '../../../core/sync/vault-crypto';
import {
  LiveSyncPairingInfo,
  buildLiveSyncPairingUrl,
  extractLiveSyncPairing,
  extractLiveSyncPairingFromHash,
} from '../../../core/sync/vault-pairing';
import { QrCode } from '../../../shared/qr-code/qr-code';

@Component({
  selector: 'app-personal-sync-card',
  imports: [FormField, QrCode],
  templateUrl: './personal-sync-card.html',
  styleUrl: './personal-sync-card.css',
})
export class PersonalSyncCard {
  protected readonly settings = inject(SettingsStore);
  protected readonly liveSync = inject(PersonalLiveSyncService);
  private readonly doc = inject(DOCUMENT);
  private readonly route = inject(ActivatedRoute, { optional: true });

  readonly copied = output<string>();

  private readonly routeFragment = toSignal(this.route?.fragment ?? of(null));
  private handledPairingSecret = '';

  protected readonly liveSyncMessage = signal('');
  protected readonly liveSyncError = signal('');
  protected readonly showLiveSyncSecret = signal(false);
  protected readonly pendingPairing = signal<LiveSyncPairingInfo | null>(null);

  protected readonly liveSyncModel = signal({
    enabled: this.settings.personalLiveSync()?.enabled ?? true,
    secret: this.settings.personalLiveSync()?.secret ?? '',
    customRelayUrl: this.settings.personalLiveSync()?.customRelayUrl ?? '',
  });

  protected readonly liveSyncForm = form(this.liveSyncModel, (schema) => {
    validate(schema.secret, ({ value }) => {
      const raw = value().trim();
      if (!raw) {
        return { kind: 'required', message: 'Enter or generate a sync secret.' };
      }
      const extracted = extractLiveSyncPairing(raw);
      return extracted && isValidVaultSecret(extracted.secret)
        ? undefined
        : {
            kind: 'invalidSecret',
            message: 'Enter a valid 24–128 character secret or paste a ShURLy pairing link.',
          };
    });
    validate(schema.customRelayUrl, ({ value }) =>
      isValidCustomRelayUrl(value())
        ? undefined
        : {
            kind: 'invalidRelay',
            message: 'Enter a valid wss:// relay URL (or ws://localhost for local dev).',
          },
    );
  });

  protected readonly statusLabel = computed(() => {
    switch (this.liveSync.status()) {
      case 'disabled':
        return 'Disabled';
      case 'connecting':
        return 'Connecting...';
      case 'waiting-server':
        return 'Waiting for server';
      case 'syncing':
        return 'Syncing...';
      case 'synced':
        return 'Synced';
      case 'offline':
        return 'Offline';
      case 'error':
        return 'Error';
      default:
        return 'Idle';
    }
  });

  protected readonly statusBadgeClass = computed(() => {
    switch (this.liveSync.status()) {
      case 'synced':
      case 'syncing':
        return 'badge badge--brand';
      case 'waiting-server':
      case 'offline':
      case 'connecting':
        return 'badge badge--changed';
      case 'error':
        return 'badge badge--danger';
      default:
        return 'badge badge--readonly';
    }
  });

  protected readonly pairingUrl = computed(() => {
    const profile = this.settings.personalLiveSync();
    if (!profile) {
      return '';
    }
    const origin = this.doc.location?.origin || 'https://shurly.selias.dev';
    return buildLiveSyncPairingUrl(origin, profile.secret, profile.customRelayUrl);
  });

  protected readonly serverCommand = computed(() => {
    const profile = this.settings.personalLiveSync();
    if (!profile) {
      return '';
    }
    const relayPrefix = profile.customRelayUrl ? `RELAYS=${profile.customRelayUrl} ` : '';
    return `SHURLY_SECRET=${profile.secret} ${relayPrefix}node extras/sync-peer/server.mjs`;
  });

  protected readonly maskedCommand = computed(() => {
    const profile = this.settings.personalLiveSync();
    if (!profile) {
      return '';
    }
    const relayPrefix = profile.customRelayUrl ? `RELAYS=${profile.customRelayUrl} ` : '';
    const masked = `${profile.secret.slice(0, 4)}…${profile.secret.slice(-4)}`;
    return `SHURLY_SECRET=${masked} ${relayPrefix}node extras/sync-peer/server.mjs`;
  });

  private readonly pairingFragmentEffect = effect(() => {
    const fragment = this.routeFragment() ?? this.doc.location?.hash ?? '';
    const pairing = extractLiveSyncPairingFromHash(fragment);
    if (!pairing || pairing.secret === this.handledPairingSecret) {
      return;
    }
    this.handledPairingSecret = pairing.secret;
    this.pendingPairing.set(pairing);
    try {
      const path = `${this.doc.location?.pathname ?? '/tools'}${this.doc.location?.search ?? ''}`;
      globalThis.window?.history?.replaceState?.(null, '', path);
    } catch {
      // Ignore restricted history APIs.
    }
  });

  protected generateSecret(): void {
    const secret = generateVaultSecret();
    this.liveSyncModel.update((m) => ({ ...m, secret, enabled: true }));
    this.liveSyncError.set('');
    this.liveSyncMessage.set('Generated a new 256-bit secret. Click Save to activate live sync.');
  }

  protected toggleShowSecret(): void {
    this.showLiveSyncSecret.update((v) => !v);
  }

  protected saveConfig(event: Event): void {
    event.preventDefault();
    this.liveSyncMessage.set('');
    this.liveSyncError.set('');

    submit(this.liveSyncForm, async () => {
      try {
        const model = this.liveSyncModel();
        const extracted = extractLiveSyncPairing(model.secret);
        if (!extracted) {
          throw new Error('Enter a valid 24–128 character secret or pairing link.');
        }
        const customRelayUrl = model.customRelayUrl.trim() || extracted.customRelayUrl;
        const saved = this.settings.savePersonalLiveSync({
          enabled: model.enabled,
          secret: extracted.secret,
          customRelayUrl,
        });
        this.liveSyncModel.set({
          enabled: saved.enabled,
          secret: saved.secret,
          customRelayUrl: saved.customRelayUrl,
        });
        this.pendingPairing.set(null);
        this.liveSyncMessage.set(
          saved.enabled
            ? 'Personal live sync saved and enabled.'
            : 'Personal live sync saved (currently paused).',
        );
      } catch (err) {
        this.liveSyncError.set(
          err instanceof Error ? err.message : 'Could not save live sync settings.',
        );
      }
    });
  }

  protected acceptPendingPairing(): void {
    const pairing = this.pendingPairing();
    if (!pairing) {
      return;
    }
    const saved = this.settings.savePersonalLiveSync({
      enabled: true,
      secret: pairing.secret,
      customRelayUrl: pairing.customRelayUrl,
    });
    this.liveSyncModel.set({
      enabled: saved.enabled,
      secret: saved.secret,
      customRelayUrl: saved.customRelayUrl,
    });
    this.pendingPairing.set(null);
    this.liveSyncError.set('');
    this.liveSyncMessage.set('Paired with your Personal Sync Server and enabled live sync.');
  }

  protected dismissPendingPairing(): void {
    this.pendingPairing.set(null);
  }

  protected async triggerSyncNow(): Promise<void> {
    this.liveSyncError.set('');
    this.liveSyncMessage.set('Checking with your sync server...');
    await this.liveSync.syncNow();
  }

  protected rotateSecret(): void {
    const rotated = this.settings.rotatePersonalLiveSyncSecret();
    this.liveSyncModel.set({
      enabled: rotated.enabled,
      secret: rotated.secret,
      customRelayUrl: rotated.customRelayUrl,
    });
    this.liveSyncError.set('');
    this.liveSyncMessage.set(
      'Rotated to a fresh secret. Update SHURLY_SECRET on your home server and re-pair your other devices.',
    );
  }

  protected clearConfig(): void {
    this.settings.clearPersonalLiveSync();
    this.liveSyncModel.set({ enabled: true, secret: '', customRelayUrl: '' });
    this.showLiveSyncSecret.set(false);
    this.pendingPairing.set(null);
    this.liveSyncError.set('');
    this.liveSyncMessage.set('Personal live sync removed from this device.');
  }

  protected async copyServerCommand(): Promise<void> {
    const cmd = this.serverCommand();
    if (!cmd) return;
    await this.copyText(cmd, 'Sync peer command copied! Run it on your home server (Node.js 22+).');
  }

  protected async copyPairingLink(): Promise<void> {
    const url = this.pairingUrl();
    if (!url) return;
    await this.copyText(
      url,
      'Pairing link copied! Open it on another device to connect it to your sync server.',
    );
  }

  private async copyText(text: string, message: string): Promise<void> {
    try {
      await globalThis.navigator?.clipboard?.writeText(text);
      this.copied.emit(message);
    } catch {
      this.copied.emit('Copy failed — select and copy manually.');
    }
  }
}

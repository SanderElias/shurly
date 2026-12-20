import { DestroyRef, Signal, signal } from '@angular/core';
import { randomVaultNonce } from './vault-crypto';

export interface TabLeaderStatusMessage<TStatus> {
  readonly type: 'status' | 'sync-now';
  readonly tabId: string;
  readonly payload?: TStatus;
}

export interface TabLeaderHandle<TStatus> {
  readonly isLeader: Signal<boolean>;
  acquire(): void;
  release(): void;
  broadcastStatus(payload: TStatus): void;
  requestSyncFromLeader(): void;
}

/**
 * Coordinates single-socket leadership across multiple open browser tabs using the
 * native Web Locks API + BroadcastChannel, releasing leadership automatically on
 * destroy or when the tab hides/goes offline.
 */
export function createTabLeader<TStatus>(options: {
  readonly lockName: string;
  readonly channelName: string;
  readonly destroyRef: DestroyRef;
  readonly shouldLead: () => boolean;
  readonly onBecomeLeader: () => void;
  readonly onStatusFromLeader: (payload: TStatus) => void;
  readonly onSyncNowRequested: () => void;
}): TabLeaderHandle<TStatus> {
  const tabId = randomVaultNonce();
  const _isLeader = signal(false);
  const channel =
    typeof globalThis.BroadcastChannel === 'function'
      ? new BroadcastChannel(options.channelName)
      : null;

  let destroyed = false;
  let requestToken = 0;
  let releaseLock: (() => void) | null = null;

  if (channel) {
    channel.onmessage = (event: MessageEvent) => {
      const msg = event.data as TabLeaderStatusMessage<TStatus> | null;
      if (!msg || msg.tabId === tabId) {
        return;
      }
      if (msg.type === 'status' && !_isLeader() && msg.payload !== undefined) {
        options.onStatusFromLeader(msg.payload);
      } else if (msg.type === 'sync-now' && _isLeader()) {
        options.onSyncNowRequested();
      }
    };
  }

  const release = (): void => {
    requestToken++;
    if (releaseLock) {
      releaseLock();
    } else {
      _isLeader.set(false);
    }
  };

  const acquire = (): void => {
    if (destroyed || _isLeader()) {
      return;
    }

    const locks = (
      globalThis.navigator as Navigator & {
        locks?: { request: (name: string, cb: () => Promise<void>) => Promise<void> };
      }
    )?.locks;

    if (!locks || typeof locks.request !== 'function') {
      _isLeader.set(true);
      options.onBecomeLeader();
      return;
    }

    const token = ++requestToken;
    void locks
      .request(options.lockName, async () => {
        if (destroyed || token !== requestToken || !options.shouldLead()) {
          return;
        }
        _isLeader.set(true);
        options.onBecomeLeader();
        await new Promise<void>((resolve) => {
          releaseLock = () => {
            releaseLock = null;
            _isLeader.set(false);
            resolve();
          };
        });
      })
      .catch(() => {
        if (!destroyed && token === requestToken && options.shouldLead()) {
          _isLeader.set(true);
          options.onBecomeLeader();
        }
      });
  };

  const broadcastStatus = (payload: TStatus): void => {
    if (!_isLeader() || !channel) {
      return;
    }
    try {
      channel.postMessage({
        type: 'status',
        tabId,
        payload,
      } satisfies TabLeaderStatusMessage<TStatus>);
    } catch {
      // Ignore closed channel during teardown.
    }
  };

  const requestSyncFromLeader = (): void => {
    if (!channel) {
      return;
    }
    try {
      channel.postMessage({
        type: 'sync-now',
        tabId,
      } satisfies TabLeaderStatusMessage<TStatus>);
    } catch {
      // Ignore closed channel during teardown.
    }
  };

  options.destroyRef.onDestroy(() => {
    destroyed = true;
    release();
    channel?.close();
  });

  return {
    isLeader: _isLeader.asReadonly(),
    acquire,
    release,
    broadcastStatus,
    requestSyncFromLeader,
  };
}

/**
 * Registers foreground/network lifecycle listeners and unsubscribes them via DestroyRef.
 */
export function bindBrowserLifecycle(
  doc: Document,
  destroyRef: DestroyRef,
  handlers: {
    readonly onVisibilityChange: () => void;
    readonly onOnline: () => void;
    readonly onOffline: () => void;
    readonly onPageHide: () => void;
  },
): void {
  doc.addEventListener?.('visibilitychange', handlers.onVisibilityChange);
  globalThis.window?.addEventListener?.('online', handlers.onOnline);
  globalThis.window?.addEventListener?.('offline', handlers.onOffline);
  globalThis.window?.addEventListener?.('pagehide', handlers.onPageHide);

  destroyRef.onDestroy(() => {
    doc.removeEventListener?.('visibilitychange', handlers.onVisibilityChange);
    globalThis.window?.removeEventListener?.('online', handlers.onOnline);
    globalThis.window?.removeEventListener?.('offline', handlers.onOffline);
    globalThis.window?.removeEventListener?.('pagehide', handlers.onPageHide);
  });
}

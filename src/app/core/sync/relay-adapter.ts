/**
 * Pluggable stateless relay abstraction for E2EE WebRTC signaling.
 *
 * Today: MqttRelayAdapter (zero-dependency MQTT v3.1.1 over WebSocket).
 * Next:  TorrentRelayAdapter (WebTorrent WSS trackers) plugs straight into
 *        the same RelayAdapter[] pool with zero changes to SyncSession or UI.
 */

export type RelayProtocolKind = 'mqtt' | 'torrent';

export interface RelayEndpoint {
  readonly protocol: RelayProtocolKind;
  readonly url: string;
}

export interface RelayRoomConnection {
  readonly endpoint: RelayEndpoint;
  readonly ready: Promise<void>;
  readonly isReady: boolean;
  publish(payload: string): void;
  close(): void;
}

export interface RelayAdapter {
  readonly protocol: RelayProtocolKind;
  readonly label: string;
  connectRoom(
    endpoint: RelayEndpoint,
    roomId: string,
    onMessage: (payload: string) => void,
  ): RelayRoomConnection;
}

export const DEFAULT_RELAY_ENDPOINTS: readonly RelayEndpoint[] = [
  { protocol: 'mqtt', url: 'wss://broker.emqx.io:8084/mqtt' },
  { protocol: 'mqtt', url: 'wss://broker.hivemq.com:8884/mqtt' },
  { protocol: 'mqtt', url: 'wss://test.mosquitto.org:8081/mqtt' },
];

/**
 * Races multiple independent public relays in parallel for a single encrypted room.
 * Resolves `ready` as soon as AT LEAST ONE relay connects and subscribes, while
 * continuing to publish/receive across every healthy relay in the pool.
 */
export class RelayPool {
  private readonly connections: RelayRoomConnection[] = [];
  private closed = false;
  readonly ready: Promise<void>;

  constructor(
    endpoints: readonly RelayEndpoint[],
    adapters: readonly RelayAdapter[],
    roomId: string,
    onMessage: (payload: string) => void,
    connectTimeoutMs = 8000,
  ) {
    const adapterMap = new Map(adapters.map((adapter) => [adapter.protocol, adapter]));

    for (const endpoint of endpoints) {
      const adapter = adapterMap.get(endpoint.protocol);
      if (!adapter) {
        continue;
      }
      this.connections.push(adapter.connectRoom(endpoint, roomId, onMessage));
    }

    if (this.connections.length === 0) {
      this.ready = Promise.reject(new Error('No supported signaling relays are configured.'));
      return;
    }

    this.ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      let failedCount = 0;
      const total = this.connections.length;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(
            new Error(
              'Could not reach any public signaling relay (check your internet connection or use the Manual Code fallback).',
            ),
          );
        }
      }, connectTimeoutMs);

      for (const conn of this.connections) {
        conn.ready.then(
          () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve();
            }
          },
          () => {
            failedCount++;
            if (!settled && failedCount >= total) {
              settled = true;
              clearTimeout(timer);
              reject(
                new Error(
                  'All configured signaling relays failed to connect. Try again or use the Manual Code fallback.',
                ),
              );
            }
          },
        );
      }
    });
  }

  get connectedUrls(): string[] {
    return this.connections.filter((c) => c.isReady).map((c) => c.endpoint.url);
  }

  publish(payload: string): void {
    if (this.closed) {
      return;
    }
    for (const conn of this.connections) {
      if (conn.isReady) {
        try {
          conn.publish(payload);
        } catch {
          // Other healthy relays in the pool still carry the message.
        }
      }
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const conn of this.connections) {
      try {
        conn.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

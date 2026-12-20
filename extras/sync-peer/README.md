# ShURLy Personal Sync Peer (Optional)

A tiny, zero-dependency Node.js companion daemon that keeps an always-on, **end-to-end encrypted** copy of your Personal Library on your own hardware (Raspberry Pi, NAS, home PC, or VPS).

Because it connects **outbound** over `wss://` using ShURLy's existing zero-knowledge MQTT relay pool, it requires **no open ports, no TLS certificates, no reverse proxy, and no DNS setup** — and works seamlessly from `https://shurly.selias.dev` on both desktop and mobile.

## Requirements

- **Node.js 22+** (uses built-in `WebSocket`, `crypto.subtle`, and `node:fs` — zero npm packages).

## Quick start

1. Open ShURLy → **Tools & Import** → **Personal Sync Server** and click **Generate secret** (or copy your existing secret).
2. Run the sync peer on your home machine:

```bash
SHURLY_SECRET=<your-secret> node extras/sync-peer/server.mjs
```

3. Pair any additional devices by scanning the QR code or opening the pairing link from **Tools & Import**.

## Environment variables

| Variable             | Default                                   | Description                                                                 |
| -------------------- | ----------------------------------------- | --------------------------------------------------------------------------- |
| `SHURLY_SECRET`      | _(required unless `SHURLY_SECRET_FILE`)_  | 256-bit Personal Sync secret from ShURLy Tools. Never logged by the daemon. |
| `SHURLY_SECRET_FILE` | _(optional)_                              | Path to a file containing `SHURLY_SECRET` (useful with Docker/systemd).     |
| `DATA_DIR`           | `./data`                                  | Directory where encrypted vault files (`vault-*.json` + `.bak`) are stored. |
| `RELAYS`             | ShURLy default public WSS MQTT relay pool | Optional comma-separated list of custom `wss://` MQTT broker URLs.          |
| `MAX_VAULT_BYTES`    | `5242880` (5 MiB)                         | Maximum encrypted snapshot size accepted by the server.                     |

## How privacy & battery work

- **Encrypted in transit & on disk (trusted personal peer)**: Your browser compresses and encrypts your personal snapshot with `AES-256-GCM` before sending it. Public MQTT relays are strictly zero-knowledge (they never see `SHURLY_SECRET` or plaintext). The sync peer itself is intended to run on hardware you control; it holds `SHURLY_SECRET` for room authentication and stores the encrypted blob verbatim on disk without parsing your bookmarks.
- **Battery-friendly**: ShURLy only connects while the app is open in the foreground and closes the socket as soon as you switch away or lock your phone. When you reopen ShURLy (or come back online), it compares a short state hash and only transfers data if something actually changed.

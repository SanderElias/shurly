import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_MQTT_PACKET_BYTES, MqttBrokerConnection, MqttPacketReader } from './mqtt-client.mjs';
import { SyncPeerDaemon, VaultStore, deriveVaultRoomId } from './server.mjs';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shurly-sync-peer-test-'));
}

test('VaultStore persists atomically and recovers from .bak if primary file is corrupted', () => {
  const dir = createTempDir();
  try {
    const store = new VaultStore(dir);
    const roomId = 'a'.repeat(64);

    assert.deepEqual(store.get(roomId), { rev: 0, stateHash: '', blob: null, updatedAt: 0 });

    store.put(roomId, { rev: 1, stateHash: 'h1', blob: 'vg1.aaa.bbb', updatedAt: 1000 });
    store.put(roomId, { rev: 2, stateHash: 'h2', blob: 'vg1.ccc.ddd', updatedAt: 2000 });

    const reloaded = new VaultStore(dir);
    assert.equal(reloaded.get(roomId).rev, 2);
    assert.equal(reloaded.get(roomId).blob, 'vg1.ccc.ddd');

    // Corrupt primary vault file and verify automatic fallback to .bak (rev 1)
    const primaryFile = reloaded.vaultFilePath(roomId);
    fs.writeFileSync(primaryFile, '{corrupted json', 'utf8');

    const recovered = new VaultStore(dir);
    assert.equal(recovered.get(roomId).rev, 1);
    assert.equal(recovered.get(roomId).blob, 'vg1.aaa.bbb');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SyncPeerDaemon handles hello, CAS push/ack, conflict stream, and size limit over MQTT', async () => {
  const dir = createTempDir();
  const secret = 'test-secret-abcdefghijklmnopqrstuvwxyz0123456';
  const roomId = await deriveVaultRoomId(secret);
  const expectedTopic = `shurly/v1/${roomId}`;

  // Minimal in-memory MQTT broker for unit testing the daemon's real WebSocket codec
  const subscribers = new Map();
  const textDecoder = new TextDecoder();

  function createFakeWebSocket(url) {
    const listeners = new Map();
    const clientTopics = new Set();
    const ws = {
      url,
      readyState: 0,
      binaryType: 'arraybuffer',
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      emit(type, event) {
        for (const fn of listeners.get(type) ?? []) fn(event);
      },
      send(data) {
        const buf = new Uint8Array(data);
        const type = (buf[0] & 0xf0) >> 4;
        if (type === 1) {
          ws.emit('message', { data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer });
        } else if (type === 8) {
          // Decode remaining length (1-2 bytes sufficient for test topics)
          let idx = 1;
          while (buf[idx] & 0x80) idx++;
          idx++;
          const pidHi = buf[idx];
          const pidLo = buf[idx + 1];
          const topicLen = (buf[idx + 2] << 8) | buf[idx + 3];
          const topic = textDecoder.decode(buf.subarray(idx + 4, idx + 4 + topicLen));
          if (!subscribers.has(topic)) subscribers.set(topic, new Set());
          subscribers.get(topic).add(ws);
          clientTopics.add(topic);
          ws.emit('message', { data: new Uint8Array([0x90, 0x03, pidHi, pidLo, 0x00]).buffer });
        } else if (type === 3) {
          let idx = 1;
          while (buf[idx] & 0x80) idx++;
          idx++;
          const topicLen = (buf[idx] << 8) | buf[idx + 1];
          const topic = textDecoder.decode(buf.subarray(idx + 2, idx + 2 + topicLen));
          for (const sub of subscribers.get(topic) ?? []) {
            sub.emit('message', { data: buf.slice().buffer });
          }
        }
      },
      close() {
        ws.readyState = 3;
        for (const t of clientTopics) subscribers.get(t)?.delete(ws);
        ws.emit('close', {});
      },
    };
    queueMicrotask(() => {
      ws.readyState = 1;
      ws.emit('open', {});
    });
    return ws;
  }

  const silentLogger = { info() {}, warn() {}, error() {} };
  const daemon = new SyncPeerDaemon({
    vaults: [{ secret, role: 'personal' }],
    dataDir: dir,
    relays: ['wss://test.local/mqtt'],
    maxVaultBytes: 64,
    logger: silentLogger,
    createWebSocket: createFakeWebSocket,
  });

  try {
    await daemon.start();
    await new Promise((r) => setTimeout(r, 30));

    // Attach a fake client socket to the same in-memory broker
    const receivedEnvelopes = [];
    const keyMaterial = await globalThis.crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`shurly:vault:key:v1:${secret}`),
    );
    const aesKey = await globalThis.crypto.subtle.importKey(
      'raw',
      keyMaterial,
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt'],
    );

    async function encrypt(obj) {
      const iv = new Uint8Array(12);
      globalThis.crypto.getRandomValues(iv);
      const ct = await globalThis.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        aesKey,
        new TextEncoder().encode(JSON.stringify(obj)),
      );
      return `v1.${Buffer.from(iv).toString('base64url')}.${Buffer.from(ct).toString('base64url')}`;
    }

    async function decrypt(str) {
      const [, ivB64, ctB64] = str.split('.');
      const pt = await globalThis.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: Buffer.from(ivB64, 'base64url') },
        aesKey,
        Buffer.from(ctB64, 'base64url'),
      );
      return JSON.parse(new TextDecoder().decode(pt));
    }

    function encodePublish(topic, payload) {
      const t = new TextEncoder().encode(topic);
      const p = new TextEncoder().encode(payload);
      const body = new Uint8Array(2 + t.length + p.length);
      body[0] = (t.length >> 8) & 0xff;
      body[1] = t.length & 0xff;
      body.set(t, 2);
      body.set(p, 2 + t.length);
      const rem = [];
      let n = body.length;
      do {
        let b = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) b |= 0x80;
        rem.push(b);
      } while (n > 0);
      const pkt = new Uint8Array(1 + rem.length + body.length);
      pkt[0] = 0x30;
      pkt.set(rem, 1);
      pkt.set(body, 1 + rem.length);
      return pkt;
    }

    const clientWs = createFakeWebSocket('wss://test.local/mqtt');
    clientWs.addEventListener('message', async (ev) => {
      const buf = new Uint8Array(ev.data);
      if ((buf[0] & 0xf0) >> 4 !== 3) return;
      let idx = 1;
      while (buf[idx] & 0x80) idx++;
      idx++;
      const tLen = (buf[idx] << 8) | buf[idx + 1];
      const payload = new TextDecoder().decode(buf.subarray(idx + 2 + tLen));
      const env = await decrypt(payload);
      if (env.fromId !== 'client-test') receivedEnvelopes.push(env);
    });

    // Subscribe client
    const tBytes = new TextEncoder().encode(expectedTopic);
    const subBody = new Uint8Array(2 + 2 + tBytes.length + 1);
    subBody[0] = 0;
    subBody[1] = 1;
    subBody[2] = (tBytes.length >> 8) & 0xff;
    subBody[3] = tBytes.length & 0xff;
    subBody.set(tBytes, 4);
    subBody[4 + tBytes.length] = 0;
    const subPkt = new Uint8Array(2 + subBody.length);
    subPkt[0] = 0x82;
    subPkt[1] = subBody.length;
    subPkt.set(subBody, 2);
    clientWs.send(subPkt);

    // 1. Send vault-hello -> expect vault-state rev 0
    clientWs.send(
      encodePublish(
        expectedTopic,
        await encrypt({
          version: 1,
          msgId: 'h1',
          type: 'vault-hello',
          fromId: 'client-test',
          deviceId: 'dev-1',
          stateHash: 'abc',
          knownRev: 0,
        }),
      ),
    );

    await new Promise((r) => setTimeout(r, 40));
    const state0 = receivedEnvelopes.find((e) => e.type === 'vault-state');
    assert.ok(state0, 'expected vault-state reply');
    assert.equal(state0.rev, 0);
    assert.equal(state0.hasBlob, false);

    // 2. Push baseRev 0 -> expect vault-push-ack rev 1 and persisted disk file
    clientWs.send(
      encodePublish(
        expectedTopic,
        await encrypt({
          version: 1,
          msgId: 'p1',
          type: 'vault-chunk',
          fromId: 'client-test',
          toId: state0.serverId,
          transferId: 'tx-1',
          kind: 'push',
          index: 0,
          total: 1,
          data: 'vg1.iv.ciphertext',
          meta: { requestId: 'req-1', baseRev: 0, stateHash: 'hash-1', updatedAt: 1234 },
        }),
      ),
    );

    await new Promise((r) => setTimeout(r, 50));
    const ack1 = receivedEnvelopes.find((e) => e.type === 'vault-push-ack');
    assert.ok(ack1, 'expected vault-push-ack');
    assert.equal(ack1.rev, 1);
    assert.equal(daemon.store.get(roomId).rev, 1);

    // 3. Stale push baseRev 0 -> expect vault-push-conflict + pull chunk of rev 1
    clientWs.send(
      encodePublish(
        expectedTopic,
        await encrypt({
          version: 1,
          msgId: 'p2',
          type: 'vault-chunk',
          fromId: 'client-test',
          toId: state0.serverId,
          transferId: 'tx-2',
          kind: 'push',
          index: 0,
          total: 1,
          data: 'vg1.stale.data',
          meta: { requestId: 'req-2', baseRev: 0, stateHash: 'hash-stale', updatedAt: 1235 },
        }),
      ),
    );

    await new Promise((r) => setTimeout(r, 50));
    const conflict = receivedEnvelopes.find((e) => e.type === 'vault-push-conflict');
    assert.ok(conflict, 'expected vault-push-conflict');
    assert.equal(conflict.rev, 1);
    const pullChunk = receivedEnvelopes.find((e) => e.type === 'vault-chunk' && e.kind === 'pull');
    assert.ok(pullChunk, 'expected pull chunk behind conflict');
    assert.equal(pullChunk.data, 'vg1.iv.ciphertext');

    // 4. Oversized push (> 64 bytes) -> expect vault-error payload-too-large
    clientWs.send(
      encodePublish(
        expectedTopic,
        await encrypt({
          version: 1,
          msgId: 'p3',
          type: 'vault-chunk',
          fromId: 'client-test',
          toId: state0.serverId,
          transferId: 'tx-big',
          kind: 'push',
          index: 0,
          total: 1,
          data: 'x'.repeat(100),
          meta: { requestId: 'req-big', baseRev: 1, stateHash: 'hash-big', updatedAt: 1236 },
        }),
      ),
    );

    await new Promise((r) => setTimeout(r, 50));
    const errEnv = receivedEnvelopes.find((e) => e.type === 'vault-error');
    assert.ok(errEnv, 'expected vault-error for oversized payload');
    assert.equal(errEnv.code, 'payload-too-large');

    // 5. Malicious unbounded chunk total -> rejected safely without RangeError or crash
    clientWs.send(
      encodePublish(
        expectedTopic,
        await encrypt({
          version: 1,
          msgId: 'p4',
          type: 'vault-chunk',
          fromId: 'client-test',
          toId: state0.serverId,
          transferId: 'tx-huge-total',
          kind: 'push',
          index: 0,
          total: 100_000_000,
          data: 'x',
          meta: { requestId: 'req-huge', baseRev: 1, stateHash: 'hash-huge', updatedAt: 1237 },
        }),
      ),
    );

    await new Promise((r) => setTimeout(r, 50));
    const chunkErr = receivedEnvelopes.find(
      (e) => e.type === 'vault-error' && e.requestId === 'req-huge',
    );
    assert.ok(chunkErr, 'expected vault-error for unbounded chunk total');
    assert.equal(chunkErr.code, 'inconsistent-chunk');
  } finally {
    daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MqttPacketReader and MqttBrokerConnection reject oversized MQTT frames and close cleanly', async () => {
  // 1. Remaining length advertising 1 MiB (0x80, 0x80, 0x40 => 1,048,576 bytes) rejects immediately
  const reader = new MqttPacketReader();
  const hugeHeader = new Uint8Array([0x30, 0x80, 0x80, 0x40]);
  assert.throws(() => reader.push(hugeHeader), /exceeds maximum size/i);
  assert.equal(reader.buffer.length, 0);

  // 2. Buffered chunks exceeding MAX_MQTT_PACKET_BYTES reject before concatenating
  const chunkReader = new MqttPacketReader();
  const halfCap = new Uint8Array(MAX_MQTT_PACKET_BYTES / 2 + 16);
  // First chunk advertises a valid remaining length just under MAX_MQTT_PACKET_BYTES so it stays buffered
  const validRemLen = MAX_MQTT_PACKET_BYTES - 16;
  halfCap[0] = 0x30;
  halfCap[1] = (validRemLen & 0x7f) | 0x80;
  halfCap[2] = ((validRemLen >> 7) & 0x7f) | 0x80;
  halfCap[3] = (validRemLen >> 14) & 0x7f;
  assert.deepEqual(chunkReader.push(halfCap), []);
  assert.throws(
    () => chunkReader.push(new Uint8Array(MAX_MQTT_PACKET_BYTES / 2 + 16)),
    /exceeds maximum size/i,
  );
  assert.equal(chunkReader.buffer.length, 0);

  // 3. MqttBrokerConnection closes the socket cleanly when an oversized remaining length arrives
  let closeCalls = 0;
  let activeWs = null;
  const delivered = [];
  const silentLogger = { info() {}, warn() {}, error() {} };

  function createFakeWs() {
    const listeners = new Map();
    const ws = {
      readyState: 0,
      binaryType: 'arraybuffer',
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      emit(type, event) {
        for (const fn of listeners.get(type) ?? []) fn(event);
      },
      send(data) {
        const buf = new Uint8Array(data);
        const type = (buf[0] & 0xf0) >> 4;
        if (type === 1) {
          ws.emit('message', { data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer });
        } else if (type === 8) {
          ws.emit('message', { data: new Uint8Array([0x90, 0x03, 0x00, 0x01, 0x00]).buffer });
        }
      },
      close() {
        closeCalls += 1;
        ws.readyState = 3;
        ws.emit('close', {});
      },
    };
    activeWs = ws;
    queueMicrotask(() => {
      ws.readyState = 1;
      ws.emit('open', {});
    });
    return ws;
  }

  let readyCount = 0;
  const conn = new MqttBrokerConnection(
    'wss://test.local/mqtt',
    'shurly/v1/test-room',
    (payload) => delivered.push(payload),
    () => {
      readyCount += 1;
    },
    silentLogger,
    createFakeWs,
  );

  try {
    conn.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readyCount, 1);
    assert.equal(conn.isReady, true);

    // Inject a 4-byte PUBLISH header advertising a 1 MiB frame
    activeWs.emit('message', { data: hugeHeader.slice().buffer });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(closeCalls, 1);
    assert.equal(conn.isReady, false);
    assert.deepEqual(delivered, []);
  } finally {
    conn.close();
  }
});

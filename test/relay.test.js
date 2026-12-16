import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import mqtt from 'mqtt';
import { relayStore, createRelayStore } from '../src/relay/store.js';
import { createAuthHandlers } from '../src/mqtt/auth.js';
import { startMqtt, stopMqtt, sendRelayCommand } from '../src/mqtt/index.js';
import {
  createTopics,
  parseRelayTopic,
} from '../src/mqtt/topics.js';
import {
  normalizeRelayState,
  parseRelayAck,
  parseRelayState,
} from '../src/mqtt/relayHandlers.js';

const PASSWORD = 'relay-secret';
const PREFIX = 'relayiot';
const topics = createTopics(PREFIX);
const DEVICE_ID = 'esp32-loadcell-01';

let server;
let device;

function connect(overrides = {}) {
  return mqtt.connectAsync(`mqtt://127.0.0.1:${server.port}`, {
    protocolVersion: 4,
    connectTimeout: 3000,
    reconnectPeriod: 0,
    clientId: `test-${Math.random().toString(16).slice(2, 10)}`,
    username: 'device',
    password: PASSWORD,
    ...overrides,
  });
}

function waitForMessage(target, { topic, predicate = () => true, timeoutMs = 4000 }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout menunggu pesan di ${topic}`));
    }, timeoutMs);

    function onMessage(receivedTopic, payload) {
      if (receivedTopic !== topic) return;

      let parsed;
      try {
        parsed = JSON.parse(payload.toString('utf8'));
      } catch {
        return;
      }

      if (!predicate(parsed)) return;

      cleanup();
      resolve(parsed);
    }

    function cleanup() {
      clearTimeout(timer);
      target.off('message', onMessage);
    }

    target.on('message', onMessage);
  });
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

before(async () => {
  relayStore.clear();

  server = await startMqtt({
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    wsEnabled: false,
    wsPort: 0,
    username: '',
    password: PASSWORD,
    topicPrefix: PREFIX,
    maxClients: 50,
    loadcell: {
      rateLimitPerMinute: 0,
      maxPayloadBytes: 4096,
      historyLimit: 10,
    },
  });

  device = await connect({ clientId: DEVICE_ID });
  await device.subscribeAsync(topics.relaySetFor(DEVICE_ID), { qos: 1 });
});

after(async () => {
  if (device) await device.endAsync(true);
  await stopMqtt();
});

test('parseRelayTopic hanya menerima format <relay>/<deviceId>/<kind>', () => {
  assert.deepEqual(parseRelayTopic(topics.relaySetFor('scale-1'), topics), {
    deviceId: 'scale-1',
    kind: 'set',
    topic: topics.relaySetFor('scale-1'),
  });

  assert.equal(parseRelayTopic(`${topics.relayBase}/scale-1`, topics), null);
  assert.equal(parseRelayTopic(`${topics.relayBase}/scale-1/lain`, topics), null);
  assert.equal(parseRelayTopic(`${topics.relayBase}/bad id/set`, topics), null);
  assert.equal(parseRelayTopic(`${topics.relayBase}/a/b/set`, topics), null);
  assert.equal(parseRelayTopic(topics.loadcell, topics), null);
});

test('normalizeRelayState menerima on/off/toggle tanpa peduli huruf besar', () => {
  assert.equal(normalizeRelayState('ON'), 'on');
  assert.equal(normalizeRelayState(' off '), 'off');
  assert.equal(normalizeRelayState('Toggle'), 'toggle');
  assert.equal(normalizeRelayState('nyala'), null);
  assert.equal(normalizeRelayState(1), null);
});

test('parseRelayState menerima JSON dan teks polos', () => {
  assert.deepEqual(parseRelayState('{"state":"on","source":"mqtt"}'), {
    state: 'on',
    source: 'mqtt',
    requestId: undefined,
  });
  assert.deepEqual(parseRelayState('off'), { state: 'off', source: 'device' });
  assert.equal(parseRelayState('{"state":"nyala"}'), null);
});

test('parseRelayAck membaca success, state, dan error', () => {
  assert.deepEqual(
    parseRelayAck('{"requestId":"r1","success":true,"state":"on"}'),
    { requestId: 'r1', success: true, state: 'on', error: null },
  );

  const failed = parseRelayAck(
    '{"requestId":"r2","success":false,"error":{"code":"RELAY_GPIO_ERROR"}}',
  );
  assert.equal(failed.success, false);
  assert.equal(failed.error.code, 'RELAY_GPIO_ERROR');
});

test('relay store menandai pending, ok, dan timeout', () => {
  const store = createRelayStore({ ackTimeoutMs: 5000, onlineTimeoutMs: 1000 });
  const requestedAt = new Date().toISOString();

  store.markCommand('scale-1', { requestId: 'r1', state: 'on', requestedAt });
  assert.equal(store.get('scale-1').lastCommand.status, 'pending');

  store.setState('scale-1', { state: 'on', requestId: 'r1' });
  assert.equal(store.get('scale-1').state, 'on');
  assert.equal(store.get('scale-1').lastCommand.status, 'ok');

  store.markCommand('scale-2', { requestId: 'r2', state: 'off', requestedAt });
  const timedOut = store.get('scale-2', Date.now() + 10000);
  assert.equal(timedOut.lastCommand.status, 'timeout');
  assert.equal(timedOut.online, false);
});

test('relay store mempertahankan pending jika requestId ack berbeda', () => {
  const store = createRelayStore({ ackTimeoutMs: 5000 });
  store.markCommand('scale-3', { requestId: 'r3', state: 'on' });
  store.recordAck('scale-3', { requestId: 'lain', success: true, state: 'on' });

  assert.equal(store.get('scale-3').lastCommand.status, 'pending');
  assert.equal(store.get('scale-3').state, 'on');
});

test('REST command terkirim ke topik set device', async () => {
  const receivedPromise = waitForMessage(device, {
    topic: topics.relaySetFor(DEVICE_ID),
  });

  const command = await sendRelayCommand({
    deviceId: DEVICE_ID,
    state: 'on',
    source: 'test',
  });

  const received = await receivedPromise;
  assert.equal(received.state, 'on');
  assert.equal(received.requestId, command.requestId);
  assert.equal(relayStore.get(DEVICE_ID).lastCommand.status, 'pending');
});

test('state + ack device memperbarui store dan retained state', async () => {
  const requestId = relayStore.get(DEVICE_ID).lastCommand.requestId;

  await device.publishAsync(
    topics.relayStateFor(DEVICE_ID),
    JSON.stringify({ state: 'on', source: 'mqtt', requestId }),
    { qos: 1, retain: true },
  );
  await device.publishAsync(
    topics.relayAckFor(DEVICE_ID),
    JSON.stringify({ requestId, success: true, state: 'on' }),
    { qos: 1 },
  );

  assert.ok(await waitUntil(() => relayStore.get(DEVICE_ID).state === 'on'));
  assert.ok(
    await waitUntil(() => relayStore.get(DEVICE_ID).lastCommand.status === 'ok'),
  );

  const reader = await connect({ clientId: 'admin-retained-reader' });
  try {
    const retainedPromise = waitForMessage(reader, {
      topic: topics.relayStateFor(DEVICE_ID),
    });
    await reader.subscribeAsync(topics.relayStateFor(DEVICE_ID), { qos: 1 });

    const retained = await retainedPromise;
    assert.equal(retained.state, 'on');
  } finally {
    await reader.endAsync(true);
  }
});

test('ack gagal dari device tercatat di statistik', async () => {
  const before = relayStore.getStats().acksFailed;

  await device.publishAsync(
    topics.relayAckFor(DEVICE_ID),
    JSON.stringify({
      requestId: 'rx',
      success: false,
      error: { code: 'INVALID_RELAY_STATE' },
    }),
    { qos: 1 },
  );

  assert.ok(await waitUntil(() => relayStore.getStats().acksFailed > before));
});

test('ACL relay hanya mengizinkan deviceId milik client sendiri', () => {
  const auth = createAuthHandlers({
    topics,
    username: '',
    password: PASSWORD,
    requireAuth: true,
  });

  const deviceClient = { id: DEVICE_ID, user: 'device' };

  function canPublish(topic) {
    let error = 'not-called';
    auth.authorizePublish(deviceClient, { topic }, (publishError) => {
      error = publishError ?? null;
    });
    return error === null;
  }

  function canSubscribe(topic) {
    let subscription = 'not-called';
    auth.authorizeSubscribe(deviceClient, { topic }, (error, result) => {
      assert.equal(error, null);
      subscription = result;
    });
    return Boolean(subscription);
  }

  assert.equal(canPublish(topics.relayStateFor(DEVICE_ID)), true);
  assert.equal(canPublish(topics.relayAckFor(DEVICE_ID)), true);
  assert.equal(canPublish(topics.relayStateFor('device-lain')), false);
  assert.equal(canPublish(topics.relaySetFor(DEVICE_ID)), false);

  assert.equal(canSubscribe(topics.relaySetFor(DEVICE_ID)), true);
  assert.equal(canSubscribe(topics.relaySetFor('device-lain')), false);
  assert.equal(canSubscribe(topics.relayWildcard), false);
});

test('sendRelayCommand menolak deviceId dan state tidak valid', async () => {
  await assert.rejects(
    sendRelayCommand({ deviceId: 'bad id!', state: 'on' }),
    (error) => error.code === 'INVALID_DEVICE_ID' && error.statusCode === 400,
  );

  await assert.rejects(
    sendRelayCommand({ deviceId: DEVICE_ID, state: 'nyala' }),
    (error) => error.code === 'INVALID_RELAY_STATE' && error.statusCode === 400,
  );
});

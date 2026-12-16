import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import mqtt from 'mqtt';
import { loadcellStore } from '../src/loadcell/store.js';
import { createAuthHandlers } from '../src/mqtt/auth.js';
import { getMqttStatus, startMqtt, stopMqtt } from '../src/mqtt/index.js';
import { createTopics } from '../src/mqtt/topics.js';

const PASSWORD = 'test-secret';
const PREFIX = 'testiot';
const topics = createTopics(PREFIX);

let server;
let client;
let clientConnected = false;

function connect(overrides = {}) {
  return mqtt.connectAsync(`mqtt://127.0.0.1:${server.port}`, {
    protocolVersion: 4,
    connectTimeout: 3000,
    reconnectPeriod: 0,
    clientId: `test-client-${Math.random().toString(16).slice(2, 10)}`,
    username: 'device',
    password: PASSWORD,
    ...overrides,
  });
}

/**
 * Menunggu satu pesan MQTT pada topik tertentu.
 *
 * @param {import('mqtt').MqttClient} target
 * @param {{ topic: string, predicate?: (data: any) => boolean, timeoutMs?: number }} options
 */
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

function publishSample(payload, topic = topics.loadcell) {
  return client.publishAsync(
    topic,
    typeof payload === 'string' ? payload : JSON.stringify(payload),
    { qos: 1 },
  );
}

before(async () => {
  loadcellStore.clear();

  server = await startMqtt({
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    wsEnabled: true,
    wsPort: 0,
    username: '',
    password: PASSWORD,
    topicPrefix: PREFIX,
    maxClients: 50,
    loadcell: {
      rateLimitPerMinute: 0,
      maxPayloadBytes: 4096,
      historyLimit: 100,
    },
  });

  client = await connect({ clientId: 'device-01' });
  clientConnected = true;

  await client.subscribeAsync(topics.loadcellAck, { qos: 1 });
  await client.subscribeAsync(topics.loadcellLatestWildcard, { qos: 1 });
});

after(async () => {
  if (client && clientConnected) {
    await client.endAsync(true);
  }
  await stopMqtt();
});

function isAuthRejection(error) {
  return (
    [4, 5, '4', '5'].includes(error.code) ||
    /bad username|not authori[sz]ed/i.test(error.message)
  );
}

test('menolak client tanpa kredensial', async () => {
  await assert.rejects(
    connect({ clientId: 'noauth-01', username: undefined, password: undefined }),
    isAuthRejection,
  );
});

test('menolak client dengan password salah', async () => {
  await assert.rejects(
    connect({ clientId: 'wrongpass-01', password: 'salah' }),
    isAuthRejection,
  );
});

test('sample valid disimpan, di-ack, dan dipublish retained', async () => {
  const ackPromise = waitForMessage(client, {
    topic: topics.loadcellAck,
    predicate: (ack) => ack.deviceId === 'scale-01' && ack.success === true,
  });
  const latestPromise = waitForMessage(client, {
    topic: topics.loadcellLatestFor('scale-01'),
  });

  await publishSample({
    deviceId: 'scale-01',
    weight: 1234.5,
    unit: 'g',
    raw: 8388607,
    meta: { firmware: 'test' },
  });

  const ack = await ackPromise;
  const latest = await latestPromise;

  assert.equal(ack.success, true);
  assert.equal(ack.stored, true);
  assert.equal(ack.deviceId, 'scale-01');
  assert.equal(ack.weight, 1234.5);
  assert.equal(ack.unit, 'g');
  assert.match(ack.sampleId, /^[0-9a-f-]{36}$/);

  assert.equal(latest.deviceId, 'scale-01');
  assert.equal(latest.weight, 1234.5);
  assert.equal(latest.unit, 'g');
  assert.equal(latest.raw, 8388607);
  assert.equal(latest.clientId, 'device-01');
  assert.deepEqual(latest.meta, { firmware: 'test' });
});

test('deviceId fallback ke client id dan angka string diterima', async () => {
  const ackPromise = waitForMessage(client, {
    topic: topics.loadcellAck,
    predicate: (ack) => ack.deviceId === 'device-01' && ack.success === true,
  });

  await publishSample({ weight: '12.25', unit: 'kg' });
  const ack = await ackPromise;

  assert.equal(ack.deviceId, 'device-01');
  assert.equal(ack.weight, 12.25);
  assert.equal(ack.unit, 'kg');
});

test('deviceId bisa diambil dari topik <loadcell>/<deviceId>', async () => {
  const ackPromise = waitForMessage(client, {
    topic: topics.loadcellAck,
    predicate: (ack) => ack.deviceId === 'scale-topic-9',
  });

  await publishSample(
    { weight: 10.25 },
    `${topics.loadcell}/scale-topic-9`,
  );
  const ack = await ackPromise;

  assert.equal(ack.success, true);
  assert.equal(ack.deviceId, 'scale-topic-9');
  assert.equal(ack.weight, 10.25);
  assert.equal(ack.unit, 'g');
});

test('menolak JSON rusak dengan ack error', async () => {
  const ackPromise = waitForMessage(client, {
    topic: topics.loadcellAck,
    predicate: (ack) => ack.success === false,
  });

  await publishSample('{bukan json');
  const ack = await ackPromise;

  assert.equal(ack.stored, false);
  assert.equal(ack.error.code, 'INVALID_LOADCELL_PAYLOAD');
  assert.equal(ack.error.retryable, false);
});

test('menolak payload tanpa weight', async () => {
  const ackPromise = waitForMessage(client, {
    topic: topics.loadcellAck,
    predicate: (ack) => ack.success === false && ack.deviceId === 'scale-invalid',
  });

  await publishSample({ deviceId: 'scale-invalid', unit: 'g' });
  const ack = await ackPromise;

  assert.equal(ack.success, false);
  assert.match(ack.error.message, /weight/i);
});

test('menolak deviceId tidak valid', async () => {
  const ackPromise = waitForMessage(client, {
    topic: topics.loadcellAck,
    predicate: (ack) => ack.success === false,
  });

  await publishSample({ deviceId: 'bad id!', weight: 1 });
  const ack = await ackPromise;

  assert.equal(ack.success, false);
  assert.match(ack.error.message, /deviceId/i);
});

test('nilai terakhir retained diterima client baru', async () => {
  const retainedClient = await connect({ clientId: 'retained-reader-01' });

  try {
    const latestPromise = waitForMessage(retainedClient, {
      topic: topics.loadcellLatestFor('scale-01'),
    });

    await retainedClient.subscribeAsync(topics.loadcellLatestFor('scale-01'), {
      qos: 1,
    });

    const latest = await latestPromise;
    assert.equal(latest.deviceId, 'scale-01');
    assert.equal(latest.weight, 1234.5);
  } finally {
    await retainedClient.endAsync(true);
  }
});

test('ACL mengizinkan sample load cell dan menolak spoofing ack/latest', () => {
  const aclTopics = createTopics(PREFIX);
  const auth = createAuthHandlers({
    topics: aclTopics,
    username: '',
    password: PASSWORD,
    requireAuth: true,
  });

  const device = { id: 'device-01', user: 'device' };

  function canPublish(topic) {
    let error = 'not-called';
    auth.authorizePublish(device, { topic }, (publishError) => {
      error = publishError ?? null;
    });
    return error === null;
  }

  function canSubscribe(topic) {
    let subscription = 'not-called';
    auth.authorizeSubscribe(device, { topic }, (error, result) => {
      assert.equal(error, null);
      subscription = result;
    });
    return Boolean(subscription);
  }

  assert.equal(canPublish(aclTopics.loadcell), true);
  assert.equal(canPublish(`${aclTopics.loadcell}/scale-01`), true);
  assert.equal(canPublish(aclTopics.loadcellAck), false);
  assert.equal(canPublish(aclTopics.loadcellLatestFor('scale-01')), false);
  assert.equal(canPublish(aclTopics.result), false);

  assert.equal(canSubscribe(aclTopics.loadcellAck), true);
  assert.equal(canSubscribe(aclTopics.loadcellAckWildcard), true);
  assert.equal(canSubscribe(aclTopics.loadcellLatestWildcard), true);
  assert.equal(canSubscribe(aclTopics.loadcellLatestFor('scale-01')), true);
  assert.equal(canSubscribe('#'), false);
  assert.equal(canSubscribe(aclTopics.loadcell), false);
});

test('MQTT over WebSocket menerima nilai terakhir retained', async () => {
  const wsClient = await mqtt.connectAsync(
    `ws://127.0.0.1:${server.wsPort}${server.wsPath}`,
    {
      protocolVersion: 4,
      connectTimeout: 3000,
      reconnectPeriod: 0,
      clientId: 'ws-reader-01',
      username: 'device',
      password: PASSWORD,
    },
  );

  try {
    const latestPromise = waitForMessage(wsClient, {
      topic: topics.loadcellLatestFor('scale-01'),
    });

    await wsClient.subscribeAsync(topics.loadcellLatestFor('scale-01'), { qos: 1 });

    const latest = await latestPromise;
    assert.equal(latest.deviceId, 'scale-01');
    assert.equal(latest.weight, 1234.5);
  } finally {
    await wsClient.endAsync(true);
  }
});

test('metrik load cell tercatat di status broker', () => {
  const status = getMqttStatus();

  assert.equal(status.running, true);
  assert.ok(status.loadcell.samplesStored >= 3);
  assert.ok(status.loadcell.samplesInvalid >= 3);
  assert.equal(status.loadcell.devices, 3);
  assert.equal(typeof status.loadcell.lastReceivedAt, 'string');
});

test('stopMqtt menutup broker', async () => {
  assert.equal(getMqttStatus().running, true);

  await stopMqtt();
  clientConnected = false;

  const status = getMqttStatus();
  assert.equal(status.running, false);
  assert.equal(status.clients, 0);
});

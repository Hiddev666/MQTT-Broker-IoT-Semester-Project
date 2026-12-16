import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import mqtt from 'mqtt';
import { boxStore } from '../src/box/store.js';
import { loadcellStore } from '../src/loadcell/store.js';
import { createAuthHandlers } from '../src/mqtt/auth.js';
import { sendBoxCommand, startMqtt, stopMqtt } from '../src/mqtt/index.js';
import { createTopics } from '../src/mqtt/topics.js';
import { otpService } from '../src/otp/service.js';

const PASSWORD = 'box-secret';
const PREFIX = 'boxiot';
const DEVICE_ID = 'esp32-package-box-01';
const topics = createTopics(PREFIX);

let server;
let device;
let deviceConnected = false;

function connect(overrides = {}) {
  return mqtt.connectAsync(`mqtt://127.0.0.1:${server.port}`, {
    protocolVersion: 4,
    connectTimeout: 3000,
    reconnectPeriod: 0,
    clientId: `test-box-${Math.random().toString(16).slice(2, 10)}`,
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

async function waitUntil(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

function publishJson(topic, payload, options = { qos: 1 }) {
  return device.publishAsync(topic, JSON.stringify(payload), options);
}

async function requestAccess(code) {
  const requestId = `req-${Math.random().toString(16).slice(2, 10)}`;
  const resultPromise = waitForMessage(device, {
    topic: topics.boxAccessResultFor(DEVICE_ID),
    predicate: (payload) => payload.requestId === requestId,
  });

  await publishJson(topics.boxAccessRequestFor(DEVICE_ID), {
    requestId,
    deviceId: DEVICE_ID,
    code,
    enteredAt: new Date().toISOString(),
  });

  return resultPromise;
}

async function publishFlow(sessionId, weight) {
  const base = {
    deviceId: DEVICE_ID,
    sessionId,
    unit: 'g',
    door: 'open',
    lock: 'unlocked',
    meta: { firmware: '2.0.0-test' },
  };

  await publishJson(topics.boxEventFor(DEVICE_ID), {
    ...base,
    type: 'unlocked',
    weight: 0,
  });
  // Firmware baru: tekan D -> flow_completed (berat) lalu langsung locked.
  await publishJson(topics.boxEventFor(DEVICE_ID), {
    ...base,
    type: 'flow_completed',
    weight,
  });
  await publishJson(topics.boxEventFor(DEVICE_ID), {
    ...base,
    type: 'locked',
    door: 'closed',
    lock: 'locked',
    weight,
  });
}

before(async () => {
  boxStore.clear();
  loadcellStore.clear();
  otpService.store.clear();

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
      historyLimit: 20,
    },
  });

  device = await connect({ clientId: DEVICE_ID });
  deviceConnected = true;

  await device.subscribeAsync(topics.boxAccessResultFor(DEVICE_ID), { qos: 1 });
  await device.subscribeAsync(topics.boxCommandFor(DEVICE_ID), { qos: 1 });
});

after(async () => {
  if (device && deviceConnected) {
    await device.endAsync(true);
  }
  await stopMqtt();
});

beforeEach(() => {
  // Semua test memakai device yang sama; reset store agar tiap skenario
  // mulai dari kondisi bersih (OTP aktif dari test sebelumnya tidak bocor).
  boxStore.clear();
  otpService.store.clear();
});

test('access/request dengan OTP benar membuka sesi', async () => {
  const created = otpService.generateOtp({ deviceId: DEVICE_ID, courierName: 'Kurir Box' });

  const result = await requestAccess(created.code);
  assert.equal(result.granted, true);
  assert.equal(result.reason, 'OK');
  assert.ok(result.sessionId);

  const session = boxStore.getSession(result.sessionId);
  assert.equal(session.status, 'awaiting_package');
  assert.equal(session.deviceId, DEVICE_ID);
  assert.equal(session.courierName, 'Kurir Box');

  const logs = boxStore.listAccessLogs({ deviceId: DEVICE_ID, limit: 5 });
  assert.equal(logs[0].result, 'granted');
  assert.equal(logs[0].reason, 'OK');
  assert.notEqual(logs[0].codeMasked, created.code);
});

test('access/request dengan kode salah ditolak dan tercatat', async () => {
  const created = otpService.generateOtp({ deviceId: DEVICE_ID });
  const wrong = created.code === '000000' ? '111111' : '000000';

  const result = await requestAccess(wrong);
  assert.equal(result.granted, false);
  assert.equal(result.reason, 'INVALID_CODE');
  assert.equal(result.attemptsLeft, 4);

  const logs = boxStore.listAccessLogs({ deviceId: DEVICE_ID, limit: 5 });
  assert.equal(logs[0].result, 'denied');
  assert.equal(logs[0].reason, 'INVALID_CODE');
});

test('OTP tidak bisa dipakai dua kali', async () => {
  const created = otpService.generateOtp({ deviceId: DEVICE_ID });

  const first = await requestAccess(created.code);
  assert.equal(first.granted, true);

  const second = await requestAccess(created.code);
  assert.equal(second.granted, false);
  assert.equal(second.reason, 'ALREADY_USED');
});

test('event lengkap dengan berat valid menyelesaikan sesi', async () => {
  const created = otpService.generateOtp({ deviceId: DEVICE_ID });
  const access = await requestAccess(created.code);
  assert.equal(access.granted, true);

  await publishFlow(access.sessionId, 1250.5);

  assert.ok(
    await waitUntil(() => boxStore.getSession(access.sessionId)?.status === 'completed'),
  );

  const session = boxStore.getSession(access.sessionId);
  assert.equal(session.packageWeight, 1250.5);
  assert.equal(session.lock, 'locked');

  const deviceState = boxStore.getDevice(DEVICE_ID);
  assert.equal(deviceState.lock, 'locked');
  assert.equal(deviceState.door, 'closed');
  assert.equal(deviceState.state, 'IDLE');

  const events = boxStore.listEvents({ deviceId: DEVICE_ID, limit: 20 });
  assert.ok(events.some((event) => event.type === 'flow_completed'));
});

test('berat di bawah minimum tidak menyelesaikan sesi', async () => {
  const created = otpService.generateOtp({ deviceId: DEVICE_ID });
  const access = await requestAccess(created.code);

  await publishFlow(access.sessionId, 10);

  await new Promise((resolve) => setTimeout(resolve, 300));
  const session = boxStore.getSession(access.sessionId);
  assert.notEqual(session.status, 'completed');
});

test('status retained diterima client baru dan tercatat di store', async () => {
  await publishJson(
    topics.boxStatusFor(DEVICE_ID),
    {
      deviceId: DEVICE_ID,
      door: 'closed',
      lock: 'locked',
      weight: 0,
      unit: 'g',
      state: 'IDLE',
      sessionId: null,
      calibrationFactor: 101.785,
      firmware: '2.0.0-test',
      ts: new Date().toISOString(),
    },
    { qos: 1, retain: true },
  );

  assert.ok(await waitUntil(() => boxStore.getDevice(DEVICE_ID)?.firmware === '2.0.0-test'));

  const reader = await connect({ clientId: 'admin-box-reader' });
  try {
    const retainedPromise = waitForMessage(reader, {
      topic: topics.boxStatusFor(DEVICE_ID),
    });
    await reader.subscribeAsync(topics.boxStatusFor(DEVICE_ID), { qos: 1 });

    const retained = await retainedPromise;
    assert.equal(retained.deviceId, DEVICE_ID);
    assert.equal(retained.state, 'IDLE');
  } finally {
    await reader.endAsync(true);
  }
});

test('command set_calibration diterima device dan ack menyimpan factor', async () => {
  const commandPromise = waitForMessage(device, {
    topic: topics.boxCommandFor(DEVICE_ID),
    predicate: (payload) => payload.command === 'set_calibration',
  });

  const command = await sendBoxCommand({
    deviceId: DEVICE_ID,
    command: 'set_calibration',
    source: 'test',
    factor: 123.456,
  });

  const received = await commandPromise;
  assert.equal(received.requestId, command.requestId);
  assert.equal(received.factor, 123.456);

  await publishJson(topics.boxCommandAckFor(DEVICE_ID), {
    requestId: command.requestId,
    command: 'set_calibration',
    success: true,
    factor: 123.456,
    ts: new Date().toISOString(),
  });

  assert.ok(await waitUntil(() => loadcellStore.getCalibrationFactor(DEVICE_ID) === 123.456));
});

test('sendBoxCommand menolak command tidak valid', async () => {
  await assert.rejects(
    sendBoxCommand({ deviceId: DEVICE_ID, command: 'self_destruct' }),
    (error) => error.code === 'INVALID_BOX_COMMAND' && error.statusCode === 400,
  );
});

test('ACL box membatasi device ke topik miliknya sendiri', () => {
  const auth = createAuthHandlers({
    topics,
    username: '',
    password: PASSWORD,
    requireAuth: true,
  });

  const deviceClient = { id: DEVICE_ID, user: 'device' };
  const adminClient = { id: 'admin-dashboard', user: 'admin-dashboard' };

  function canPublish(client, topic) {
    let error = 'not-called';
    auth.authorizePublish(client, { topic }, (publishError) => {
      error = publishError ?? null;
    });
    return error === null;
  }

  function canSubscribe(client, topic) {
    let subscription = 'not-called';
    auth.authorizeSubscribe(client, { topic }, (error, result) => {
      assert.equal(error, null);
      subscription = result;
    });
    return Boolean(subscription);
  }

  assert.equal(canPublish(deviceClient, topics.boxAccessRequestFor(DEVICE_ID)), true);
  assert.equal(canPublish(deviceClient, topics.boxEventFor(DEVICE_ID)), true);
  assert.equal(canPublish(deviceClient, topics.boxStatusFor(DEVICE_ID)), true);
  assert.equal(canPublish(deviceClient, topics.boxCommandAckFor(DEVICE_ID)), true);
  assert.equal(canPublish(deviceClient, topics.boxAccessResultFor(DEVICE_ID)), false);
  assert.equal(canPublish(deviceClient, topics.boxCommandFor(DEVICE_ID)), false);
  assert.equal(canPublish(deviceClient, topics.boxEventFor('device-lain')), false);

  assert.equal(canSubscribe(deviceClient, topics.boxAccessResultFor(DEVICE_ID)), true);
  assert.equal(canSubscribe(deviceClient, topics.boxCommandFor(DEVICE_ID)), true);
  assert.equal(canSubscribe(deviceClient, topics.boxCommandFor('device-lain')), false);
  assert.equal(canSubscribe(deviceClient, topics.boxWildcard), false);

  assert.equal(canPublish(adminClient, topics.boxCommandFor(DEVICE_ID)), true);
  assert.equal(canSubscribe(adminClient, topics.boxWildcard), true);
});

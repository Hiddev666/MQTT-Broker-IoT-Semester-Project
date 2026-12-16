/**
 * Simulasi device Smart Package Box tanpa hardware.
 *
 * Script ini berperan sebagai ESP32: connect ke broker memakai client id
 * `DEVICE_ID`, membuat OTP lewat REST, mencoba kode salah, lalu menjalankan
 * alur lengkap (access/request -> event -> flow_completed -> locked).
 *
 * Pakai saat server sudah berjalan:
 *   npm run sim:box
 *
 * Override lewat env bila perlu:
 *   PORT=3000 MQTT_PORT=1883 DEVICE_ID=esp32-package-box-01 npm run sim:box
 */
import dotenv from 'dotenv';
import mqtt from 'mqtt';

dotenv.config({ quiet: true });

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.SIM_BASE_URL || `http://localhost:${PORT}`;
const MQTT_URL =
  process.env.MQTT_URL ||
  `mqtt://localhost:${process.env.MQTT_PORT || 1883}`;
const PREFIX = process.env.MQTT_TOPIC_PREFIX || 'iot';
// Sengaja beda dari device fisik agar tidak berebut MQTT client id.
// Jika ingin meniru device tertentu, set DEVICE_ID dan pastikan device asli
// sedang offline.
const DEVICE_ID = process.env.DEVICE_ID || 'esp32-package-box-sim';
const API_KEY = process.env.API_KEY || '';
const BROKER_USERNAME = process.env.MQTT_USERNAME || 'device';
// Sama dengan aturan server: MQTT_PASSWORD kosong -> fallback API_KEY.
const BROKER_PASSWORD = process.env.MQTT_PASSWORD || API_KEY;
const REQUEST_TIMEOUT_MS = 10_000;
const WEIGHT_G = 1250;

const topic = (suffix) => `${PREFIX}/box/${DEVICE_ID}/${suffix}`;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path, options = {}) {
  const headers = {
    'content-type': 'application/json',
    ...(API_KEY ? { 'x-api-key': API_KEY } : {}),
    ...(options.headers ?? {}),
  };
  const response = await fetch(`${BASE_URL}${path}`, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      `${options.method ?? 'GET'} ${path} -> HTTP ${response.status}: ${
        body.message ?? response.statusText
      }`,
    );
  }
  return body;
}

function connectMqtt() {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(MQTT_URL, {
      clientId: DEVICE_ID,
      username: BROKER_USERNAME || undefined,
      password: BROKER_PASSWORD || undefined,
      clean: true,
      reconnectPeriod: 0,
      connectTimeout: 5_000,
    });

    const fail = (error) => {
      client.end(true);
      reject(error);
    };
    client.once('connect', () => resolve(client));
    client.once('error', fail);
  });
}

function subscribe(client, topicName) {
  return new Promise((resolve, reject) => {
    client.subscribe(topicName, { qos: 1 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function publish(client, topicName, payload, { retain = false } = {}) {
  return new Promise((resolve, reject) => {
    client.publish(
      topicName,
      JSON.stringify(payload),
      { qos: 1, retain },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

function createWaiter() {
  /** @type {Map<string, (payload: object) => void>} */
  const pending = new Map();
  /** @type {Map<string, object>} */
  const seen = new Map();

  return {
    register(requestId) {
      if (seen.has(requestId)) {
        const payload = seen.get(requestId);
        seen.delete(requestId);
        return Promise.resolve(payload);
      }

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(
            new Error(
              `Timeout menunggu balasan untuk requestId ${requestId} (${REQUEST_TIMEOUT_MS} ms)`,
            ),
          );
        }, REQUEST_TIMEOUT_MS);

        pending.set(requestId, (payload) => {
          clearTimeout(timer);
          resolve(payload);
        });
      });
    },
    dispatch(payload) {
      const requestId = payload?.requestId;
      if (!requestId) return;

      const resolve = pending.get(requestId);
      if (!resolve) {
        // Balasan bisa tiba sebelum register() dipanggil (mis. command).
        seen.set(requestId, payload);
        return;
      }

      pending.delete(requestId);
      resolve(payload);
    },
  };
}

function statusPayload(overrides = {}) {
  return {
    deviceId: DEVICE_ID,
    door: 'closed',
    lock: 'locked',
    weight: 0,
    unit: 'g',
    state: 'IDLE',
    sessionId: null,
    calibrationFactor: 101.785,
    firmware: 'sim-1.0.0',
    ...overrides,
  };
}

async function sendEvent(client, sessionId, type, overrides = {}) {
  const payload = {
    deviceId: DEVICE_ID,
    sessionId,
    type,
    weight: WEIGHT_G,
    unit: 'g',
    door: 'open',
    lock: 'unlocked',
    meta: { firmware: 'sim-1.0.0' },
    ...overrides,
  };
  await publish(client, topic('event'), payload);
  console.log(`  -> event ${type}`);
  await delay(250);
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion gagal: ${message}`);
}

async function main() {
  console.log(`[SIM] Device : ${DEVICE_ID}`);
  console.log(`[SIM] REST   : ${BASE_URL}`);
  console.log(`[SIM] MQTT   : ${MQTT_URL}\n`);

  const client = await connectMqtt();
  console.log('[SIM] MQTT terhubung.');

  const accessWaiter = createWaiter();
  const commandWaiter = createWaiter();

  client.on('message', (incomingTopic, buffer) => {
    let payload;
    try {
      payload = JSON.parse(buffer.toString('utf8'));
    } catch {
      return;
    }

    if (incomingTopic === topic('access/result')) {
      console.log(
        `[SIM] <- access/result granted=${payload.granted} reason=${payload.reason}`,
      );
      accessWaiter.dispatch(payload);
    } else if (incomingTopic === topic('command')) {
      console.log(`[SIM] <- command ${payload.command} (${payload.requestId})`);
      commandWaiter.dispatch(payload);
    }
  });

  await subscribe(client, topic('access/result'));
  await subscribe(client, topic('command'));

  // Status retained awal supaya device langsung online di dashboard.
  await publish(client, topic('status'), statusPayload(), { retain: true });

  console.log('\n[1] Membuat OTP lewat REST');
  const otpResponse = await api('/api/otp', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: DEVICE_ID,
      courierName: 'SIMULASI',
      courierPhone: null,
    }),
  });
  const otp = otpResponse.data;
  assert(otp?.code, 'response OTP tidak berisi kode');
  console.log(`    OTP: ${otp.code} (masked: ${otp.codeMasked})`);

  console.log('\n[2] Mencoba kode salah');
  const wrongCode = `${otp.code[0] === '0' ? '1' : '0'}${otp.code.slice(1)}`;
  const wrongRequestId = `${DEVICE_ID}-wrong-${Date.now()}`;
  const wrongResult = accessWaiter.register(wrongRequestId);
  await publish(client, topic('access/request'), {
    requestId: wrongRequestId,
    deviceId: DEVICE_ID,
    code: wrongCode,
  });
  const denied = await wrongResult;
  assert(denied.granted === false, 'kode salah seharusnya ditolak');
  console.log(`    Ditolak dengan alasan ${denied.reason}.`);

  console.log('\n[3] Mengirim OTP benar');
  const requestId = `${DEVICE_ID}-ok-${Date.now()}`;
  const grantedPromise = accessWaiter.register(requestId);
  await publish(client, topic('access/request'), {
    requestId,
    deviceId: DEVICE_ID,
    code: otp.code,
  });
  const granted = await grantedPromise;
  assert(granted.granted === true, `OTP benar seharusnya granted, dapat ${granted.reason}`);
  assert(granted.sessionId, 'access/result tidak berisi sessionId');
  const sessionId = granted.sessionId;
  console.log(`    Granted. sessionId=${sessionId}`);

  console.log('\n[4] Menjalankan alur paket (tanpa sensor pintu)');
  await publish(
    client,
    topic('status'),
    statusPayload({
      door: 'open',
      lock: 'unlocked',
      state: 'WAIT_PACKAGE',
      sessionId,
      weight: 0,
    }),
    { retain: true },
  );
  await sendEvent(client, sessionId, 'unlocked', {
    door: 'open',
    lock: 'unlocked',
    weight: 0,
  });
  // Kurir menaruh paket lalu menekan D: device mengirim flow_completed
  // dengan berat, langsung mengunci, lalu mengirim locked.
  await sendEvent(client, sessionId, 'flow_completed', {
    door: 'open',
    lock: 'unlocked',
  });
  await sendEvent(client, sessionId, 'locked', {
    door: 'closed',
    lock: 'locked',
  });

  await publish(
    client,
    topic('status'),
    statusPayload({ weight: WEIGHT_G }),
    { retain: true },
  );
  await delay(500);

  console.log('\n[5] Memeriksa REST');
  const detail = await api(`/api/box/${DEVICE_ID}`);
  const sessions = await api(`/api/box/${DEVICE_ID}/sessions?limit=5`);
  const logs = await api(`/api/access-logs?deviceId=${DEVICE_ID}&limit=5`);

  const session = sessions.data.find((item) => item.id === sessionId);
  assert(session, 'sesi tidak ditemukan di REST');
  assert(session.status === 'completed', `status sesi ${session.status}, bukan completed`);
  assert(
    Number(session.packageWeight) >= 50,
    `berat sesi ${session.packageWeight} di bawah minimum`,
  );

  const grantedLog = logs.data.find(
    (item) => item.result === 'granted' && item.sessionId === sessionId,
  );
  const deniedLog = logs.data.find((item) => item.result === 'denied');
  assert(grantedLog, 'access log granted tidak ditemukan');
  assert(deniedLog, 'access log denied tidak ditemukan');

  console.log(
    `    Device state=${detail.data.state} door=${detail.data.door} lock=${detail.data.lock}`,
  );
  console.log(
    `    Sesi ${session.status} berat=${session.packageWeight} g notifikasi=${session.notification.status}`,
  );
  console.log(
    `    Access log: ${logs.data
      .slice(0, 2)
      .map((item) => `${item.result}/${item.reason}`)
      .join(', ')}`,
  );

  console.log('\n[6] Menguji command tare + command/ack');
  const tareResponse = await api(`/api/box/${DEVICE_ID}/tare`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const tareRequestId = tareResponse.data.requestId;
  const command = await commandWaiter.register(tareRequestId);
  assert(command.command === 'tare', `command yang diterima ${command.command}, bukan tare`);
  await publish(client, topic('command/ack'), {
    requestId: command.requestId,
    command: 'tare',
    success: true,
  });
  await delay(300);

  const afterTare = await api(`/api/box/${DEVICE_ID}`);
  assert(
    afterTare.data.lastCommandAck?.success === true,
    'command/ack tare tidak tercatat di device',
  );
  console.log('    command/ack tare tercatat.');

  console.log('\n[SIM] SUKSES: alur OTP -> paket -> locked -> REST tervalidasi.');
  client.end(true);
}

main().catch((error) => {
  console.error(`\n[SIM] GAGAL: ${error.message}`);
  process.exitCode = 1;
});

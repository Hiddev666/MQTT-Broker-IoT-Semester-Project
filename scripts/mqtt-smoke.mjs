/**
 * Smoke test MQTT load cell.
 *
 * Jalankan server lebih dulu (`npm run dev` atau `npm start`), lalu:
 *   node scripts/mqtt-smoke.mjs
 *
 * Env opsional:
 *   MQTT_URL            default mqtt://127.0.0.1:<MQTT_PORT atau 1883>
 *   MQTT_USERNAME       default device
 *   MQTT_PASSWORD       default MQTT_PASSWORD, fallback API_KEY
 *   MQTT_TOPIC_PREFIX   default iot
 *   LOADCELL_DEVICE_ID  default smoke-device
 *   LOADCELL_WEIGHT     default 1234.5
 *   LOADCELL_UNIT       default g
 *   LOADCELL_RAW        default 8388607
 */
import 'dotenv/config';
import mqtt from 'mqtt';

const url =
  process.env.MQTT_URL?.trim() ||
  `mqtt://127.0.0.1:${process.env.MQTT_PORT?.trim() || '1883'}`;
const prefix = process.env.MQTT_TOPIC_PREFIX?.trim() || 'iot';
const base = `${prefix}/loadcell`;

const deviceId = process.env.LOADCELL_DEVICE_ID?.trim() || 'smoke-device';
const weight = Number(process.env.LOADCELL_WEIGHT ?? '1234.5');
const unit = process.env.LOADCELL_UNIT?.trim() || 'g';
const raw = Number(process.env.LOADCELL_RAW ?? '8388607');

const topics = {
  data: base,
  ackFor: (id) => `${base}/ack/${encodeURIComponent(id)}`,
  latestFor: (id) => `${base}/latest/${encodeURIComponent(id)}`,
};

const username = process.env.MQTT_USERNAME?.trim() || 'device';
const password =
  process.env.MQTT_PASSWORD?.trim() || process.env.API_KEY?.trim() || undefined;

const ackTopic = topics.ackFor(deviceId);
const latestTopic = topics.latestFor(deviceId);

console.log(`[smoke] Broker : ${url}`);
console.log(`[smoke] Data   : ${topics.data}`);
console.log(`[smoke] Device : ${deviceId}`);
console.log(`[smoke] Ack    : ${ackTopic}\n`);

const client = mqtt.connect(url, {
  protocolVersion: 4,
  clientId: `smoke-${process.pid}`,
  username,
  password,
  reconnectPeriod: 0,
  connectTimeout: 5000,
});

const timer = setTimeout(() => {
  console.error('[smoke] Timeout: ack tidak diterima dalam 15 detik.');
  client.end(true);
  process.exit(1);
}, 15_000);

client.on('error', (error) => {
  console.error(`[smoke] Error koneksi: ${error.message}`);
});

client.on('connect', async () => {
  console.log('[smoke] Terhubung. Subscribe ack & latest...');

  try {
    await client.subscribeAsync(ackTopic, { qos: 1 });
    await client.subscribeAsync(latestTopic, { qos: 1 });

    await client.publishAsync(
      topics.data,
      JSON.stringify({
        deviceId,
        weight,
        unit,
        raw,
        meta: { source: 'mqtt-smoke' },
      }),
      { qos: 1 },
    );

    console.log('[smoke] Sample terkirim, menunggu ack...\n');
  } catch (error) {
    console.error(`[smoke] Gagal mengirim sample: ${error.message}`);
    clearTimeout(timer);
    client.end(true);
    process.exit(1);
  }
});

client.on('message', (topic, payload) => {
  let data;
  try {
    data = JSON.parse(payload.toString('utf8'));
  } catch {
    data = payload.toString('utf8');
  }

  if (topic === latestTopic) {
    console.log('[latest retained]', JSON.stringify(data));
    return;
  }

  if (topic !== ackTopic) return;

  console.log('[ack]', JSON.stringify(data, null, 2));
  clearTimeout(timer);

  const exitCode = data.success ? 0 : 2;
  client.endAsync(true).finally(() => process.exit(exitCode));
});

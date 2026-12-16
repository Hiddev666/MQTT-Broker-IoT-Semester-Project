import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLoadcellStore } from '../src/loadcell/store.js';
import {
  deviceIdFromClientId,
  deviceIdFromTopic,
  LoadcellPayloadError,
  parseLoadcellPayload,
  validateLoadcellReading,
} from '../src/loadcell/validate.js';
import { createRateLimiter } from '../src/mqtt/rateLimit.js';

test('parseLoadcellPayload menerima objek JSON', () => {
  const parsed = parseLoadcellPayload(Buffer.from('{"weight":12.5}'));
  assert.equal(parsed.weight, 12.5);
});

test('parseLoadcellPayload menolak JSON rusak dan non-objek', () => {
  assert.throws(() => parseLoadcellPayload('{bukan json'), LoadcellPayloadError);
  assert.throws(() => parseLoadcellPayload('[1,2,3]'), LoadcellPayloadError);
  assert.throws(() => parseLoadcellPayload(''), LoadcellPayloadError);
});

test('parseLoadcellPayload menolak payload melebihi batas', () => {
  const payload = JSON.stringify({ weight: 1, meta: 'x'.repeat(100) });
  assert.throws(
    () => parseLoadcellPayload(payload, { maxPayloadBytes: 20 }),
    LoadcellPayloadError,
  );
});

test('validateLoadcellReading mengisi default deviceId, unit, dan timestamp', () => {
  const reading = validateLoadcellReading(
    { weight: '15.5', timestamp: 1733900000 },
    { clientId: 'device-01' },
  );

  assert.equal(reading.deviceId, 'device-01');
  assert.equal(reading.weight, 15.5);
  assert.equal(reading.unit, 'g');
  assert.equal(reading.deviceTimestamp, 1733900000);
});

test('validateLoadcellReading memprioritaskan deviceId payload', () => {
  const reading = validateLoadcellReading(
    { deviceId: 'scale-a', weight: 1 },
    { clientId: 'client-x', topicDeviceId: 'scale-topic' },
  );

  assert.equal(reading.deviceId, 'scale-a');
});

test('validateLoadcellReading memakai deviceId dari topik jika payload kosong', () => {
  const reading = validateLoadcellReading(
    { weight: 1 },
    { clientId: 'client-x', topicDeviceId: 'scale-topic' },
  );

  assert.equal(reading.deviceId, 'scale-topic');
});

test('validateLoadcellReading menolak field tidak valid', () => {
  assert.throws(() => validateLoadcellReading({}), /weight/i);
  assert.throws(() => validateLoadcellReading({ weight: 'abc' }), /weight/i);
  assert.throws(() => validateLoadcellReading({ deviceId: 'bad id!', weight: 1 }), /deviceId/i);
  assert.throws(() => validateLoadcellReading({ weight: 1, unit: 'gram terlalu panjang' }), /unit/i);
  assert.throws(() => validateLoadcellReading({ weight: 1, meta: [] }), /meta/i);
  assert.throws(
    () => validateLoadcellReading({ weight: 1, meta: { data: 'x'.repeat(2000) } }),
    /meta/i,
  );
  assert.throws(() => validateLoadcellReading({ weight: 1, raw: 'abc' }), /raw/i);
  assert.throws(() => validateLoadcellReading({ weight: 1, timestamp: {} }), /timestamp/i);
});

test('deviceIdFromClientId membersihkan karakter berbahaya', () => {
  assert.equal(deviceIdFromClientId('esp32/scale 01'), 'esp32_scale_01');
  assert.equal(deviceIdFromClientId(''), 'unknown-device');
});

test('deviceIdFromTopic hanya menerima satu level topik', () => {
  const base = 'iot/loadcell';
  assert.equal(deviceIdFromTopic(base, base), undefined);
  assert.equal(deviceIdFromTopic(`${base}/scale-01`, base), 'scale-01');
  assert.equal(deviceIdFromTopic(`${base}/scale%2D01`, base), 'scale-01');
  assert.equal(deviceIdFromTopic(`${base}/ack/scale-01`, base), undefined);
  assert.equal(deviceIdFromTopic(`${base}/bad id!`, base), undefined);
});

test('createLoadcellStore menyimpan latest, history, dan statistik', () => {
  const store = createLoadcellStore({ historyLimit: 3 });

  const first = store.add({ deviceId: 'a', clientId: 'c1', weight: 1, unit: 'g' });
  store.add({ deviceId: 'b', clientId: 'c2', weight: 2, unit: 'g' });
  store.add({ deviceId: 'a', clientId: 'c1', weight: 3, unit: 'g' });
  store.add({ deviceId: 'a', clientId: 'c1', weight: 4, unit: 'g' });

  assert.match(first.sampleId, /^[0-9a-f-]{36}$/);
  assert.equal(store.getLatest('a').weight, 4);
  assert.equal(store.getLatest('x'), null);
  assert.equal(store.getLatest().length, 2);
  assert.equal(store.getHistory({ limit: 10 }).length, 3);
  assert.equal(store.getHistory({ deviceId: 'a', limit: 10 }).length, 2);
  assert.equal(store.getDevices()[0].deviceId, 'a');

  store.recordInvalid();
  store.recordRateLimited();

  const stats = store.getStats();
  assert.equal(stats.samplesStored, 4);
  assert.equal(stats.invalidPayloads, 1);
  assert.equal(stats.rateLimited, 1);
  assert.equal(stats.devices, 2);
  assert.equal(stats.historySize, 3);

  store.clear();
  assert.equal(store.getStats().samplesStored, 0);
  assert.equal(store.getLatest().length, 0);
});

test('createRateLimiter membatasi dan mengembalikan token setelah window', () => {
  const limiter = createRateLimiter({ limit: 2, windowMs: 1000 });
  const now = 1000;

  assert.equal(limiter.consume('client', now), true);
  assert.equal(limiter.consume('client', now + 1), true);
  assert.equal(limiter.consume('client', now + 2), false);
  assert.equal(limiter.consume('lain', now + 2), true);
  assert.equal(limiter.consume('client', now + 1001), true);

  limiter.clear();
  assert.equal(limiter.size, 0);
});

test('createRateLimiter dengan limit 0 berarti nonaktif', () => {
  const limiter = createRateLimiter({ limit: 0 });

  for (let index = 0; index < 100; index += 1) {
    assert.equal(limiter.consume('client'), true);
  }
});

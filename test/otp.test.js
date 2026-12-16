import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOtpService } from '../src/otp/service.js';
import { createOtpStore } from '../src/otp/store.js';

function setup(overrides = {}) {
  const clock = { value: Date.parse('2026-12-10T10:00:00.000Z') };
  const store = createOtpStore({ now: () => clock.value });
  const service = createOtpService({
    store,
    now: () => clock.value,
    otp: {
      length: 6,
      ttlSeconds: 60,
      maxAttempts: 3,
      hashSecret: 'test-secret',
      rateLimitPerMinute: 0,
      ...overrides,
    },
  });

  return { store, service, clock };
}

test('generateOtp membuat kode sesuai panjang dan tidak menyimpan plaintext', () => {
  const { store, service } = setup();
  const created = service.generateOtp({
    deviceId: 'box-01',
    courierName: 'Kurir A',
    courierPhone: '08123456789',
  });

  assert.match(created.code, /^\d{6}$/);
  assert.equal(created.deviceId, 'box-01');
  assert.equal(created.codeMasked.slice(-2), created.code.slice(-2));
  assert.ok(created.codeMasked.startsWith('•'));

  const hash = store.getHash(created.id);
  assert.ok(hash && hash !== created.code);
  assert.equal(hash, hash.toLowerCase());

  const record = store.getById(created.id);
  assert.equal(record.status, 'active');
  assert.equal(record.attempts, 0);
  assert.equal(record.codeHash, undefined);
});

test('verifyOtp menerima kode benar dan menandai single-use', () => {
  const { service } = setup();
  const created = service.generateOtp({ deviceId: 'box-01' });

  const granted = service.verifyOtp({
    deviceId: 'box-01',
    code: created.code,
    sessionFactory: () => ({ id: 'session-1' }),
  });

  assert.equal(granted.granted, true);
  assert.equal(granted.reason, 'OK');
  assert.equal(granted.sessionId, 'session-1');

  const reused = service.verifyOtp({ deviceId: 'box-01', code: created.code });
  assert.equal(reused.granted, false);
  assert.equal(reused.reason, 'ALREADY_USED');
});

test('verifyOtp menolak kode salah dan membatasi percobaan', () => {
  const { service } = setup();
  const created = service.generateOtp({ deviceId: 'box-01' });
  const wrong = created.code === '000000' ? '111111' : '000000';

  const first = service.verifyOtp({ deviceId: 'box-01', code: wrong });
  assert.equal(first.granted, false);
  assert.equal(first.reason, 'INVALID_CODE');
  assert.equal(first.attemptsLeft, 2);

  service.verifyOtp({ deviceId: 'box-01', code: wrong });
  const third = service.verifyOtp({ deviceId: 'box-01', code: wrong });
  assert.equal(third.granted, false);
  assert.equal(third.reason, 'TOO_MANY_ATTEMPTS');

  const correctAfterLimit = service.verifyOtp({ deviceId: 'box-01', code: created.code });
  assert.equal(correctAfterLimit.reason, 'TOO_MANY_ATTEMPTS');
});

test('verifyOtp menolak OTP kedaluwarsa', () => {
  const { service, clock } = setup();
  const created = service.generateOtp({ deviceId: 'box-01' });

  clock.value += 61_000;
  const result = service.verifyOtp({ deviceId: 'box-01', code: created.code });

  assert.equal(result.granted, false);
  assert.equal(result.reason, 'EXPIRED');
});

test('verifyOtp menolak OTP yang dicabut', () => {
  const { service } = setup();
  const created = service.generateOtp({ deviceId: 'box-01' });
  service.revokeOtp(created.id);

  const result = service.verifyOtp({ deviceId: 'box-01', code: created.code });
  assert.equal(result.granted, false);
  assert.equal(result.reason, 'REVOKED');
});

test('verifyOtp mengembalikan NO_ACTIVE_OTP bila belum ada OTP', () => {
  const { service } = setup();
  const result = service.verifyOtp({ deviceId: 'box-01', code: '123456' });
  assert.equal(result.reason, 'NO_ACTIVE_OTP');
});

test('verifyOtp menghormati rate limit per device', () => {
  const { service } = setup({ rateLimitPerMinute: 2 });

  assert.equal(service.verifyOtp({ deviceId: 'box-01', code: '123456' }).reason, 'NO_ACTIVE_OTP');
  assert.equal(service.verifyOtp({ deviceId: 'box-01', code: '123456' }).reason, 'NO_ACTIVE_OTP');
  assert.equal(service.verifyOtp({ deviceId: 'box-01', code: '123456' }).reason, 'RATE_LIMITED');
  // Device lain tetap boleh.
  assert.equal(service.verifyOtp({ deviceId: 'box-02', code: '123456' }).reason, 'NO_ACTIVE_OTP');
});

test('generateOtp memvalidasi deviceId dan opsi TTL', () => {
  const { service } = setup();

  assert.throws(() => service.generateOtp({ deviceId: 'bad id!' }), /deviceId/i);

  const created = service.generateOtp({ deviceId: 'box-01', ttlSeconds: 5, maxAttempts: 99 });
  assert.equal(created.ttlSeconds, 30);
  assert.equal(created.maxAttempts, 10);
});

test('store melaporkan statistik status OTP', () => {
  const { service, clock } = setup();
  const a = service.generateOtp({ deviceId: 'box-01' });
  service.verifyOtp({ deviceId: 'box-01', code: a.code });
  service.generateOtp({ deviceId: 'box-01' });
  clock.value += 61_000;
  service.generateOtp({ deviceId: 'box-01' });

  const stats = service.getStats();
  assert.equal(stats.total, 3);
  assert.equal(stats.used, 1);
  assert.equal(stats.expired, 1);
  assert.equal(stats.active, 1);
});

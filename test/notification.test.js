import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBoxStore } from '../src/box/store.js';
import { createNotificationService } from '../src/services/notificationService.js';

function setup() {
  let clock = Date.parse('2026-12-10T10:00:00.000Z');
  const boxStore = createBoxStore({ now: () => clock });

  const calls = [];
  const state = { mode: 'ok' };

  async function sendText(input) {
    calls.push(input);
    if (state.mode === 'unavailable') {
      const error = new Error('WhatsApp belum terhubung.');
      error.code = 'WHATSAPP_UNAVAILABLE';
      error.statusCode = 503;
      throw error;
    }
    return { to: input.to, waMessageId: `wa-${calls.length}` };
  }

  const service = createNotificationService({
    boxStore,
    sendText,
    whatsapp: {
      enabled: true,
      ownerNumber: '628123456789',
      notifyOwnerOnPackage: true,
    },
  });

  return {
    boxStore,
    service,
    calls,
    state,
    advance(ms) {
      clock += ms;
    },
  };
}

function completeSession(boxStore) {
  const session = boxStore.openSession({ deviceId: 'box-01', otpId: 'otp-1' });
  boxStore.setPackageWeight(session.id, 1250);
  return boxStore.completeSession(session.id, {
    weight: 1250,
    door: 'closed',
    lock: 'locked',
  });
}

test('notifikasi paket hanya dikirim sekali per sesi', async () => {
  const { boxStore, service, calls } = setup();
  const session = completeSession(boxStore);

  const first = await service.notifyPackageReceived({ session });
  assert.equal(first.status, 'sent');

  const second = await service.notifyPackageReceived({
    session: boxStore.getSession(session.id),
  });
  assert.equal(second.status, 'sent');

  assert.equal(calls.length, 1);
  assert.match(calls[0].message, /Paket masuk/);
  assert.equal(calls[0].to, '628123456789');

  const stored = boxStore.getSession(session.id);
  assert.equal(stored.notification.status, 'sent');
  assert.ok(stored.notification.sentAt);
});

test('WhatsApp belum terhubung tidak menggagalkan alur; status pending', async () => {
  const { boxStore, service, calls, state } = setup();
  state.mode = 'unavailable';
  const session = completeSession(boxStore);

  const result = await service.notifyPackageReceived({ session });
  assert.equal(result.status, 'pending');
  // Retry terbatas: dua percobaan.
  assert.equal(calls.length, 2);

  const stored = boxStore.getSession(session.id);
  assert.equal(stored.notification.status, 'pending');
  assert.ok(stored.notification.error);
});

test('resend manual mengirim ulang setelah WhatsApp siap', async () => {
  const { boxStore, service, calls, state } = setup();
  state.mode = 'unavailable';
  const session = completeSession(boxStore);
  await service.notifyPackageReceived({ session });

  state.mode = 'ok';
  const retried = await service.resendPackageNotification(session.id);
  assert.equal(retried.status, 'sent');

  const stored = boxStore.getSession(session.id);
  assert.equal(stored.notification.status, 'sent');
  assert.equal(calls.length, 3);
});

test('notifikasi dilewati bila penerima belum dikonfigurasi', async () => {
  const boxStore = createBoxStore();
  const calls = [];
  const service = createNotificationService({
    boxStore,
    sendText: async (input) => {
      calls.push(input);
      return input;
    },
    whatsapp: { enabled: true, ownerNumber: '', notifyOwnerOnPackage: true },
  });

  const session = completeSession(boxStore);
  const result = await service.notifyPackageReceived({ session });

  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'NO_OWNER_NUMBER');
  assert.equal(calls.length, 0);
});

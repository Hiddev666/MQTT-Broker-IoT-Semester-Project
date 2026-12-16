/**
 * Layanan notifikasi WhatsApp untuk alur Smart Package Box.
 *
 * Prinsip:
 * - Kegagalan WhatsApp tidak boleh menggagalkan alur box.
 * - Pengiriman bersifat idempotent per sesi (QoS 1 bisa duplikat).
 * - Status akhir disimpan di boxStore agar dashboard bisa menampilkan.
 */
import pino from 'pino';
import { config } from '../config.js';
import { boxStore as defaultBoxStore } from '../box/store.js';
import { buildOtpMessage, buildPackageReceivedMessage } from '../box/notifications.js';
import { createTtlCache } from '../mqtt/idempotency.js';
import { sendText as defaultSendText } from './whatsappService.js';

const logger = pino({ level: config.logLevel });
const MAX_ATTEMPTS = 2;

/**
 * @param {{
 *   boxStore?: ReturnType<typeof import('../box/store.js').createBoxStore>,
 *   sendText?: (input: { to: string, message: string }) => Promise<object>,
 *   whatsapp?: Partial<typeof config.whatsapp>,
 *   dedupe?: ReturnType<typeof import('../mqtt/idempotency.js').createTtlCache>,
 * }} [options]
 */
export function createNotificationService({
  boxStore = defaultBoxStore,
  sendText = defaultSendText,
  whatsapp = {},
  dedupe = createTtlCache({ ttlMs: 24 * 60 * 60_000, max: 5000 }),
} = {}) {
  const options = { ...config.whatsapp, ...whatsapp };
  /** @type {Map<string, Promise<object>>} */
  const inFlight = new Map();

  async function deliver({ to, message }) {
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const result = await sendText({ to, message });
        return { ok: true, result, attempts: attempt };
      } catch (error) {
        lastError = error;
        if (error?.code !== 'WHATSAPP_UNAVAILABLE' && attempt >= MAX_ATTEMPTS) break;
        if (error?.code === 'INVALID_DESTINATION') break;
      }
    }

    return { ok: false, error: lastError, attempts: MAX_ATTEMPTS };
  }

  /**
   * @param {{ to: string, code: string, deviceId: string, expiresAt: string, courierName?: string|null }} input
   */
  async function sendOtpToCourier(input) {
    const message = buildOtpMessage(input);
    const result = await deliver({ to: input.to, message });

    if (!result.ok) {
      logger.warn(
        { deviceId: input.deviceId, code: result.error?.code },
        '[NOTIFY] Gagal mengirim OTP ke kurir',
      );
      return {
        status: result.error?.code === 'WHATSAPP_UNAVAILABLE' ? 'pending' : 'failed',
        error: result.error?.message ?? 'Gagal mengirim OTP.',
      };
    }

    return { status: 'sent', sentAt: new Date().toISOString(), error: null };
  }

  /**
   * @param {{ session: object }} input
   */
  async function notifyPackageReceived({ session }) {
    if (!session?.id) {
      return { status: 'skipped', reason: 'NO_SESSION' };
    }

    if (!options.notifyOwnerOnPackage) {
      boxStore.markNotification(session.id, { status: 'skipped' });
      return { status: 'skipped', reason: 'NOTIFY_DISABLED' };
    }

    if (!options.ownerNumber) {
      boxStore.markNotification(session.id, { status: 'failed', error: 'OWNER_WHATSAPP_NUMBER belum diisi.' });
      return { status: 'failed', reason: 'NO_OWNER_NUMBER' };
    }

    const current = boxStore.getSession(session.id);
    if (current?.notification?.status === 'sent') {
      return { status: 'sent', deduped: true };
    }

    const cached = dedupe.get(session.id);
    if (cached) return cached;

    const existing = inFlight.get(session.id);
    if (existing) return existing;

    const task = (async () => {
      const target = boxStore.getSession(session.id) ?? session;
      const message = buildPackageReceivedMessage(target);
      const result = await deliver({ to: options.ownerNumber, message });

      if (result.ok) {
        boxStore.markNotification(session.id, {
          status: 'sent',
          sentAt: new Date().toISOString(),
          attempts: result.attempts,
        });
        const value = { status: 'sent', attempts: result.attempts };
        dedupe.set(session.id, value);
        logger.info({ sessionId: session.id }, '[NOTIFY] Notifikasi paket terkirim');
        return value;
      }

      const status =
        result.error?.code === 'WHATSAPP_UNAVAILABLE' ? 'pending' : 'failed';
      boxStore.markNotification(session.id, {
        status,
        error: result.error?.message ?? 'Gagal mengirim notifikasi.',
        attempts: result.attempts,
      });
      logger.warn(
        { sessionId: session.id, code: result.error?.code, status },
        '[NOTIFY] Gagal mengirim notifikasi paket',
      );
      const value = { status, error: result.error?.message ?? 'Gagal mengirim.' };
      dedupe.set(session.id, value);
      return value;
    })().finally(() => {
      inFlight.delete(session.id);
    });

    inFlight.set(session.id, task);
    return task;
  }

  /**
   * @param {string} sessionId
   */
  async function resendPackageNotification(sessionId) {
    const session = boxStore.getSession(sessionId);
    if (!session) return { status: 'failed', reason: 'SESSION_NOT_FOUND' };

    dedupe.clear?.();
    boxStore.markNotification(sessionId, { status: 'pending', attempts: 0 });
    return notifyPackageReceived({ session });
  }

  return { sendOtpToCourier, notifyPackageReceived, resendPackageNotification };
}

export const notificationService = createNotificationService();

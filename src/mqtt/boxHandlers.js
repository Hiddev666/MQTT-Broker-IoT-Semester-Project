/**
 * Handler topik box MQTT: access/request, event, status, command/ack.
 *
 * Verifikasi OTP dilakukan backend. Device hanya mengirim kode yang diketik;
 * hasil verifikasi dikirim balik via access/result.
 */
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { config } from '../config.js';
import { boxStore as defaultBoxStore } from '../box/store.js';
import { applyBoxEvent, isValidEventType } from '../box/stateMachine.js';
import { loadcellStore } from '../loadcell/store.js';
import { otpService as defaultOtpService } from '../otp/service.js';
import { notificationService as defaultNotificationService } from '../services/notificationService.js';
import { DEVICE_ID_PATTERN } from '../otp/validate.js';

const logger = pino({ level: config.logLevel });

const COMMANDS = new Set(['unlock', 'lock', 'tare', 'set_calibration', 'reboot']);

function toObject(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return null;
  } catch {
    return null;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function maskCode(code) {
  const value = String(code ?? '');
  if (!value) return null;
  return `${'•'.repeat(Math.max(0, value.length - 2))}${value.slice(-2)}`;
}

/**
 * @param {{
 *   broker: import('aedes').Aedes,
 *   topics: ReturnType<typeof import('./topics.js').createTopics>,
 *   otpService?: ReturnType<typeof import('../otp/service.js').createOtpService>,
 *   boxStore?: ReturnType<typeof import('../box/store.js').createBoxStore>,
 *   notificationService?: ReturnType<typeof import('../services/notificationService.js').createNotificationService>,
 *   packageOptions?: Partial<typeof config.package>,
 *   metrics?: { accessRequests: number, events: number, statuses: number, commands: number, commandAcks: number },
 * }} options
 */
export function createBoxHandlers({
  broker,
  topics,
  otpService = defaultOtpService,
  boxStore = defaultBoxStore,
  notificationService = defaultNotificationService,
  packageOptions = {},
  metrics = {
    accessRequests: 0,
    events: 0,
    statuses: 0,
    commands: 0,
    commandAcks: 0,
  },
}) {
  const packageConfig = { ...config.package, ...packageOptions };

  function publish(topic, payload, { qos = 1, retain = false } = {}) {
    return new Promise((resolve) => {
      broker.publish(
        { topic, payload: Buffer.from(JSON.stringify(payload)), qos, retain },
        (error) => {
          if (error) {
            logger.error({ err: error, topic }, '[BOX] Gagal publish pesan');
          }
          resolve();
        },
      );
    });
  }

  function deviceIdFor(payload, clientId) {
    if (typeof clientId !== 'string' || !DEVICE_ID_PATTERN.test(clientId)) {
      return null;
    }

    // clientId adalah sumber kebenaran (ACL sudah membatasi topik).
    if (payload?.deviceId !== undefined && payload.deviceId !== clientId) {
      return null;
    }

    return clientId;
  }

  /**
   * @param {Buffer|string} rawPayload
   * @param {{ clientId: string }} context
   */
  async function handleAccessRequest(rawPayload, { clientId }) {
    metrics.accessRequests += 1;

    const payload = toObject(rawPayload);
    if (!payload) {
      logger.warn({ clientId }, '[BOX] Payload access/request tidak valid');
      return null;
    }

    const deviceId = deviceIdFor(payload, clientId);
    const requestId =
      typeof payload.requestId === 'string' && payload.requestId.trim()
        ? payload.requestId.trim().slice(0, 128)
        : randomUUID();

    if (!deviceId) {
      await publish(topics.boxAccessResultFor(clientId || 'unknown'), {
        requestId,
        granted: false,
        reason: 'INVALID_DEVICE_ID',
      });
      return null;
    }

    const device = boxStore.getDevice(deviceId);
    const result = otpService.verifyOtp({
      deviceId,
      code: payload.code,
      sessionFactory: (otp) =>
        boxStore.openSession({
          deviceId,
          otpId: otp.id,
          courierName: otp.courierName,
          courierPhone: otp.courierPhone,
          weightBefore: device?.weight ?? 0,
        }),
    });

    const otpRecord = result.otpId
      ? otpService.store.getById(result.otpId)
      : null;

    boxStore.addAccessLog({
      deviceId,
      sessionId: result.sessionId ?? null,
      otpId: result.otpId ?? null,
      result: result.granted ? 'granted' : 'denied',
      reason: result.reason,
      codeMasked: otpRecord?.codeMasked ?? maskCode(payload.code),
      courierName: otpRecord?.courierName ?? null,
      clientId,
    });

    await publish(topics.boxAccessResultFor(deviceId), {
      requestId,
      granted: result.granted,
      reason: result.reason,
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      ...(result.granted && otpRecord ? { expiresAt: otpRecord.expiresAt } : {}),
      ...(result.attemptsLeft !== null && result.attemptsLeft !== undefined
        ? { attemptsLeft: result.attemptsLeft }
        : {}),
    });

    logger.info(
      {
        deviceId,
        granted: result.granted,
        reason: result.reason,
        sessionId: result.sessionId ?? null,
      },
      '[BOX] Permintaan akses diproses',
    );

    return result;
  }

  /**
   * @param {Buffer|string} rawPayload
   * @param {{ clientId: string }} context
   */
  async function handleEvent(rawPayload, { clientId }) {
    metrics.events += 1;

    const payload = toObject(rawPayload);
    if (!payload) {
      logger.warn({ clientId }, '[BOX] Payload event tidak valid');
      return null;
    }

    const deviceId = deviceIdFor(payload, clientId);
    if (!deviceId) {
      logger.warn({ clientId }, '[BOX] Event dari deviceId yang tidak cocok ditolak');
      return null;
    }

    if (!isValidEventType(payload.type)) {
      logger.warn({ clientId, type: payload.type }, '[BOX] Tipe event tidak dikenal');
      return null;
    }

    const event = {
      id: typeof payload.eventId === 'string' ? payload.eventId : undefined,
      deviceId,
      sessionId:
        typeof payload.sessionId === 'string' && payload.sessionId.trim()
          ? payload.sessionId.trim()
          : null,
      type: payload.type,
      weight: isFiniteNumber(payload.weight) ? payload.weight : undefined,
      unit: typeof payload.unit === 'string' ? payload.unit : 'g',
      door: typeof payload.door === 'string' ? payload.door : null,
      lock: typeof payload.lock === 'string' ? payload.lock : null,
      reason: typeof payload.reason === 'string' ? payload.reason : null,
      ts: typeof payload.ts === 'string' ? payload.ts : undefined,
      meta: payload.meta && typeof payload.meta === 'object' ? payload.meta : null,
    };

    const outcome = applyBoxEvent({
      boxStore,
      event,
      minWeightG: packageConfig.minWeightG,
    });

    if (outcome.completed && outcome.session) {
      notificationService
        .notifyPackageReceived({ session: outcome.session })
        .catch((error) => {
          logger.error({ err: error }, '[BOX] Gagal memicu notifikasi paket');
        });
    }

    if (outcome.reason === 'WEIGHT_BELOW_MINIMUM') {
      logger.warn(
        { deviceId, sessionId: event.sessionId, weight: event.weight },
        '[BOX] Berat di bawah batas minimum; sesi tidak diselesaikan',
      );
    }

    return outcome;
  }

  /**
   * @param {Buffer|string} rawPayload
   * @param {{ clientId: string }} context
   */
  async function handleStatus(rawPayload, { clientId }) {
    metrics.statuses += 1;

    const payload = toObject(rawPayload);
    if (!payload) return null;

    const deviceId = deviceIdFor(payload, clientId);
    if (!deviceId) return null;

    if (isFiniteNumber(payload.calibrationFactor)) {
      loadcellStore.setCalibrationFactor(deviceId, payload.calibrationFactor);
    }

    return boxStore.upsertStatus(deviceId, {
      door: payload.door,
      lock: payload.lock,
      weight: payload.weight,
      unit: payload.unit,
      state: payload.state,
      sessionId: payload.sessionId ?? null,
      calibrationFactor: payload.calibrationFactor,
      firmware: payload.firmware,
    });
  }

  /**
   * @param {Buffer|string} rawPayload
   * @param {{ clientId: string }} context
   */
  async function handleCommandAck(rawPayload, { clientId }) {
    metrics.commandAcks += 1;

    const payload = toObject(rawPayload);
    if (!payload) return null;

    const deviceId = deviceIdFor(payload, clientId);
    if (!deviceId) return null;

    const ack = {
      requestId: typeof payload.requestId === 'string' ? payload.requestId : null,
      command: typeof payload.command === 'string' ? payload.command : null,
      success: payload.success === true,
      error: payload.error ?? null,
      factor: isFiniteNumber(payload.factor) ? payload.factor : null,
      ts: typeof payload.ts === 'string' ? payload.ts : new Date().toISOString(),
    };

    if (ack.success && ack.command === 'set_calibration' && isFiniteNumber(ack.factor)) {
      loadcellStore.setCalibrationFactor(deviceId, ack.factor);
    }

    boxStore.setCommandAck(deviceId, ack);
    return ack;
  }

  /**
   * Kirim perintah box dari REST/dashboard.
   *
   * @param {{ deviceId: string, command: string, source?: string, [key: string]: unknown }} input
   */
  async function sendCommand(input) {
    const { deviceId, command, source = 'api', ...rest } = input;

    if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) {
      throw Object.assign(
        new Error('deviceId tidak valid. Gunakan 1-64 karakter A-Z a-z 0-9 . _ : -'),
        { code: 'INVALID_DEVICE_ID', statusCode: 400 },
      );
    }

    if (!COMMANDS.has(command)) {
      throw Object.assign(
        new Error(
          'command harus salah satu dari: unlock, lock, tare, set_calibration, reboot.',
        ),
        { code: 'INVALID_BOX_COMMAND', statusCode: 400 },
      );
    }

    const requestId = randomUUID();
    const payload = {
      requestId,
      command,
      source,
      ...rest,
      requestedAt: new Date().toISOString(),
    };

    metrics.commands += 1;
    boxStore.setCommandAck(deviceId, {
      requestId,
      command,
      success: null,
      status: 'pending',
      ts: payload.requestedAt,
    });

    await publish(topics.boxCommandFor(deviceId), payload, { qos: 1 });

    logger.info({ deviceId, command, requestId, source }, '[BOX] Perintah dikirim');
    return { deviceId, requestId, command, source, requestedAt: payload.requestedAt };
  }

  return {
    handleAccessRequest,
    handleEvent,
    handleStatus,
    handleCommandAck,
    sendCommand,
    metrics,
  };
}

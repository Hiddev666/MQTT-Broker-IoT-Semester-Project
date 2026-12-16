import { Router } from 'express';
import { config } from '../config.js';
import { boxStore } from '../box/store.js';
import { loadcellStore } from '../loadcell/store.js';
import { otpService } from '../otp/service.js';
import { relayStore } from '../relay/store.js';
import { notificationService } from '../services/notificationService.js';
import { sendText } from '../services/whatsappService.js';
import { getWhatsAppStatus } from '../whatsapp.js';
import { apiKeyAuth } from '../middleware/apiKey.js';
import { getMqttStatus, sendBoxCommand, sendRelayCommand } from '../mqtt/index.js';
import { normalizeRelayState } from '../mqtt/relayHandlers.js';

export const apiRouter = Router();

// Semua endpoint di bawah ini dilindungi API key (jika API_KEY diisi di .env).
apiRouter.use(apiKeyAuth);

function queryString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function queryLimit(value, fallback, max) {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function errorResponse(res, error, fallbackCode = 'REQUEST_FAILED') {
  const statusCode =
    error?.statusCode && error.statusCode >= 400 ? error.statusCode : 500;

  return res.status(statusCode).json({
    success: false,
    code: error?.code ?? fallbackCode,
    message: error?.message ?? 'Terjadi kesalahan pada server.',
  });
}

function isTrue(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

/**
 * GET /api/status
 * Status layanan + WhatsApp sebenarnya.
 */
apiRouter.get('/status', (req, res) => {
  const wa = getWhatsAppStatus();

  res.json({
    success: true,
    data: {
      server: { status: 'ok', uptime: process.uptime() },
      whatsapp: {
        enabled: config.whatsapp.enabled,
        connected: wa.connected,
        user: wa.user,
        qr: wa.qr,
        message: config.whatsapp.enabled
          ? wa.connected
            ? 'WhatsApp terhubung.'
            : 'WhatsApp aktif, menunggu login (scan QR).'
          : 'Integrasi WhatsApp/Baileys nonaktif (WHATSAPP_ENABLED=false).',
      },
      otp: otpService.getStats(),
      box: boxStore.getStats(),
    },
  });
});

/**
 * GET /api/mqtt/status
 */
apiRouter.get('/mqtt/status', (req, res) => {
  res.json({ success: true, data: getMqttStatus() });
});

/* ============================ OTP ============================ */

/**
 * POST /api/otp
 * Body: { deviceId, ttlSeconds?, maxAttempts?, courierName?, courierPhone?, sendWhatsApp? }
 * Kode penuh hanya dikembalikan sekali di response ini.
 */
apiRouter.post('/otp', async (req, res) => {
  try {
    const created = otpService.generateOtp({
      deviceId: req.body?.deviceId,
      ttlSeconds: req.body?.ttlSeconds,
      maxAttempts: req.body?.maxAttempts,
      courierName: req.body?.courierName,
      courierPhone: req.body?.courierPhone,
      createdBy: 'web',
    });

    let whatsapp = { status: 'skipped', sentAt: null, error: null };

    if (isTrue(req.body?.sendWhatsApp) && created.courierPhone) {
      const result = await notificationService.sendOtpToCourier({
        to: created.courierPhone,
        code: created.code,
        deviceId: created.deviceId,
        expiresAt: created.expiresAt,
        courierName: created.courierName,
      });
      whatsapp = {
        status: result.status,
        sentAt: result.sentAt ?? null,
        error: result.error ?? null,
      };
      otpService.store.markWhatsApp(created.id, whatsapp);
    }

    return res.status(201).json({
      success: true,
      message: 'OTP dibuat. Kode hanya ditampilkan sekali.',
      data: { ...created, whatsapp },
    });
  } catch (error) {
    return errorResponse(res, error, 'OTP_CREATE_FAILED');
  }
});

/**
 * GET /api/otp?deviceId=&status=&limit=
 */
apiRouter.get('/otp', (req, res) => {
  const limit = queryLimit(req.query.limit, 50, 500);
  const data = otpService.store.list({
    deviceId: queryString(req.query.deviceId),
    status: queryString(req.query.status),
    limit,
  });

  return res.json({ success: true, count: data.length, data });
});

/**
 * GET /api/otp/:id
 */
apiRouter.get('/otp/:id', (req, res) => {
  const record = otpService.store.getById(req.params.id);
  if (!record) {
    return res.status(404).json({
      success: false,
      code: 'OTP_NOT_FOUND',
      message: 'OTP tidak ditemukan.',
    });
  }
  return res.json({ success: true, data: record });
});

/**
 * POST /api/otp/:id/revoke
 */
apiRouter.post('/otp/:id/revoke', (req, res) => {
  try {
    const record = otpService.revokeOtp(req.params.id);
    if (!record) {
      return res.status(404).json({
        success: false,
        code: 'OTP_NOT_FOUND',
        message: 'OTP tidak ditemukan.',
      });
    }
    return res.json({ success: true, message: 'OTP dicabut.', data: record });
  } catch (error) {
    return errorResponse(res, error, 'OTP_REVOKE_FAILED');
  }
});

/* ============================ BOX ============================ */

function deviceFallback(deviceId) {
  const relay = relayStore.get(deviceId);
  const sample = loadcellStore.getLatest(deviceId);
  const lastSeenAt = relay?.lastSeenAt ?? sample?.receivedAt ?? null;
  const lastSeenMs = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;

  return {
    deviceId,
    door: 'unknown',
    lock: relay?.state === 'on' ? 'unlocked' : relay?.state === 'off' ? 'locked' : 'unknown',
    weight: sample?.weight ?? 0,
    unit: sample?.unit ?? 'g',
    state: 'UNKNOWN',
    sessionId: null,
    calibrationFactor: loadcellStore.getCalibrationFactor(deviceId) ?? config.calibration.defaultFactor,
    firmware: null,
    lastSeenAt,
    lastEventAt: null,
    lastAccessAt: null,
    lastCommandAck: relay?.lastCommand ?? null,
    online:
      Number.isFinite(lastSeenMs) &&
      Date.now() - lastSeenMs <= config.relay.onlineTimeoutMs,
  };
}

/**
 * GET /api/box/devices
 */
apiRouter.get('/box/devices', (req, res) => {
  const devices = new Map(boxStore.listDevices().map((device) => [device.deviceId, device]));

  for (const relay of relayStore.list()) {
    if (!devices.has(relay.deviceId)) {
      devices.set(relay.deviceId, deviceFallback(relay.deviceId));
    }
  }
  for (const sample of loadcellStore.getDevices()) {
    if (!devices.has(sample.deviceId)) {
      devices.set(sample.deviceId, deviceFallback(sample.deviceId));
    }
  }

  const data = Array.from(devices.values()).sort((a, b) =>
    (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''),
  );

  return res.json({ success: true, count: data.length, data });
});

/**
 * GET /api/box/:deviceId
 */
apiRouter.get('/box/:deviceId', (req, res) => {
  const deviceId = req.params.deviceId;
  const device = boxStore.getDevice(deviceId) ?? deviceFallback(deviceId);

  const [lastSession] = boxStore.listSessions({ deviceId, limit: 1 });
  const [lastEvent] = boxStore.listEvents({ deviceId, limit: 1 });

  if (!device.lastSeenAt && !lastSession) {
    return res.status(404).json({
      success: false,
      code: 'DEVICE_NOT_FOUND',
      message: `Device "${deviceId}" belum pernah terlihat.`,
    });
  }

  return res.json({
    success: true,
    data: {
      ...device,
      calibrationFactor:
        loadcellStore.getCalibrationFactor(deviceId) ?? device.calibrationFactor,
      lastSession: lastSession ?? null,
      lastEvent: lastEvent ?? null,
    },
  });
});

/**
 * GET /api/box/:deviceId/sessions?limit=
 */
apiRouter.get('/box/:deviceId/sessions', (req, res) => {
  const limit = queryLimit(req.query.limit, 50, 500);
  const data = boxStore.listSessions({ deviceId: req.params.deviceId, limit });
  return res.json({ success: true, count: data.length, data });
});

/**
 * GET /api/box/:deviceId/events?limit=
 */
apiRouter.get('/box/:deviceId/events', (req, res) => {
  const limit = queryLimit(req.query.limit, 50, 500);
  const data = boxStore.listEvents({ deviceId: req.params.deviceId, limit });
  return res.json({ success: true, count: data.length, data });
});

/**
 * GET /api/access-logs?deviceId=&limit=
 */
apiRouter.get('/access-logs', (req, res) => {
  const limit = queryLimit(req.query.limit, 50, 500);
  const data = boxStore.listAccessLogs({
    deviceId: queryString(req.query.deviceId),
    result: queryString(req.query.result),
    limit,
  });
  return res.json({ success: true, count: data.length, data });
});

/**
 * POST /api/box/:deviceId/unlock
 * Buka kunci darurat (source emergency) + catat di access log.
 */
apiRouter.post('/box/:deviceId/unlock', async (req, res) => {
  const deviceId = req.params.deviceId;
  const reason = queryString(req.body?.reason) ?? 'EMERGENCY_UNLOCK';

  try {
    const command = await sendBoxCommand({
      deviceId,
      command: 'unlock',
      source: 'emergency',
      reason,
    });

    boxStore.addAccessLog({
      deviceId,
      result: 'granted',
      reason,
      clientId: 'web',
    });

    return res.status(202).json({
      success: true,
      message: `Perintah buka darurat dikirim ke ${deviceId}.`,
      data: command,
    });
  } catch (error) {
    return errorResponse(res, error, 'UNLOCK_FAILED');
  }
});

/**
 * POST /api/box/:deviceId/lock
 */
apiRouter.post('/box/:deviceId/lock', async (req, res) => {
  try {
    const command = await sendBoxCommand({
      deviceId: req.params.deviceId,
      command: 'lock',
      source: 'web',
    });

    return res.status(202).json({
      success: true,
      message: `Perintah kunci dikirim ke ${req.params.deviceId}.`,
      data: command,
    });
  } catch (error) {
    return errorResponse(res, error, 'LOCK_FAILED');
  }
});

/**
 * POST /api/box/:deviceId/calibrate
 * Body: { factor } atau { knownWeight, raw }
 */
apiRouter.post('/box/:deviceId/calibrate', async (req, res) => {
  const deviceId = req.params.deviceId;

  try {
    let factor = Number(req.body?.factor);

    if (!Number.isFinite(factor)) {
      const knownWeight = Number(req.body?.knownWeight);
      const raw = Number(req.body?.raw);

      if (!Number.isFinite(knownWeight) || knownWeight <= 0 || !Number.isFinite(raw)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_CALIBRATION_INPUT',
          message: 'Kirim { factor } atau { knownWeight (>0), raw }.',
        });
      }

      factor = raw / knownWeight;
    }

    if (
      !Number.isFinite(factor) ||
      factor < config.calibration.minFactor ||
      factor > config.calibration.maxFactor
    ) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CALIBRATION_FACTOR',
        message: `Factor harus antara ${config.calibration.minFactor} dan ${config.calibration.maxFactor}.`,
      });
    }

    const command = await sendBoxCommand({
      deviceId,
      command: 'set_calibration',
      source: 'web',
      factor,
    });

    return res.status(202).json({
      success: true,
      message: `Kalibrasi factor ${factor} dikirim ke ${deviceId}.`,
      data: { ...command, factor },
    });
  } catch (error) {
    return errorResponse(res, error, 'CALIBRATION_FAILED');
  }
});

/**
 * POST /api/box/:deviceId/tare
 */
apiRouter.post('/box/:deviceId/tare', async (req, res) => {
  try {
    const command = await sendBoxCommand({
      deviceId: req.params.deviceId,
      command: 'tare',
      source: 'web',
    });

    return res.status(202).json({
      success: true,
      message: `Perintah tare dikirim ke ${req.params.deviceId}.`,
      data: command,
    });
  } catch (error) {
    return errorResponse(res, error, 'TARE_FAILED');
  }
});

/* ========================= WHATSAPP ========================= */

/**
 * GET /api/whatsapp/status
 */
apiRouter.get('/whatsapp/status', (req, res) => {
  const status = getWhatsAppStatus();
  res.json({
    success: true,
    data: {
      enabled: config.whatsapp.enabled,
      connected: status.connected,
      user: status.user,
      qr: status.qr,
      ownerNumber: config.whatsapp.ownerNumber || null,
      notifyOwnerOnPackage: config.whatsapp.notifyOwnerOnPackage,
    },
  });
});

/**
 * POST /api/whatsapp/send
 * Body: { to, message }
 */
apiRouter.post('/whatsapp/send', async (req, res) => {
  try {
    const result = await sendText({
      to: req.body?.to,
      message: req.body?.message,
    });

    return res.json({
      success: true,
      message: 'Pesan WhatsApp terkirim.',
      data: result,
    });
  } catch (error) {
    return errorResponse(res, error, 'WHATSAPP_SEND_FAILED');
  }
});

/**
 * POST /api/notifications/:sessionId/resend
 */
apiRouter.post('/notifications/:sessionId/resend', async (req, res) => {
  try {
    const result = await notificationService.resendPackageNotification(
      req.params.sessionId,
    );

    if (result?.reason === 'SESSION_NOT_FOUND') {
      return res.status(404).json({
        success: false,
        code: 'SESSION_NOT_FOUND',
        message: 'Sesi paket tidak ditemukan.',
      });
    }

    return res.json({
      success: result.status === 'sent',
      message:
        result.status === 'sent'
          ? 'Notifikasi berhasil dikirim ulang.'
          : 'Notifikasi belum terkirim; cek status WhatsApp.',
      data: result,
    });
  } catch (error) {
    return errorResponse(res, error, 'NOTIFICATION_RESEND_FAILED');
  }
});

/* ========================= LOAD CELL ========================= */

/**
 * GET /api/loadcell/latest?deviceId=<id>
 */
apiRouter.get('/loadcell/latest', (req, res) => {
  const deviceId = queryString(req.query.deviceId);
  const latest = loadcellStore.getLatest(deviceId);

  if (deviceId && !latest) {
    return res.status(404).json({
      success: false,
      code: 'NOT_FOUND',
      message: `Belum ada data load cell untuk device "${deviceId}".`,
    });
  }

  return res.json({
    success: true,
    count: Array.isArray(latest) ? latest.length : latest ? 1 : 0,
    data: latest,
  });
});

/**
 * GET /api/loadcell/history?deviceId=<id>&limit=<n>
 */
apiRouter.get('/loadcell/history', (req, res) => {
  const deviceId = queryString(req.query.deviceId);
  const stats = loadcellStore.getStats();
  const limit = queryLimit(req.query.limit, 50, stats.historyLimit);
  const samples = loadcellStore.getHistory({ deviceId, limit });

  return res.json({
    success: true,
    deviceId: deviceId ?? null,
    limit,
    count: samples.length,
    data: samples,
  });
});

/**
 * GET /api/loadcell/devices
 */
apiRouter.get('/loadcell/devices', (req, res) => {
  const devices = loadcellStore.getDevices();

  return res.json({
    success: true,
    count: devices.length,
    data: devices,
  });
});

/**
 * GET /api/loadcell/stats
 */
apiRouter.get('/loadcell/stats', (req, res) => {
  const mqtt = getMqttStatus();

  return res.json({
    success: true,
    data: {
      ...loadcellStore.getStats(),
      calibrationFactors: loadcellStore.listCalibrationFactors(),
      mqtt: mqtt.loadcell,
    },
  });
});

/* =========================== RELAY =========================== */

function relayPlaceholder(deviceId, sample) {
  const stats = relayStore.getStats();
  const lastSeenMs = sample ? Date.parse(sample.receivedAt) : Number.NaN;

  return {
    deviceId,
    state: 'unknown',
    source: null,
    updatedAt: null,
    lastSeenAt: sample?.receivedAt ?? null,
    online:
      Number.isFinite(lastSeenMs) &&
      Date.now() - lastSeenMs <= stats.onlineTimeoutMs,
    lastCommand: null,
  };
}

/**
 * GET /api/relay/devices
 */
apiRouter.get('/relay/devices', (req, res) => {
  const now = Date.now();
  const devices = new Map();

  for (const device of relayStore.list(now)) {
    devices.set(device.deviceId, device);
  }

  for (const sample of loadcellStore.getDevices()) {
    if (!devices.has(sample.deviceId)) {
      devices.set(sample.deviceId, relayPlaceholder(sample.deviceId, sample));
    }
  }

  const data = Array.from(devices.values()).sort((a, b) =>
    (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''),
  );

  return res.json({ success: true, count: data.length, data });
});

/**
 * GET /api/relay/stats
 */
apiRouter.get('/relay/stats', (req, res) => {
  res.json({ success: true, data: relayStore.getStats() });
});

/**
 * GET /api/relay/:deviceId
 */
apiRouter.get('/relay/:deviceId', (req, res) => {
  const deviceId = req.params.deviceId;
  const device = relayStore.get(deviceId);

  if (device) {
    return res.json({ success: true, data: device });
  }

  const sample = loadcellStore.getLatest(deviceId);
  if (!sample) {
    return res.status(404).json({
      success: false,
      code: 'NOT_FOUND',
      message: `Device "${deviceId}" belum pernah terlihat.`,
    });
  }

  return res.json({
    success: true,
    data: relayPlaceholder(deviceId, sample),
  });
});

/**
 * POST /api/relay/:deviceId
 * Body: { "state": "on" | "off" | "toggle" }
 */
apiRouter.post('/relay/:deviceId', async (req, res) => {
  const deviceId = req.params.deviceId;
  const requested = req.body?.state ?? req.body?.command ?? req.body?.action;
  const state = normalizeRelayState(requested);

  if (!state) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_RELAY_STATE',
      message: 'Field "state" harus "on", "off", atau "toggle".',
    });
  }

  try {
    const command = await sendRelayCommand({ deviceId, state, source: 'web' });

    return res.status(202).json({
      success: true,
      message: `Perintah "${state}" dikirim ke ${deviceId}.`,
      data: command,
    });
  } catch (error) {
    return errorResponse(res, error, 'RELAY_COMMAND_FAILED');
  }
});

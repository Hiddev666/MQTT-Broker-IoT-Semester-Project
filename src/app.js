import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import { getMqttStatus } from './mqtt/index.js';
import { apiRouter } from './routes/api.js';
import { getWhatsAppStatus } from './whatsapp.js';

const publicDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'public',
);

function buildCorsOptions() {
  if (!config.corsOrigin || config.corsOrigin === '*') {
    return { origin: '*' };
  }

  const origins = config.corsOrigin
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  return { origin: origins };
}

function apiInfo() {
  const mqtt = getMqttStatus();
  const whatsapp = getWhatsAppStatus();

  return {
    name: 'Smart Package Box (Express + MQTT Aedes)',
    status: 'ok',
    whatsapp: {
      enabled: config.whatsapp.enabled,
      connected: whatsapp.connected,
    },
    ui: 'GET /',
    endpoints: {
      health: 'GET /health',
      info: 'GET /api/info',
      status: 'GET /api/status',
      mqttStatus: 'GET /api/mqtt/status',
      otpCreate: 'POST /api/otp',
      otpList: 'GET /api/otp?deviceId=&status=&limit=',
      otpDetail: 'GET /api/otp/:id',
      otpRevoke: 'POST /api/otp/:id/revoke',
      boxDevices: 'GET /api/box/devices',
      boxDetail: 'GET /api/box/:deviceId',
      boxSessions: 'GET /api/box/:deviceId/sessions?limit=',
      boxEvents: 'GET /api/box/:deviceId/events?limit=',
      accessLogs: 'GET /api/access-logs?deviceId=&limit=',
      boxUnlock: 'POST /api/box/:deviceId/unlock  {"reason":"..."}',
      boxLock: 'POST /api/box/:deviceId/lock',
      boxCalibrate: 'POST /api/box/:deviceId/calibrate  {"factor":101.7}',
      boxTare: 'POST /api/box/:deviceId/tare',
      whatsappStatus: 'GET /api/whatsapp/status',
      whatsappSend: 'POST /api/whatsapp/send  {"to":"628xx","message":"..."}',
      notificationResend: 'POST /api/notifications/:sessionId/resend',
      loadcellLatest: 'GET /api/loadcell/latest?deviceId=<id>',
      loadcellHistory: 'GET /api/loadcell/history?deviceId=<id>&limit=<n>',
      loadcellDevices: 'GET /api/loadcell/devices',
      loadcellStats: 'GET /api/loadcell/stats',
      relayDevices: 'GET /api/relay/devices',
      relayState: 'GET /api/relay/:deviceId',
      relayCommand: 'POST /api/relay/:deviceId  {"state":"on|off|toggle"}',
      relayStats: 'GET /api/relay/stats',
    },
    mqtt: {
      enabled: mqtt.enabled,
      running: mqtt.running,
      host: mqtt.host,
      port: mqtt.port,
      wsEnabled: mqtt.wsEnabled,
      wsPort: mqtt.wsPort,
      wsPath: mqtt.wsPath,
      topics: mqtt.topics,
    },
  };
}

export function createApp() {
  const app = express();

  app.disable('x-powered-by');

  // Izinkan akses dari frontend / device IoT lain.
  app.use(cors(buildCorsOptions()));
  app.use(express.json({ limit: '1mb' }));

  // Web UI (dashboard relay + load cell).
  app.use(
    express.static(publicDir, {
      index: 'index.html',
      etag: false,
      maxAge: 0,
    }),
  );

  // Info publik (tanpa API key) untuk dashboard & diagnosa.
  app.get('/api/info', (req, res) => {
    res.json(apiInfo());
  });

  app.get('/health', (req, res) => {
    const mqtt = getMqttStatus();
    const whatsapp = getWhatsAppStatus();

    res.json({
      status: 'ok',
      uptime: process.uptime(),
      mqtt: {
        enabled: mqtt.enabled,
        running: mqtt.running,
        clients: mqtt.clients,
      },
      whatsapp: {
        enabled: config.whatsapp.enabled,
        connected: whatsapp.connected,
      },
      loadcell: {
        devices: mqtt.loadcell.devices,
        historySize: mqtt.loadcell.historySize,
        lastReceivedAt: mqtt.loadcell.lastReceivedAt,
      },
      relay: {
        devices: mqtt.relay.devices,
        commandsSent: mqtt.relay.commandsSent,
        acksOk: mqtt.relay.acksOk,
        acksFailed: mqtt.relay.acksFailed,
      },
      box: mqtt.box,
      otp: mqtt.otp,
    });
  });

  app.use('/api', apiRouter);

  // 404
  app.use((req, res) => {
    res.status(404).json({ success: false, message: 'Endpoint tidak ditemukan.' });
  });

  // Error handler global (termasuk body JSON yang tidak valid).
  app.use((error, req, res, next) => {
    if (error?.type === 'entity.parse.failed') {
      return res.status(400).json({ success: false, message: 'Body request bukan JSON yang valid.' });
    }

    console.error('[Server] Error tidak tertangani:', error);
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server.' });
  });

  return app;
}

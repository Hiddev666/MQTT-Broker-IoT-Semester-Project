import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const toInt = (value, fallback) => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const toBool = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'y', 'on'].includes(String(value).toLowerCase());
};

const digitsOnly = (value) => String(value ?? '').replace(/\D/g, '');

export const config = {
  port: toInt(process.env.PORT, 3000),
  nodeEnv: process.env.NODE_ENV?.trim() || 'development',

  // CORS: "*" untuk semua origin, atau daftar origin dipisahkan koma.
  corsOrigin: process.env.CORS_ORIGIN?.trim() || '*',

  // Jika diisi, semua endpoint /api wajib mengirim header x-api-key.
  apiKey: process.env.API_KEY?.trim() || '',

  // Folder penyimpanan sesi WhatsApp (auth state Baileys).
  sessionDir: process.env.SESSION_DIR?.trim() || './sessions',

  // Login via pairing code (tanpa scan QR).
  usePairingCode: toBool(process.env.USE_PAIRING_CODE),
  whatsappNumber: digitsOnly(process.env.WHATSAPP_NUMBER),

  // Integrasi WhatsApp/Baileys. Default nonaktif agar broker tetap bisa
  // berjalan tanpa login (bukan breaking change).
  whatsapp: {
    enabled: toBool(process.env.WHATSAPP_ENABLED, false),
    ownerNumber: digitsOnly(process.env.OWNER_WHATSAPP_NUMBER),
    notifyOwnerOnPackage: toBool(process.env.NOTIFY_OWNER_ON_PACKAGE, true),
  },

  // Kode OTP sekali-pakai untuk membuka kotak paket.
  otp: {
    length: Math.min(8, Math.max(4, toInt(process.env.OTP_LENGTH, 6))),
    ttlSeconds: Math.max(30, toInt(process.env.OTP_TTL_SECONDS, 300)),
    maxAttempts: Math.max(1, toInt(process.env.OTP_MAX_ATTEMPTS, 5)),
    hashSecret: process.env.OTP_HASH_SECRET?.trim() || '',
    rateLimitPerMinute: Math.max(0, toInt(process.env.OTP_RATE_LIMIT_PER_MINUTE, 10)),
  },

  // Validasi alur paket.
  package: {
    minWeightG: Math.max(0, toInt(process.env.PACKAGE_MIN_WEIGHT_G, 50)),
    weightStableMs: Math.max(0, toInt(process.env.PACKAGE_WEIGHT_STABLE_MS, 1500)),
    flowTimeoutMs: Math.max(10_000, toInt(process.env.PACKAGE_FLOW_TIMEOUT_MS, 600_000)),
  },

  // Kalibrasi load cell.
  calibration: {
    defaultFactor: Number.parseFloat(process.env.LOADCELL_DEFAULT_FACTOR ?? '') || 101.785,
    minFactor: Number.parseFloat(process.env.LOADCELL_MIN_FACTOR ?? '') || 0.001,
    maxFactor: Number.parseFloat(process.env.LOADCELL_MAX_FACTOR ?? '') || 1_000_000,
  },

  // Kode negara untuk nomor lokal, mis. 08xx -> 628xx.
  defaultCountryCode: digitsOnly(process.env.DEFAULT_COUNTRY_CODE) || '62',

  logLevel: process.env.LOG_LEVEL?.trim() || 'warn',

  // Broker MQTT embedded (Aedes).
  mqtt: {
    enabled: toBool(process.env.MQTT_ENABLED, true),
    host: process.env.MQTT_HOST?.trim() || '0.0.0.0',
    port: toInt(process.env.MQTT_PORT, 1883),

    // MQTT over WebSocket (opsional, untuk browser/dashboard).
    wsEnabled: toBool(process.env.MQTT_WS_ENABLED, false),
    wsPort: toInt(process.env.MQTT_WS_PORT, 8083),
    wsPath: process.env.MQTT_WS_PATH?.trim() || '/mqtt',

    // Kredensial broker. Jika password kosong, API_KEY dipakai sebagai fallback.
    username: process.env.MQTT_USERNAME?.trim() || '',
    password: process.env.MQTT_PASSWORD?.trim() || '',

    topicPrefix: process.env.MQTT_TOPIC_PREFIX?.trim() || 'iot',
    maxPayloadBytes: toInt(process.env.MQTT_MAX_PAYLOAD_BYTES, 16384),
    heartbeatMs: toInt(process.env.MQTT_HEARTBEAT_MS, 30000),
    maxClients: toInt(process.env.MQTT_MAX_CLIENTS, 500),
  },

  // Data sensor load cell dari ESP32.
  loadcell: {
    historyLimit: toInt(process.env.LOADCELL_HISTORY_LIMIT, 1000),
    maxPayloadBytes: toInt(process.env.LOADCELL_MAX_PAYLOAD_BYTES, 4096),

    // Batas sample per client per menit. 0 = nonaktif.
    // Default 600 = 10 sample/detik; sesuaikan dengan laju sensor.
    rateLimitPerMinute: toInt(process.env.LOADCELL_RATE_LIMIT_PER_MINUTE, 600),
  },

  // Kontrol relay lewat MQTT.
  relay: {
    // Perintah dianggap timeout bila ack tidak diterima dalam waktu ini.
    ackTimeoutMs: toInt(process.env.RELAY_ACK_TIMEOUT_MS, 5000),

    // Device dianggap offline bila tidak ada kabar selama waktu ini.
    onlineTimeoutMs: toInt(process.env.RELAY_ONLINE_TIMEOUT_MS, 30000),
  },
};

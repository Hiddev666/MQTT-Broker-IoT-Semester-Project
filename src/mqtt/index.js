/**
 * Orkestrasi broker MQTT: start/stop, listener data load cell, metrik.
 *
 * Broker ini adalah endpoint utama device IoT. Integrasi WhatsApp/Baileys
 * sengaja tidak diimpor di sini agar broker bisa berjalan mandiri.
 */
import pino from 'pino';
import { config as appConfig } from '../config.js';
import { boxStore as defaultBoxStore } from '../box/store.js';
import { loadcellStore } from '../loadcell/store.js';
import { otpService as defaultOtpService } from '../otp/service.js';
import { notificationService as defaultNotificationService } from '../services/notificationService.js';
import { relayStore } from '../relay/store.js';
import { createAuthHandlers, resolveBrokerCredentials } from './auth.js';
import {
  closeBroker,
  closeTcpServer,
  closeWsServer,
  createBroker,
  startTcpServer,
  startWsServer,
} from './broker.js';
import { createBoxHandlers } from './boxHandlers.js';
import { createLoadcellHandlers } from './loadcellHandlers.js';
import { createRateLimiter } from './rateLimit.js';
import { createRelayHandlers } from './relayHandlers.js';
import {
  createTopics,
  isLoadcellInputTopic,
  parseBoxTopic,
  parseRelayTopic,
} from './topics.js';

const logger = pino({ level: appConfig.logLevel });

let state = null;

function displayHost(host) {
  return host === '0.0.0.0' || host === '::' ? 'localhost' : host;
}

function addressPort(server, fallback) {
  try {
    const address = server?.address?.();
    return address && typeof address === 'object' ? address.port : fallback;
  } catch {
    return fallback;
  }
}

function topicsSnapshot(topics) {
  return {
    loadcell: topics.loadcell,
    ack: topics.loadcellAck,
    ackWildcard: topics.loadcellAckWildcard,
    latest: topics.loadcellLatest,
    latestWildcard: topics.loadcellLatestWildcard,
    relaySet: `${topics.relayBase}/<deviceId>/set`,
    relayState: `${topics.relayBase}/<deviceId>/state`,
    relayAck: `${topics.relayBase}/<deviceId>/ack`,
    relayWildcard: topics.relayWildcard,
    boxAccessRequest: `${topics.boxBase}/<deviceId>/access/request`,
    boxAccessResult: `${topics.boxBase}/<deviceId>/access/result`,
    boxEvent: `${topics.boxBase}/<deviceId>/event`,
    boxStatus: `${topics.boxBase}/<deviceId>/status`,
    boxCommand: `${topics.boxBase}/<deviceId>/command`,
    boxCommandAck: `${topics.boxBase}/<deviceId>/command/ack`,
    boxWildcard: topics.boxWildcard,
    whatsappStatus: topics.status,
  };
}

/**
 * Menjalankan broker MQTT. Aman dipanggil berulang (idempotent).
 *
 * @param {Partial<typeof appConfig.mqtt> & {
 *   loadcell?: Partial<typeof appConfig.loadcell>,
 *   store?: ReturnType<typeof import('../loadcell/store.js').createLoadcellStore>,
 * }} [overrides]
 *   Override konfigurasi (dipakai integration test) dan injeksi store.
 */
export async function startMqtt(overrides = {}) {
  if (state) return getMqttStatus();

  const {
    loadcell: loadcellOverrides,
    otp: otpOverrides,
    package: packageOverrides,
    store: storeOverride,
    boxStore: boxStoreOverride = defaultBoxStore,
    otpService: otpServiceOverride,
    notificationService: notificationServiceOverride,
    ...optionOverrides
  } = overrides;
  const options = { ...appConfig.mqtt, ...optionOverrides };
  const loadcellOptions = { ...appConfig.loadcell, ...(loadcellOverrides ?? {}) };
  const packageOptions = { ...appConfig.package, ...(packageOverrides ?? {}) };
  const store = storeOverride ?? loadcellStore;
  const otpService = otpServiceOverride ?? defaultOtpService;
  const notificationService =
    notificationServiceOverride ?? defaultNotificationService;

  if (!options.enabled) {
    console.log('[MQTT] Broker dinonaktifkan (MQTT_ENABLED=false).');
    return getMqttStatus();
  }

  // Port 0 = ephemeral (dipakai test), tidak mungkin bentrok.
  if (options.port !== 0 && options.port === appConfig.port) {
    throw new Error(
      `[MQTT] MQTT_PORT (${options.port}) tidak boleh sama dengan PORT HTTP (${appConfig.port}).`,
    );
  }

  if (options.wsEnabled) {
    if (options.wsPort !== 0 && options.wsPort === appConfig.port) {
      throw new Error(
        `[MQTT] MQTT_WS_PORT (${options.wsPort}) tidak boleh sama dengan PORT HTTP (${appConfig.port}).`,
      );
    }
    if (options.wsPort !== 0 && options.wsPort === options.port) {
      throw new Error(
        `[MQTT] MQTT_WS_PORT (${options.wsPort}) tidak boleh sama dengan MQTT_PORT (${options.port}).`,
      );
    }
  }

  const credentials = resolveBrokerCredentials(options);
  if (!credentials.required && appConfig.nodeEnv === 'production') {
    throw new Error(
      '[MQTT] Kredensial broker wajib diisi di production. Set MQTT_PASSWORD atau API_KEY, ' +
        'atau nonaktifkan broker dengan MQTT_ENABLED=false.',
    );
  }

  const topics = createTopics(options.topicPrefix);
  const auth = createAuthHandlers({ topics, ...credentials });
  const broker = await createBroker({ auth, heartbeatInterval: options.heartbeatMs });

  const metrics = {
    samplesReceived: 0,
    samplesStored: 0,
    samplesInvalid: 0,
    samplesRateLimited: 0,
  };
  const rateLimiter = createRateLimiter({ limit: loadcellOptions.rateLimitPerMinute });
  const loadcellHandlers = createLoadcellHandlers({
    broker,
    topics,
    store,
    rateLimiter,
    maxPayloadBytes: loadcellOptions.maxPayloadBytes,
    metrics,
  });
  const relayHandlers = createRelayHandlers({ broker, topics, store: relayStore });
  const boxMetrics = {
    accessRequests: 0,
    events: 0,
    statuses: 0,
    commands: 0,
    commandAcks: 0,
  };
  const boxHandlers = createBoxHandlers({
    broker,
    topics,
    otpService,
    boxStore: boxStoreOverride,
    notificationService,
    packageOptions,
    metrics: boxMetrics,
  });

  let tcpServer;
  let wsServer;

  try {
    broker.on('publish', (packet, client) => {
      // client null = publish internal server (ack/latest/command), bukan dari device.
      if (!client) return;

      if (isLoadcellInputTopic(packet.topic, topics)) {
        loadcellHandlers
          .handleReading(packet.payload, { clientId: client.id, topic: packet.topic })
          .then((ack) => {
            // Load cell dipakai sebagai heartbeat untuk status online relay.
            if (ack?.success && ack.deviceId) {
              relayStore.touch(ack.deviceId);
            }
          })
          .catch((error) => {
            logger.error({ err: error, clientId: client.id }, '[MQTT] Handler load cell error');
          });
        return;
      }

      if (parseRelayTopic(packet.topic, topics)) {
        relayHandlers.handlePublish(packet.topic, packet.payload, {
          clientId: client.id,
        });
        return;
      }

      const box = parseBoxTopic(packet.topic, topics);
      if (box) {
        const context = { clientId: client.id };
        let task = null;

        if (box.kind === 'access/request') {
          task = boxHandlers.handleAccessRequest(packet.payload, context);
        } else if (box.kind === 'event') {
          task = boxHandlers.handleEvent(packet.payload, context);
        } else if (box.kind === 'status') {
          task = boxHandlers.handleStatus(packet.payload, context);
        } else if (box.kind === 'command/ack') {
          task = boxHandlers.handleCommandAck(packet.payload, context);
        }

        if (task) {
          task
            .then(() => relayStore.touch(box.deviceId))
            .catch((error) => {
              logger.error(
                { err: error, clientId: client.id, kind: box.kind },
                '[MQTT] Handler box error',
              );
            });
        }
      }
    });

    broker.on('client', (client) => {
      logger.info({ clientId: client.id }, '[MQTT] Client terhubung');
    });

    broker.on('clientDisconnect', (client) => {
      logger.info({ clientId: client.id }, '[MQTT] Client terputus');
    });

    broker.on('clientError', (client, error) => {
      logger.warn(
        {
          clientId: client?.id,
          username: client?.user,
          remoteAddress: client?.conn?.remoteAddress,
          remotePort: client?.conn?.remotePort,
          code: error?.code,
          message: error?.message,
          err: error,
        },
        '[MQTT] Client error',
      );
    });

    broker.on('connectionError', (client, error) => {
      logger.warn(
        {
          clientId: client?.id,
          remoteAddress: client?.conn?.remoteAddress,
          remotePort: client?.conn?.remotePort,
          code: error?.code,
          message: error?.message,
          err: error,
        },
        '[MQTT] Koneksi client gagal sebelum CONNECT',
      );
    });

    tcpServer = await startTcpServer(broker, {
      host: options.host,
      port: options.port,
      maxClients: options.maxClients,
    });

    if (options.wsEnabled) {
      wsServer = await startWsServer(broker, {
        host: options.host,
        port: options.wsPort,
        path: options.wsPath,
        maxClients: options.maxClients,
      });
    }

    state = {
      broker,
      tcpServer,
      wsServer,
      loadcellHandlers,
      relayHandlers,
      boxHandlers,
      boxStore: boxStoreOverride,
      otpService,
      notificationService,
      boxMetrics,
      topics,
      store,
      metrics,
      rateLimiter,
      startedAt: Date.now(),
      options,
      loadcellOptions,
      packageOptions,
    };

    const tcpPort = addressPort(tcpServer, options.port);
    console.log(`[MQTT] Broker berjalan di mqtt://${displayHost(options.host)}:${tcpPort}`);

    if (wsServer) {
      const wsPort = addressPort(wsServer, options.wsPort);
      console.log(`[MQTT] WebSocket berjalan di ws://${displayHost(options.host)}:${wsPort}${options.wsPath}`);
    }

    if (!credentials.required) {
      console.warn(
        '[MQTT] Broker berjalan tanpa autentikasi. Jangan ekspos ke jaringan publik; ' +
          'isi MQTT_PASSWORD atau API_KEY.',
      );
    }

    console.log(`[MQTT] Loadcell : ${topics.loadcell} (device -> server, QoS 0/1)`);
    console.log(`[MQTT] Ack      : ${topics.loadcellAck} / ${topics.loadcellAckPrefix}<deviceId>`);
    console.log(`[MQTT] Latest   : ${topics.loadcellLatestPrefix}<deviceId> (retained)`);
    console.log(`[MQTT] Relay    : ${topics.relayBase}/<deviceId>/set|state|ack`);
    console.log(`[MQTT] Box      : ${topics.boxBase}/<deviceId>/access|event|status|command`);
    console.log(
      `[MQTT] Rate limit sample: ${loadcellOptions.rateLimitPerMinute || 'nonaktif'} /client/menit`,
    );

    return getMqttStatus();
  } catch (error) {
    state = null;

    await Promise.allSettled([
      closeTcpServer(tcpServer),
      closeWsServer(wsServer),
      closeBroker(broker),
    ]);

    throw error;
  }
}

export async function stopMqtt() {
  const current = state;
  if (!current) return;

  // Tandai berhenti lebih dulu agar startMqtt tidak menganggap broker masih hidup.
  state = null;

  await Promise.allSettled([
    closeTcpServer(current.tcpServer),
    closeWsServer(current.wsServer),
    closeBroker(current.broker),
  ]);

  current.rateLimiter?.clear();
  console.log('[MQTT] Broker dihentikan.');
}

/**
 * Status broker untuk endpoint HTTP /api/mqtt/status.
 */
export function getMqttStatus() {
  const options = state?.options ?? appConfig.mqtt;
  const loadcellOptions = state?.loadcellOptions ?? appConfig.loadcell;
  const topics = state?.topics ?? createTopics(options.topicPrefix);
  const store = state?.store ?? loadcellStore;
  const stats = store.getStats();

  return {
    enabled: Boolean(options.enabled),
    running: Boolean(state),
    host: options.host,
    port: addressPort(state?.tcpServer, options.port),
    wsEnabled: Boolean(options.wsEnabled),
    wsPort: addressPort(state?.wsServer, options.wsPort),
    wsPath: options.wsPath,
    clients: state?.broker?.connectedClients ?? 0,
    startedAt: state ? new Date(state.startedAt).toISOString() : null,
    uptimeSeconds: state ? Math.round((Date.now() - state.startedAt) / 1000) : 0,
    loadcell: {
      rateLimitPerMinute: loadcellOptions.rateLimitPerMinute,
      maxPayloadBytes: loadcellOptions.maxPayloadBytes,
      samplesReceived: state?.metrics.samplesReceived ?? 0,
      samplesStored: state?.metrics.samplesStored ?? 0,
      samplesInvalid: state?.metrics.samplesInvalid ?? 0,
      samplesRateLimited: state?.metrics.samplesRateLimited ?? 0,
      devices: stats.devices,
      historySize: stats.historySize,
      historyLimit: stats.historyLimit,
      lastReceivedAt: stats.lastReceivedAt,
    },
    relay: relayStore.getStats(),
    box: {
      ...(state?.boxStore ?? defaultBoxStore).getStats(),
      metrics: state?.boxMetrics ?? {
        accessRequests: 0,
        events: 0,
        statuses: 0,
        commands: 0,
        commandAcks: 0,
      },
      minWeightG: (state?.packageOptions ?? appConfig.package).minWeightG,
    },
    otp: (state?.otpService ?? defaultOtpService).getStats(),
    topics: topicsSnapshot(topics),
  };
}

/**
 * Kirim perintah relay dari REST API / web UI.
 *
 * @param {{ deviceId: string, state: string, source?: string }} command
 */
export async function sendRelayCommand(command) {
  if (!state) {
    const error = new Error('Broker MQTT belum berjalan. Perintah relay tidak bisa dikirim.');
    error.code = 'MQTT_DISABLED';
    error.statusCode = 503;
    throw error;
  }

  return state.relayHandlers.sendCommand(command);
}

/**
 * Kirim perintah domain box (unlock/lock/tare/set_calibration/reboot).
 *
 * @param {{ deviceId: string, command: string, source?: string, [key: string]: unknown }} command
 */
export async function sendBoxCommand(command) {
  if (!state) {
    const error = new Error('Broker MQTT belum berjalan. Perintah box tidak bisa dikirim.');
    error.code = 'MQTT_DISABLED';
    error.statusCode = 503;
    throw error;
  }

  return state.boxHandlers.sendCommand(command);
}

/**
 * Publish status WhatsApp sebagai retained message agar device/dashboard bisa
 * membaca status koneksi terakhir.
 *
 * @param {{ connected: boolean, user?: object|null, qr?: string|null }} status
 */
export async function publishWhatsAppStatus(status) {
  if (!state) return false;

  const payload = Buffer.from(
    JSON.stringify({
      connected: Boolean(status?.connected),
      user: status?.user ?? null,
      updatedAt: new Date().toISOString(),
    }),
  );

  return new Promise((resolve) => {
    state.broker.publish(
      { topic: state.topics.status, payload, qos: 1, retain: true },
      (error) => {
        if (error) {
          logger.warn({ err: error }, '[MQTT] Gagal publish status WhatsApp');
        }
        resolve(!error);
      },
    );
  });
}

/**
 * Autentikasi dan otorisasi (ACL) broker MQTT.
 *
 * Aturan:
 * - Jika password broker dikonfigurasi (MQTT_PASSWORD atau fallback API_KEY),
 *   semua client wajib menyertakan kredensial yang cocok.
 * - Role admin ditentukan dari prefix "admin-" pada username/client id.
 * - Client biasa hanya boleh publish data load cell dan hanya boleh subscribe
 *   ke ack/latest (topik yang dipublish server).
 *
 * Jalur WhatsApp/Baileys dinonaktifkan sementara; aturan lama bisa ditambahkan
 * kembali saat integrasi itu diaktifkan.
 */
import { timingSafeEqual } from 'node:crypto';
import pino from 'pino';
import { config } from '../config.js';
import { hasWildcard, isLoadcellInputTopic, parseBoxTopic, parseRelayTopic } from './topics.js';

export const AUTH_ERROR_CODES = Object.freeze({
  BAD_USERNAME_OR_PASSWORD: 4,
  NOT_AUTHORIZED: 5,
});

const logger = pino({ level: config.logLevel });

function safeEqual(provided, expected) {
  const bufferA = Buffer.from(String(provided));
  const bufferB = Buffer.from(String(expected));
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

/**
 * Menentukan kredensial efektif broker.
 * `MQTT_PASSWORD` kosong -> pakai `API_KEY` sebagai password.
 *
 * @param {{ username?: string, password?: string }} [options]
 */
export function resolveBrokerCredentials(options = {}) {
  const password = options.password || config.apiKey || '';
  return {
    username: options.username ?? '',
    password,
    required: Boolean(password),
  };
}

/**
 * @param {{
 *   topics: object,
 *   username?: string,
 *   password?: string,
 *   requireAuth?: boolean,
 * }} options
 */
export function createAuthHandlers({
  topics,
  username = '',
  password = '',
  requireAuth = Boolean(password),
}) {
  function isAdmin(client) {
    const userName = typeof client?.user === 'string' ? client.user : '';
    const clientId = typeof client?.id === 'string' ? client.id : '';
    return userName.startsWith('admin-') || clientId.startsWith('admin-');
  }

  function authenticate(client, providedUsername, providedPassword, done) {
    if (!requireAuth) {
      client.user = providedUsername || 'anonymous';
      return done(null, true);
    }

    const usernameMatches = !username || providedUsername === username;
    const passwordMatches = safeEqual(
      providedPassword ? providedPassword.toString('utf8') : '',
      password,
    );

    if (usernameMatches && passwordMatches) {
      client.user = providedUsername || 'device';
      return done(null, true);
    }

    logger.warn(
      { clientId: client?.id, username: providedUsername ?? null },
      '[MQTT] Autentikasi client ditolak',
    );

    const error = new Error('Username atau password MQTT tidak valid.');
    error.returnCode = AUTH_ERROR_CODES.BAD_USERNAME_OR_PASSWORD;
    return done(error, false);
  }

  function authorizePublish(client, packet, done) {
    const topic = packet?.topic;

    if (typeof topic !== 'string' || !topic || hasWildcard(topic)) {
      return done(new Error('Topik publish tidak valid.'));
    }

    if (isAdmin(client)) return done(null);

    // Device hanya boleh mengirim sample load cell. Topik ack/latest milik
    // server tidak termasuk (lihat isLoadcellInputTopic).
    if (isLoadcellInputTopic(topic, topics)) return done(null);

    // Relay: device hanya boleh publish state/ack untuk deviceId miliknya
    // sendiri. Client id harus sama dengan deviceId (lihat firmware ESP32).
    const relay = parseRelayTopic(topic, topics);
    const ownRelayTopic =
      relay &&
      (relay.kind === 'state' || relay.kind === 'ack') &&
      relay.deviceId === client?.id;

    if (ownRelayTopic) return done(null);

    // Box paket: device hanya boleh publish topik miliknya sendiri, dan hanya
    // topik device (bukan topik server access/result & command).
    const box = parseBoxTopic(topic, topics);
    const ownBoxPublish =
      box &&
      ['access/request', 'event', 'status', 'command/ack'].includes(box.kind) &&
      box.deviceId === client?.id;

    if (ownBoxPublish) return done(null);

    logger.warn(
      { clientId: client?.id, username: client?.user, topic },
      '[MQTT] Publish ditolak ACL',
    );

    return done(new Error(`Publish ke topik "${topic}" tidak diizinkan.`));
  }

  function authorizeSubscribe(client, subscription, done) {
    const topic = subscription?.topic;

    if (typeof topic !== 'string' || !topic) {
      return done(null, null);
    }

    if (isAdmin(client)) return done(null, subscription);

    // Device hanya boleh menerima ack dan nilai terakhir yang dipublish server.
    if (topic === topics.loadcellAck) return done(null, subscription);
    if (topic === topics.loadcellAckWildcard) return done(null, subscription);
    if (topic.startsWith(topics.loadcellAckPrefix)) return done(null, subscription);

    if (topic === topics.loadcellLatest) return done(null, subscription);
    if (topic === topics.loadcellLatestWildcard) return done(null, subscription);
    if (topic.startsWith(topics.loadcellLatestPrefix)) return done(null, subscription);

    // Relay: device hanya boleh subscribe perintah untuk deviceId miliknya.
    const relay = parseRelayTopic(topic, topics);
    if (relay && relay.kind === 'set' && relay.deviceId === client?.id) {
      return done(null, subscription);
    }

    // Box paket: device hanya boleh subscribe hasil akses & perintah miliknya.
    const box = parseBoxTopic(topic, topics);
    if (
      box &&
      (box.kind === 'access/result' || box.kind === 'command') &&
      box.deviceId === client?.id
    ) {
      return done(null, subscription);
    }

    // Termasuk penolakan untuk "#", "$SYS/#", topik input mentah, dan
    // perintah relay milik device lain.
    logger.debug(
      { clientId: client?.id, username: client?.user, topic },
      '[MQTT] Subscribe ditolak ACL',
    );

    return done(null, null);
  }

  return { authenticate, authorizePublish, authorizeSubscribe, isAdmin };
}

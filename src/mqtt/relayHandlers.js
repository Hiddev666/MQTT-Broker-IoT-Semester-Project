/**
 * Handler kontrol relay lewat MQTT.
 *
 * Arah topik:
 *   server -> device : <prefix>/relay/<deviceId>/set
 *   device -> server : <prefix>/relay/<deviceId>/state  (retained)
 *   device -> server : <prefix>/relay/<deviceId>/ack
 *
 * Server mengirim perintah lalu menyimpan status pending. Device yang
 * menerapkan perintah mempublish state + ack; handler di sini memperbarui
 * store sehingga REST API / web UI bisa menampilkan hasilnya.
 */
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { config } from '../config.js';
import { relayStore } from '../relay/store.js';
import { parseRelayTopic } from './topics.js';

const logger = pino({ level: config.logLevel });

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const RELAY_STATES = new Set(['on', 'off', 'toggle']);

/**
 * @param {unknown} value
 * @returns {'on' | 'off' | 'toggle' | null}
 */
export function normalizeRelayState(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return RELAY_STATES.has(normalized) ? normalized : null;
}

/**
 * Jadikan payload JSON object, atau teks polos sebagai `{ __text }`.
 *
 * @param {Buffer | Uint8Array | string} raw
 */
function toObject(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return null;
  } catch {
    return { __text: trimmed };
  }
}

function safeString(value, max = 64) {
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, max)
    : undefined;
}

/**
 * @param {Buffer | Uint8Array | string} raw
 * @returns {{ state: 'on' | 'off', source: string, requestId?: string } | null}
 */
export function parseRelayState(raw) {
  const payload = toObject(raw);
  if (!payload) return null;

  // Dukungan payload teks polos: "on" / "off".
  if (payload.__text !== undefined) {
    const state = normalizeRelayState(payload.__text);
    return state === 'on' || state === 'off' ? { state, source: 'device' } : null;
  }

  const state = normalizeRelayState(payload.state);
  if (state !== 'on' && state !== 'off') return null;

  return {
    state,
    source: safeString(payload.source, 32) ?? 'device',
    requestId: safeString(payload.requestId),
  };
}

/**
 * @param {Buffer | Uint8Array | string} raw
 * @returns {{
 *   requestId?: string,
 *   success: boolean,
 *   state?: 'on' | 'off',
 *   error?: { code: string, message?: string } | null,
 * } | null}
 */
export function parseRelayAck(raw) {
  const payload = toObject(raw);
  if (!payload || payload.__text !== undefined) return null;

  const success = payload.success === true || payload.success === 'true';
  const state = normalizeRelayState(payload.state);

  const error =
    payload.error && typeof payload.error === 'object' && !Array.isArray(payload.error)
      ? {
          code: safeString(payload.error.code, 64) ?? 'RELAY_COMMAND_FAILED',
          message: safeString(payload.error.message, 256),
        }
      : null;

  return {
    requestId: safeString(payload.requestId),
    success,
    state: state === 'on' || state === 'off' ? state : undefined,
    error,
  };
}

/**
 * @param {{
 *   broker: import('aedes').Aedes,
 *   topics: ReturnType<typeof import('./topics.js').createTopics>,
 *   store?: ReturnType<typeof import('../relay/store.js').createRelayStore>,
 * }} options
 */
export function createRelayHandlers({ broker, topics, store = relayStore }) {
  function publish(packet) {
    return new Promise((resolve, reject) => {
      broker.publish(packet, (error) => (error ? reject(error) : resolve()));
    });
  }

  /**
   * Kirim perintah relay ke device.
   *
   * @param {{ deviceId: string, state: string, source?: string }} command
   */
  async function sendCommand({ deviceId, state, source = 'api' }) {
    if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) {
      throw Object.assign(
        new Error('deviceId tidak valid. Gunakan 1-64 karakter A-Z a-z 0-9 . _ : -'),
        { code: 'INVALID_DEVICE_ID', statusCode: 400 },
      );
    }

    const normalized = normalizeRelayState(state);
    if (!normalized) {
      throw Object.assign(
        new Error('state harus "on", "off", atau "toggle".'),
        { code: 'INVALID_RELAY_STATE', statusCode: 400 },
      );
    }

    const requestId = randomUUID();
    const requestedAt = new Date().toISOString();

    store.markCommand(deviceId, {
      requestId,
      state: normalized,
      source,
      requestedAt,
    });

    const payload = Buffer.from(
      JSON.stringify({ state: normalized, requestId, source }),
    );

    try {
      await publish({
        topic: topics.relaySetFor(deviceId),
        payload,
        qos: 1,
        retain: false,
      });
    } catch (error) {
      store.recordAck(deviceId, {
        requestId,
        success: false,
        error: { code: 'MQTT_PUBLISH_FAILED', message: error.message },
      });
      throw error;
    }

    logger.info(
      { deviceId, state: normalized, requestId, source },
      '[MQTT] Perintah relay dikirim',
    );

    return { deviceId, requestId, state: normalized, source, requestedAt };
  }

  /**
   * Proses publish dari device ke topik relay state/ack.
   *
   * @param {string} topic
   * @param {Buffer | Uint8Array | string} rawPayload
   * @param {{ clientId?: string }} [context]
   * @returns {boolean} true jika topik adalah topik relay yang dikenal.
   */
  function handlePublish(topic, rawPayload, { clientId } = {}) {
    const parsed = parseRelayTopic(topic, topics);
    if (!parsed) return false;

    if (parsed.kind === 'state') {
      const state = parseRelayState(rawPayload);
      if (!state) {
        logger.warn({ clientId, topic }, '[MQTT] Payload state relay tidak valid');
        return true;
      }

      store.setState(parsed.deviceId, state);
      return true;
    }

    if (parsed.kind === 'ack') {
      const ack = parseRelayAck(rawPayload);
      if (!ack) {
        logger.warn({ clientId, topic }, '[MQTT] Payload ack relay tidak valid');
        return true;
      }

      store.recordAck(parsed.deviceId, ack);

      if (!ack.success) {
        logger.warn(
          { clientId, deviceId: parsed.deviceId, error: ack.error },
          '[MQTT] Perintah relay gagal diterapkan device',
        );
      }
      return true;
    }

    return false;
  }

  return { sendCommand, handlePublish };
}

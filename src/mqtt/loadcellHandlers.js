/**
 * Handler data sensor load cell dari MQTT.
 *
 * Alur:
 *   device publish sample -> validasi -> simpan di memory ->
 *   publish ack (QoS 1) + publish nilai terakhir per device (retained).
 *
 * Handler tidak pernah melempar error ke pemanggil; kegagalan dikirim balik
 * sebagai ack dengan `success: false`.
 */
import pino from 'pino';
import { config } from '../config.js';
import { loadcellStore } from '../loadcell/store.js';
import {
  deviceIdFromClientId,
  deviceIdFromTopic,
  LoadcellPayloadError,
  parseLoadcellPayload,
  validateLoadcellReading,
} from '../loadcell/validate.js';
import { isLoadcellInputTopic } from './topics.js';

const logger = pino({ level: config.logLevel });

function publish(broker, packet) {
  return new Promise((resolve) => {
    broker.publish(packet, (error) => {
      if (error) {
        logger.error({ err: error, topic: packet.topic }, '[MQTT] Gagal mempublish pesan load cell');
      }
      resolve();
    });
  });
}

/**
 * @param {{
 *   broker: import('aedes').Aedes,
 *   topics: ReturnType<typeof import('./topics.js').createTopics>,
 *   store?: ReturnType<typeof import('../loadcell/store.js').createLoadcellStore>,
 *   rateLimiter?: ReturnType<typeof import('./rateLimit.js').createRateLimiter>,
 *   maxPayloadBytes?: number,
 *   metrics?: {
 *     samplesReceived: number,
 *     samplesStored: number,
 *     samplesInvalid: number,
 *     samplesRateLimited: number,
 *   },
 * }} options
 */
export function createLoadcellHandlers({
  broker,
  topics,
  store = loadcellStore,
  rateLimiter,
  maxPayloadBytes = config.loadcell.maxPayloadBytes,
  metrics = {
    samplesReceived: 0,
    samplesStored: 0,
    samplesInvalid: 0,
    samplesRateLimited: 0,
  },
}) {
  async function publishAck(ack, deviceId) {
    const payload = Buffer.from(JSON.stringify(ack));
    const packets = [{ topic: topics.loadcellAck, payload, qos: 1, retain: false }];

    if (deviceId) {
      packets.push({
        topic: topics.loadcellAckFor(deviceId),
        payload,
        qos: 1,
        retain: false,
      });
    }

    await Promise.all(packets.map((packet) => publish(broker, packet)));
  }

  async function publishLatest(sample) {
    await publish(broker, {
      topic: topics.loadcellLatestFor(sample.deviceId),
      payload: Buffer.from(JSON.stringify(sample)),
      qos: 1,
      retain: true,
    });
  }

  /**
   * @param {unknown} error
   * @param {Record<string, unknown> | null} payload
   * @param {{ clientId: string, topicDeviceId?: string }} context
   */
  function buildErrorAck(error, payload, { clientId, topicDeviceId }) {
    let deviceId = topicDeviceId || deviceIdFromClientId(clientId);

    if (payload && typeof payload.deviceId === 'string' && payload.deviceId.trim()) {
      deviceId = payload.deviceId.trim();
    }

    return {
      deviceId,
      success: false,
      stored: false,
      receivedAt: new Date().toISOString(),
      error: {
        code: error?.code || 'INVALID_LOADCELL_PAYLOAD',
        message: error?.message || 'Gagal memproses data load cell.',
        retryable: Boolean(error?.retryable),
      },
    };
  }

  /**
   * Memproses satu sample dari device.
   *
   * @param {Buffer | Uint8Array | string} rawPayload
   * @param {{ clientId?: string, topic?: string }} [context]
   * @returns {Promise<object>} ack yang dipublish ke device.
   */
  async function handleReading(rawPayload, { clientId = 'anonymous', topic } = {}) {
    metrics.samplesReceived += 1;

    const topicDeviceId = deviceIdFromTopic(topic, topics.loadcell);
    /** @type {Record<string, unknown> | null} */
    let payload = null;

    try {
      payload = parseLoadcellPayload(rawPayload, { maxPayloadBytes });

      const reading = validateLoadcellReading(payload, { clientId, topicDeviceId });

      if (rateLimiter && !rateLimiter.consume(clientId)) {
        metrics.samplesRateLimited += 1;
        store.recordRateLimited();

        const ack = {
          deviceId: reading.deviceId,
          success: false,
          stored: false,
          receivedAt: new Date().toISOString(),
          error: {
            code: 'RATE_LIMITED',
            message: 'Terlalu banyak sample dari client ini. Coba lagi nanti.',
            retryable: true,
          },
        };

        logger.warn(
          { clientId, deviceId: reading.deviceId },
          '[MQTT] Rate limit sample load cell terlampaui',
        );
        await publishAck(ack, reading.deviceId);
        return ack;
      }

      const sample = store.add({ ...reading, clientId });
      metrics.samplesStored += 1;

      await publishLatest(sample);

      const ack = {
        deviceId: sample.deviceId,
        sampleId: sample.sampleId,
        success: true,
        stored: true,
        weight: sample.weight,
        unit: sample.unit,
        receivedAt: sample.receivedAt,
      };

      logger.info(
        {
          clientId,
          deviceId: sample.deviceId,
          weight: sample.weight,
          unit: sample.unit,
        },
        '[MQTT] Sample load cell diterima',
      );

      await publishAck(ack, sample.deviceId);
      return ack;
    } catch (error) {
      metrics.samplesInvalid += 1;
      store.recordInvalid();

      const ack = buildErrorAck(error, payload, { clientId, topicDeviceId });
      const logPayload = {
        clientId,
        deviceId: ack.deviceId,
        code: ack.error.code,
      };

      if (error instanceof LoadcellPayloadError) {
        logger.warn(logPayload, '[MQTT] Payload load cell tidak valid');
      } else {
        logger.error({ ...logPayload, err: error }, '[MQTT] Gagal memproses sample load cell');
      }

      await publishAck(ack, ack.deviceId);
      return ack;
    }
  }

  /**
   * True jika topik adalah jalur masuk sample (bukan ack/latest server).
   * @param {string} topic
   */
  function acceptsTopic(topic) {
    return isLoadcellInputTopic(topic, topics);
  }

  return { handleReading, publishLatest, publishAck, acceptsTopic, metrics };
}

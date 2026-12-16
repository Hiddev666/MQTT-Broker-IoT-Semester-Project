/**
 * Handler pesan MQTT: command kirim pesan -> WhatsApp service -> result.
 */
import pino from 'pino';
import { config } from '../config.js';
import { AppError } from '../utils/errors.js';
import { PayloadError, parsePayload, validateCommand } from './validate.js';

const logger = pino({ level: config.logLevel });

function publish(broker, packet) {
  return new Promise((resolve) => {
    broker.publish(packet, (error) => {
      if (error) {
        logger.error({ err: error, topic: packet.topic }, '[MQTT] Gagal mempublish pesan');
      }
      resolve();
    });
  });
}

/**
 * @param {{
 *   broker: import('aedes').Aedes,
 *   topics: ReturnType<typeof import('./topics.js').createTopics>,
 *   cache: ReturnType<typeof import('./idempotency.js').createTtlCache>,
 *   metrics?: { commandsReceived: number, commandsSucceeded: number, commandsFailed: number },
 *   sendText: (input: { to: string, message: string }) => Promise<{
 *     to: string,
 *     waMessageId: string | null,
 *     timestamp: number | null,
 *   }>,
 *   rateLimiter?: ReturnType<typeof import('./rateLimit.js').createRateLimiter>,
 *   maxPayloadBytes?: number,
 * }} options
 */
export function createHandlers({
  broker,
  topics,
  cache,
  metrics = { commandsReceived: 0, commandsSucceeded: 0, commandsFailed: 0 },
  sendText,
  rateLimiter,
  maxPayloadBytes = config.mqtt.maxPayloadBytes,
}) {
  if (typeof sendText !== 'function') {
    throw new TypeError('createHandlers membutuhkan fungsi sendText.');
  }
  /** @type {Map<string, Promise<object>>} */
  const pending = new Map();

  async function publishResult(result) {
    const payload = Buffer.from(JSON.stringify(result));
    const packets = [
      { topic: topics.result, payload, qos: 1, retain: false },
    ];

    if (result.id) {
      packets.push({ topic: topics.resultFor(result.id), payload, qos: 1, retain: false });
    }

    await Promise.all(packets.map((packet) => publish(broker, packet)));
  }

  function toErrorResult(id, error) {
    const code = error?.code || 'SEND_FAILED';

    return {
      id: id ?? null,
      success: false,
      status: 'failed',
      to: null,
      waMessageId: null,
      timestamp: null,
      error: {
        code,
        message: error?.message || 'Gagal memproses perintah.',
        retryable: Boolean(error?.retryable),
      },
    };
  }

  async function processCommand(command) {
    const startedAt = Date.now();

    try {
      const sent = await sendText({ to: command.to, message: command.message });
      metrics.commandsSucceeded += 1;

      logger.info(
        {
          id: command.id,
          to: sent.to,
          durationMs: Date.now() - startedAt,
          deviceId: command.meta?.deviceId ?? null,
        },
        '[MQTT] Pesan WhatsApp terkirim',
      );

      return {
        id: command.id,
        success: true,
        status: 'sent',
        to: sent.to,
        waMessageId: sent.waMessageId ?? null,
        timestamp: sent.timestamp ?? null,
        error: null,
      };
    } catch (error) {
      metrics.commandsFailed += 1;

      const logPayload = { id: command.id, code: error?.code ?? 'SEND_FAILED' };
      if (error instanceof PayloadError || error?.statusCode === 503) {
        logger.warn(logPayload, '[MQTT] Command gagal diproses');
      } else {
        logger.error({ ...logPayload, err: error }, '[MQTT] Gagal mengirim pesan');
      }

      return toErrorResult(command.id, error);
    }
  }

  /**
   * Menangani payload command. Tidak pernah melempar error ke caller.
   * @param {Buffer} rawPayload
   * @param {{ clientId?: string }} [context]
   */
  async function handleSendCommand(rawPayload, { clientId = 'anonymous' } = {}) {
    metrics.commandsReceived += 1;

    let payload;
    try {
      payload = parsePayload(rawPayload);
    } catch (error) {
      metrics.commandsFailed += 1;
      await publishResult(toErrorResult(null, error));
      return;
    }

    let command;
    try {
      command = validateCommand(payload, { maxPayloadBytes });
    } catch (error) {
      metrics.commandsFailed += 1;
      const id = typeof payload.id === 'string' ? payload.id : null;
      await publishResult(toErrorResult(id, error));
      return;
    }

    // Request yang sudah selesai: publish ulang hasil sebelumnya (idempotent).
    const cached = cache.get(command.id);
    if (cached) {
      await publishResult(cached);
      return;
    }

    // Request yang masih diproses: tunggu hasil yang sama, jangan kirim dua kali.
    const inFlight = pending.get(command.id);
    if (inFlight) {
      await publishResult(await inFlight);
      return;
    }

    // Duplikat (cached/in-flight) tidak dihitung ke rate limit.
    if (rateLimiter && !rateLimiter.consume(clientId)) {
      metrics.commandsFailed += 1;
      logger.warn({ id: command.id, clientId }, '[MQTT] Rate limit command terlampaui');

      await publishResult(
        toErrorResult(
          command.id,
          new AppError('RATE_LIMITED', 'Terlalu banyak command. Coba lagi nanti.', {
            statusCode: 429,
            retryable: true,
          }),
        ),
      );
      return;
    }

    const task = processCommand(command);
    pending.set(command.id, task);

    try {
      const result = await task;
      cache.set(command.id, result);
      await publishResult(result);
    } finally {
      pending.delete(command.id);
    }
  }

  /**
   * Publish status koneksi WhatsApp sebagai retained message.
   * @param {{ connected: boolean, user: object | null }} status
   */
  async function publishStatus(status) {
    const payload = Buffer.from(
      JSON.stringify({
        connected: Boolean(status?.connected),
        user: status?.user ?? null,
        updatedAt: new Date().toISOString(),
      }),
    );

    await publish(broker, { topic: topics.status, payload, qos: 1, retain: true });
  }

  return { handleSendCommand, publishResult, publishStatus };
}

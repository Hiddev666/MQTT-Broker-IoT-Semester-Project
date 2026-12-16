/**
 * Validasi payload command MQTT.
 * Semua error validasi memakai PayloadError dengan kode stabil.
 */

export const ERROR_CODES = Object.freeze({
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',
  INVALID_DESTINATION: 'INVALID_DESTINATION',
  WHATSAPP_UNAVAILABLE: 'WHATSAPP_UNAVAILABLE',
  SEND_FAILED: 'SEND_FAILED',
});

const ID_MIN_LENGTH = 8;
const ID_MAX_LENGTH = 128;
const ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const META_MAX_BYTES = 1024;

export class PayloadError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'PayloadError';
    this.code = code;
    this.statusCode = 400;
    this.retryable = false;
  }
}

/**
 * Parse payload JSON dari buffer MQTT.
 * @param {Buffer | Uint8Array | string} payload
 * @returns {Record<string, unknown>}
 */
export function parsePayload(payload) {
  if (!payload || payload.length === 0) {
    throw new PayloadError(ERROR_CODES.INVALID_PAYLOAD, 'Payload tidak boleh kosong.');
  }

  let parsed;
  try {
    const text = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
    parsed = JSON.parse(text);
  } catch {
    throw new PayloadError(ERROR_CODES.INVALID_PAYLOAD, 'Payload harus berupa JSON yang valid.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PayloadError(ERROR_CODES.INVALID_PAYLOAD, 'Payload harus berupa objek JSON.');
  }

  return parsed;
}

/**
 * Validasi field command kirim pesan.
 * @param {Record<string, unknown>} payload
 * @param {{ maxPayloadBytes?: number }} [options]
 */
export function validateCommand(payload, { maxPayloadBytes = 16384 } = {}) {
  const id = payload.id;
  if (typeof id !== 'string' || id.length < ID_MIN_LENGTH || id.length > ID_MAX_LENGTH) {
    throw new PayloadError(
      ERROR_CODES.INVALID_PAYLOAD,
      `Field "id" wajib berupa string ${ID_MIN_LENGTH}-${ID_MAX_LENGTH} karakter.`,
    );
  }

  if (!ID_PATTERN.test(id)) {
    throw new PayloadError(
      ERROR_CODES.INVALID_PAYLOAD,
      'Field "id" hanya boleh berisi huruf, angka, titik, garis bawah, titik dua, dan strip.',
    );
  }

  const to = payload.to;
  if (typeof to !== 'string' || !to.trim()) {
    throw new PayloadError(
      ERROR_CODES.INVALID_PAYLOAD,
      'Field "to" wajib diisi (nomor tujuan atau JID grup).',
    );
  }

  const message = payload.message;
  if (typeof message !== 'string' || !message.trim()) {
    throw new PayloadError(
      ERROR_CODES.INVALID_PAYLOAD,
      'Field "message" wajib diisi dan tidak boleh kosong.',
    );
  }

  if (Buffer.byteLength(message, 'utf8') > maxPayloadBytes) {
    throw new PayloadError(
      ERROR_CODES.INVALID_PAYLOAD,
      `Field "message" melebihi batas ${maxPayloadBytes} byte.`,
    );
  }

  let meta;
  if (payload.meta !== undefined) {
    if (!payload.meta || typeof payload.meta !== 'object' || Array.isArray(payload.meta)) {
      throw new PayloadError(ERROR_CODES.INVALID_PAYLOAD, 'Field "meta" harus berupa objek.');
    }

    if (Buffer.byteLength(JSON.stringify(payload.meta), 'utf8') > META_MAX_BYTES) {
      throw new PayloadError(
        ERROR_CODES.INVALID_PAYLOAD,
        `Field "meta" melebihi batas ${META_MAX_BYTES} byte.`,
      );
    }

    meta = payload.meta;
  }

  return { id, to: to.trim(), message, meta };
}

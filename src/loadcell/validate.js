/**
 * Validasi payload data load cell dari MQTT.
 *
 * Kontrak utama:
 * {
 *   "deviceId": "esp32-loadcell-01",   // opsional, fallback client id MQTT
 *   "weight": 1234.5,                  // wajib, number
 *   "unit": "g",                       // opsional, default "g"
 *   "raw": 8388607,                    // opsional (nilai ADC mentah)
 *   "timestamp": 1733900000,           // opsional (waktu device)
 *   "meta": { ... }                    // opsional, maks 1 KB
 * }
 */

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const UNIT_PATTERN = /^[A-Za-z%]{1,8}$/;
const META_MAX_BYTES = 1024;
const MAX_DEVICE_ID_LENGTH = 64;

export class LoadcellPayloadError extends Error {
  /**
   * @param {string} message
   * @param {{ retryable?: boolean, code?: string }} [options]
   */
  constructor(message, { retryable = false, code = 'INVALID_LOADCELL_PAYLOAD' } = {}) {
    super(message);
    this.name = 'LoadcellPayloadError';
    this.code = code;
    this.statusCode = 400;
    this.retryable = retryable;
  }
}

/**
 * @param {Buffer | Uint8Array | string} raw
 * @param {{ maxPayloadBytes?: number }} [options]
 * @returns {Record<string, unknown>}
 */
export function parseLoadcellPayload(raw, { maxPayloadBytes = 4096 } = {}) {
  if (!raw || raw.length === 0) {
    throw new LoadcellPayloadError('Payload tidak boleh kosong.');
  }

  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);

  if (Buffer.byteLength(text, 'utf8') > maxPayloadBytes) {
    throw new LoadcellPayloadError(
      `Payload melebihi batas ${maxPayloadBytes} byte.`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LoadcellPayloadError('Payload harus berupa JSON yang valid.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LoadcellPayloadError('Payload harus berupa objek JSON.');
  }

  return parsed;
}

/**
 * ID device dari client MQTT dipakai sebagai fallback jika payload dan topik
 * tidak menyertakan deviceId. Karakter di luar pola diganti "_" agar aman
 * dipakai sebagai topic level.
 *
 * @param {string} clientId
 */
export function deviceIdFromClientId(clientId) {
  const sanitized = String(clientId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_.:-]/g, '_')
    .slice(0, MAX_DEVICE_ID_LENGTH);

  return sanitized || 'unknown-device';
}

/**
 * Ambil deviceId dari topik `<base>/<deviceId>`.
 * Mengembalikan undefined untuk topik base (tanpa deviceId) atau sub-topik
 * bertingkat seperti `<base>/ack/x`.
 *
 * @param {string} topic
 * @param {string} base
 * @returns {string | undefined}
 */
export function deviceIdFromTopic(topic, base) {
  if (!topic || topic === base) return undefined;

  const prefix = `${base}/`;
  if (!topic.startsWith(prefix)) return undefined;

  const rest = topic.slice(prefix.length);
  if (!rest || rest.includes('/')) return undefined;

  let decoded = rest;
  try {
    decoded = decodeURIComponent(rest);
  } catch {
    decoded = rest;
  }

  const trimmed = decoded.trim();
  return DEVICE_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'string' && value.trim()) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  return null;
}

/**
 * @param {Record<string, unknown>} payload
 * @param {{ clientId?: string, topicDeviceId?: string }} [options]
 */
export function validateLoadcellReading(
  payload,
  { clientId = 'unknown-device', topicDeviceId } = {},
) {
  let deviceId = payload.deviceId;

  if (deviceId === undefined || deviceId === null || deviceId === '') {
    deviceId = topicDeviceId || deviceIdFromClientId(clientId);
  }

  if (typeof deviceId !== 'string') {
    throw new LoadcellPayloadError('Field "deviceId" harus berupa string.');
  }

  deviceId = deviceId.trim();

  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new LoadcellPayloadError(
      'Field "deviceId" harus 1-64 karakter: huruf, angka, titik, garis bawah, titik dua, atau strip.',
    );
  }

  const weight = toFiniteNumber(payload.weight);
  if (weight === null) {
    throw new LoadcellPayloadError('Field "weight" wajib berupa angka yang valid.');
  }

  let unit = 'g';
  if (payload.unit !== undefined && payload.unit !== null && payload.unit !== '') {
    if (typeof payload.unit !== 'string') {
      throw new LoadcellPayloadError('Field "unit" harus berupa string.');
    }

    unit = payload.unit.trim();

    if (!UNIT_PATTERN.test(unit)) {
      throw new LoadcellPayloadError('Field "unit" tidak valid (maks 8 karakter huruf/%).');
    }
  }

  let raw;
  if (payload.raw !== undefined && payload.raw !== null && payload.raw !== '') {
    const rawNumber = toFiniteNumber(payload.raw);
    if (rawNumber === null) {
      throw new LoadcellPayloadError('Field "raw" harus berupa angka yang valid.');
    }
    raw = rawNumber;
  }

  let deviceTimestamp;
  if (payload.timestamp !== undefined && payload.timestamp !== null && payload.timestamp !== '') {
    if (typeof payload.timestamp === 'number') {
      if (!Number.isFinite(payload.timestamp)) {
        throw new LoadcellPayloadError('Field "timestamp" tidak valid.');
      }
      deviceTimestamp = payload.timestamp;
    } else if (typeof payload.timestamp === 'string' && payload.timestamp.trim()) {
      deviceTimestamp = payload.timestamp.trim();
    } else {
      throw new LoadcellPayloadError(
        'Field "timestamp" harus berupa angka epoch atau string waktu.',
      );
    }
  }

  let meta;
  if (payload.meta !== undefined && payload.meta !== null) {
    if (typeof payload.meta !== 'object' || Array.isArray(payload.meta)) {
      throw new LoadcellPayloadError('Field "meta" harus berupa objek.');
    }

    if (Buffer.byteLength(JSON.stringify(payload.meta), 'utf8') > META_MAX_BYTES) {
      throw new LoadcellPayloadError(`Field "meta" melebihi batas ${META_MAX_BYTES} byte.`);
    }

    meta = payload.meta;
  }

  return {
    deviceId,
    weight,
    unit: unit.toLowerCase(),
    raw,
    deviceTimestamp,
    meta,
  };
}

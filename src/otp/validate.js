/**
 * Validasi input OTP (REST & MQTT). Semua error memakai kode stabil.
 */
import { AppError } from '../utils/errors.js';

export const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

export function isValidDeviceId(value) {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function requireDeviceId(value) {
  if (!isValidDeviceId(value)) {
    throw new AppError(
      'INVALID_DEVICE_ID',
      'deviceId tidak valid. Gunakan 1-64 karakter A-Z a-z 0-9 . _ : -',
      { statusCode: 400 },
    );
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeCode(value) {
  const code = String(value ?? '').trim();
  if (!/^\d{4,8}$/.test(code)) {
    throw new AppError('INVALID_CODE_FORMAT', 'Kode OTP harus 4-8 digit angka.', {
      statusCode: 400,
    });
  }
  return code;
}

/**
 * @param {{ deviceId?: unknown, ttlSeconds?: unknown, maxAttempts?: unknown, courierName?: unknown, courierPhone?: unknown }} payload
 * @param {{ ttlSeconds?: number, maxAttempts?: number }} defaults
 */
export function validateCreateOtp(payload, defaults = {}) {
  const deviceId = requireDeviceId(payload?.deviceId);

  const ttlSeconds = clampInt(
    payload?.ttlSeconds,
    defaults.ttlSeconds ?? 300,
    30,
    3600,
  );
  const maxAttempts = clampInt(
    payload?.maxAttempts,
    defaults.maxAttempts ?? 5,
    1,
    10,
  );

  const courierName = optionalString(payload?.courierName, 80);
  const courierPhone =
    payload?.courierPhone === undefined || payload?.courierPhone === null
      ? null
      : optionalString(payload?.courierPhone, 32);

  return { deviceId, ttlSeconds, maxAttempts, courierName, courierPhone };
}

function clampInt(value, fallback, min, max) {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function optionalString(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

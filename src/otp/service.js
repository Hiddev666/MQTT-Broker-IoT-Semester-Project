/**
 * Layanan OTP: pembuatan, verifikasi, dan pencabutan kode sekali-pakai.
 *
 * Kode hanya dikembalikan sekali saat dibuat. Yang disimpan adalah hash
 * HMAC-SHA256 dengan secret server, sehingga bocornya store tidak langsung
 * membocorkan kode.
 */
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { createRateLimiter } from '../mqtt/rateLimit.js';
import { AppError } from '../utils/errors.js';
import { otpStore as defaultOtpStore } from './store.js';
import { normalizeCode, requireDeviceId, validateCreateOtp } from './validate.js';

const DEV_FALLBACK_SECRET = 'development-only-otp-secret-change-me';

function resolveSecret(secret) {
  if (secret) return secret;
  if (config.nodeEnv === 'production') {
    throw new Error(
      '[OTP] OTP_HASH_SECRET wajib diisi saat NODE_ENV=production.',
    );
  }
  return DEV_FALLBACK_SECRET;
}

function hashCode(secret, id, code) {
  return createHmac('sha256', secret).update(`${id}:${code}`).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufferA = Buffer.from(a, 'hex');
  const bufferB = Buffer.from(b, 'hex');
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

function maskCode(code) {
  const tail = code.slice(-2);
  return `${'•'.repeat(Math.max(0, code.length - 2))}${tail}`;
}

function randomCode(length) {
  let code = '';
  for (let index = 0; index < length; index += 1) {
    code += String(randomInt(0, 10));
  }
  return code;
}

/**
 * @param {{
 *   store?: ReturnType<typeof import('./store.js').createOtpStore>,
 *   otp?: Partial<typeof config.otp>,
 *   rateLimiter?: ReturnType<typeof import('../mqtt/rateLimit.js').createRateLimiter>,
 *   now?: () => number,
 * }} [options]
 */
export function createOtpService({
  store = defaultOtpStore,
  otp = {},
  rateLimiter,
  now = () => Date.now(),
} = {}) {
  const options = { ...config.otp, ...otp };
  const secret = resolveSecret(options.hashSecret);
  const limiter =
    rateLimiter ??
    createRateLimiter({
      limit: options.rateLimitPerMinute,
      windowMs: 60_000,
    });

  /**
   * @param {{ deviceId: string, ttlSeconds?: number, maxAttempts?: number, courierName?: string | null, courierPhone?: string | null, createdBy?: string | null }} input
   */
  function generateOtp(input) {
    const validated = validateCreateOtp(input, {
      ttlSeconds: options.ttlSeconds,
      maxAttempts: options.maxAttempts,
    });

    const code = randomCode(options.length);
    const createdAt = new Date(now()).toISOString();
    const expiresAt = new Date(now() + validated.ttlSeconds * 1000).toISOString();
    const placeholderHash = 'pending';
    const id = store.create({
      deviceId: validated.deviceId,
      codeHash: placeholderHash,
      codeMasked: maskCode(code),
      expiresAt,
      maxAttempts: validated.maxAttempts,
      courierName: validated.courierName,
      courierPhone: validated.courierPhone,
      createdBy: input.createdBy ?? null,
      createdAt,
    });

    // Hash butuh id record, jadi dihitung setelah record dibuat.
    store.setHash(id.id, hashCode(secret, id.id, code));

    return {
      id: id.id,
      deviceId: validated.deviceId,
      code,
      codeMasked: id.codeMasked,
      expiresAt,
      ttlSeconds: validated.ttlSeconds,
      maxAttempts: validated.maxAttempts,
      courierName: validated.courierName,
      courierPhone: validated.courierPhone,
      createdAt,
    };
  }

  /**
   * Verifikasi kode dari device. Bila granted, buat sesi lewat `sessionFactory`
   * lalu tandai OTP terpakai secara atomik (single-thread JS).
   *
   * @param {{ deviceId: string, code: string, sessionFactory?: (otp: object) => object }} input
   */
  function verifyOtp({ deviceId, code, sessionFactory }) {
    const validDeviceId = requireDeviceId(deviceId);

    if (!limiter.consume(validDeviceId)) {
      return {
        granted: false,
        reason: 'RATE_LIMITED',
        otpId: null,
        sessionId: null,
        attemptsLeft: null,
      };
    }

    let normalizedCode;
    try {
      normalizedCode = normalizeCode(code);
    } catch {
      return {
        granted: false,
        reason: 'INVALID_CODE',
        otpId: null,
        sessionId: null,
        attemptsLeft: null,
      };
    }

    const active = store.findActiveByDevice(validDeviceId);
    if (!active) {
      const latest = store.findLatestByDevice(validDeviceId);
      let reason = 'NO_ACTIVE_OTP';
      if (latest?.status === 'used') reason = 'ALREADY_USED';
      else if (latest?.status === 'revoked') reason = 'REVOKED';
      else if (latest?.status === 'expired') reason = 'EXPIRED';

      return {
        granted: false,
        reason,
        otpId: latest?.id ?? null,
        sessionId: null,
        attemptsLeft: null,
      };
    }

    if (active.attempts >= active.maxAttempts) {
      return {
        granted: false,
        reason: 'TOO_MANY_ATTEMPTS',
        otpId: active.id,
        sessionId: null,
        attemptsLeft: 0,
      };
    }

    const storedHash = store.getHash(active.id);
    const candidateHash = hashCode(secret, active.id, normalizedCode);

    if (!safeEqualHex(candidateHash, storedHash)) {
      const updated = store.recordAttempt(active.id);
      const attemptsLeft = Math.max(0, active.maxAttempts - updated.attempts);
      return {
        granted: false,
        reason: attemptsLeft <= 0 ? 'TOO_MANY_ATTEMPTS' : 'INVALID_CODE',
        otpId: active.id,
        sessionId: null,
        attemptsLeft,
      };
    }

    let session = null;
    if (typeof sessionFactory === 'function') {
      session = sessionFactory(active);
    }

    store.markUsed(active.id, session?.id ?? null);

    return {
      granted: true,
      reason: 'OK',
      otpId: active.id,
      sessionId: session?.id ?? null,
      attemptsLeft: Math.max(0, active.maxAttempts - active.attempts),
      otp: active,
      session,
    };
  }

  /**
   * @param {string} id
   */
  function revokeOtp(id) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new AppError('INVALID_OTP_ID', 'ID OTP tidak valid.', { statusCode: 400 });
    }
    return store.revoke(id);
  }

  function getStats() {
    return store.getStats();
  }

  return { generateOtp, verifyOtp, revokeOtp, getStats, store };
}

export const otpService = createOtpService();

import { timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

function safeEqual(a, b) {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

/**
 * Middleware autentikasi API key sederhana.
 * Kalau API_KEY kosong di .env, autentikasi dilewati (cocok untuk development).
 */
export function apiKeyAuth(req, res, next) {
  if (!config.apiKey) return next();

  const headerKey = req.get('x-api-key');
  const bearerToken = req.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  const providedKey = headerKey || bearerToken;

  if (providedKey && safeEqual(providedKey, config.apiKey)) return next();

  return res.status(401).json({
    success: false,
    message: 'API key tidak valid. Kirim header "x-api-key" atau "Authorization: Bearer <API_KEY>".',
  });
}

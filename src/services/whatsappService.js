/**
 * Satu-satunya pintu untuk mengirim pesan WhatsApp.
 * Dipakai oleh REST route dan handler MQTT agar validasi konsisten.
 */
import { config } from '../config.js';
import { normalizeJid } from '../utils/jid.js';
import { AppError } from '../utils/errors.js';
import { sendWhatsAppMessage } from '../whatsapp.js';

/**
 * Mengirim pesan teks WhatsApp.
 *
 * @param {{ to: string, message: string }} input
 * @param {{ send?: typeof sendWhatsAppMessage }} [deps] Dependency injection untuk test.
 * @returns {Promise<{ to: string, waMessageId: string | null, timestamp: number | null }>}
 */
export async function sendText({ to, message }, { send = sendWhatsAppMessage } = {}) {
  if (typeof message !== 'string' || !message.trim()) {
    throw new AppError('INVALID_PAYLOAD', 'Pesan tidak boleh kosong.', {
      statusCode: 400,
      retryable: false,
    });
  }

  const jid = normalizeJid(to, config.defaultCountryCode);
  if (!jid) {
    throw new AppError(
      'INVALID_DESTINATION',
      'Nomor tujuan tidak valid. Gunakan format 08xx, 628xx, +628xx, atau JID grup (contoh: 123xxx@g.us).',
      { statusCode: 400, retryable: false },
    );
  }

  try {
    const sent = await send(jid, message);

    return {
      to: jid,
      waMessageId: sent?.key?.id ?? null,
      timestamp: sent?.messageTimestamp ?? null,
    };
  } catch (error) {
    // 503 = socket WhatsApp belum siap; client boleh retry setelah login/scan QR.
    if (error?.statusCode === 503) {
      throw new AppError(
        'WHATSAPP_UNAVAILABLE',
        error.message || 'WhatsApp belum terhubung. Scan QR terlebih dahulu.',
        { statusCode: 503, retryable: true, cause: error },
      );
    }

    if (error instanceof AppError) throw error;

    throw new AppError('SEND_FAILED', error?.message || 'Gagal mengirim pesan.', {
      statusCode: error?.statusCode ?? 500,
      retryable: true,
      cause: error,
    });
  }
}

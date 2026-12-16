/**
 * Komposer pesan WhatsApp untuk alur box. Dipisahkan dari service pengiriman
 * agar mudah diuji dan diubah tanpa menyentuh transport.
 */

function formatWeight(weight, unit = 'g') {
  const value = Number(weight);
  if (!Number.isFinite(value)) return `- ${unit}`;
  return `${value.toLocaleString('id-ID', {
    maximumFractionDigits: 1,
  })} ${unit}`;
}

function formatTime(isoString) {
  const timestamp = Date.parse(isoString ?? '');
  if (!Number.isFinite(timestamp)) return '-';
  return new Date(timestamp).toLocaleString('id-ID', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/**
 * @param {{ code: string, deviceId: string, expiresAt: string, courierName?: string|null }} input
 */
export function buildOtpMessage({ code, deviceId, expiresAt, courierName }) {
  const greeting = courierName ? `Halo ${courierName},\n\n` : '';

  return (
    `${greeting}Kode OTP untuk membuka Smart Package Box *${deviceId}*:\n\n` +
    `*${code}*\n\n` +
    `Kode berlaku sampai ${formatTime(expiresAt)} dan hanya bisa dipakai sekali. ` +
    'Masukkan kode di keypad lalu tekan #. Jangan bagikan kode ini.'
  );
}

/**
 * @param {{
 *   deviceId: string,
 *   id: string,
 *   packageWeight?: number|null,
 *   completedAt?: string|null,
 *   courierName?: string|null,
 * }} session
 */
export function buildPackageReceivedMessage(session) {
  return (
    '📦 *Paket masuk terdeteksi*\n\n' +
    `Device : ${session.deviceId}\n` +
    `Berat  : ${formatWeight(session.packageWeight)}\n` +
    `Waktu  : ${formatTime(session.completedAt)}\n` +
    `Kurir  : ${session.courierName ?? '-'}\n` +
    `Sesi   : ${session.id}\n\n` +
    'Kotak sudah terkunci kembali. Buka dashboard untuk detail.'
  );
}

const MIN_DIGITS = 7;
const MAX_DIGITS = 15;

/**
 * Mengubah input nomor menjadi JID WhatsApp.
 * - "08123456789"  -> "628123456789@s.whatsapp.net" (mengikuti DEFAULT_COUNTRY_CODE)
 * - "+628123456789" -> "628123456789@s.whatsapp.net"
 * - "628123456789" -> "628123456789@s.whatsapp.net"
 * - "123456789@g.us" (JID grup) dibiarkan apa adanya
 */
export function normalizeJid(input, defaultCountryCode = '62') {
  const value = String(input ?? '').trim();
  if (!value) return null;

  // JID sudah lengkap (grup, broadcast, atau nomor).
  if (value.includes('@')) return value;

  const hasPlus = value.startsWith('+');
  let digits = value.replace(/\D/g, '');
  if (!digits) return null;

  if (!hasPlus) {
    if (digits.startsWith('0')) {
      digits = `${defaultCountryCode}${digits.slice(1)}`;
    } else if (!digits.startsWith(defaultCountryCode)) {
      digits = `${defaultCountryCode}${digits}`;
    }
  }

  if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS) return null;

  return `${digits}@s.whatsapp.net`;
}

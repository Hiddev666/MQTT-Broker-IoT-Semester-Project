/**
 * Error terketik agar kode error yang sama bisa dipakai REST maupun MQTT.
 */
export class AppError extends Error {
  /**
   * @param {string} code Kode error yang stabil untuk client (mis. INVALID_DESTINATION).
   * @param {string} message Pesan yang aman ditampilkan ke client.
   * @param {{ statusCode?: number, retryable?: boolean, cause?: unknown }} [options]
   */
  constructor(code, message, { statusCode = 500, retryable = false, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
  }
}

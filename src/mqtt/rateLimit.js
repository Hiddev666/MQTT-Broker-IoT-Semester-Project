/**
 * Rate limiter token bucket sederhana per client MQTT.
 * Tujuannya melindungi pengiriman WhatsApp dari spam/retry berlebihan.
 */

/**
 * @param {{ limit?: number, windowMs?: number }} [options]
 *   limit <= 0 berarti nonaktif.
 */
export function createRateLimiter({ limit = 60, windowMs = 60_000 } = {}) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const buckets = new Map();

  function cleanup(now) {
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }

  return {
    /**
     * @param {string} key Biasanya client id.
     * @param {number} [now]
     * @returns {boolean} true jika request boleh diproses.
     */
    consume(key, now = Date.now()) {
      if (!limit || limit <= 0) return true;

      const id = key || 'anonymous';
      const bucket = buckets.get(id);

      if (!bucket || bucket.resetAt <= now) {
        buckets.set(id, { count: 1, resetAt: now + windowMs });
        cleanup(now);
        return true;
      }

      if (bucket.count >= limit) return false;

      bucket.count += 1;
      return true;
    },

    clear() {
      buckets.clear();
    },

    get size() {
      return buckets.size;
    },
  };
}

/**
 * Cache TTL sederhana untuk idempotency command MQTT.
 *
 * QoS 1 bersifat at-least-once, jadi device bisa mengirim ulang command yang
 * sama. Dengan menyimpan hasil berdasarkan `id`, pesan WhatsApp tidak terkirim
 * dua kali.
 */

/**
 * @param {{ ttlMs?: number, max?: number }} [options]
 */
export function createTtlCache({ ttlMs = 10 * 60_000, max = 1000 } = {}) {
  /** @type {Map<string, { result: unknown, expiresAt: number }>} */
  const store = new Map();

  function evictExpired(now) {
    for (const [key, entry] of store) {
      if (entry.expiresAt <= now) store.delete(key);
    }
  }

  function enforceMax() {
    while (store.size > max) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
  }

  return {
    /**
     * @param {string} id
     * @returns {unknown | undefined}
     */
    get(id) {
      const entry = store.get(id);
      if (!entry) return undefined;

      if (entry.expiresAt <= Date.now()) {
        store.delete(id);
        return undefined;
      }

      return entry.result;
    },

    /**
     * @param {string} id
     * @param {unknown} result
     */
    set(id, result) {
      const now = Date.now();
      store.set(id, { result, expiresAt: now + ttlMs });
      evictExpired(now);
      enforceMax();
    },

    clear() {
      store.clear();
    },

    get size() {
      return store.size;
    },
  };
}

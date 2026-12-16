/**
 * Penyimpanan OTP di memori.
 *
 * Kode OTP TIDAK pernah disimpan sebagai plaintext; service hanya menyimpan
 * hash (HMAC) dan versi masked untuk kebutuhan tampilan/log.
 *
 * Data hilang saat proses restart. Untuk kebutuhan durable, ganti dengan
 * database pada fase berikutnya.
 */
import { randomUUID } from 'node:crypto';

/**
 * @typedef {'active' | 'used' | 'expired' | 'revoked'} OtpStatus
 * @typedef {{
 *   id: string,
 *   deviceId: string,
 *   codeHash: string,
 *   codeMasked: string,
 *   courierName: string | null,
 *   courierPhone: string | null,
 *   createdAt: string,
 *   expiresAt: string,
 *   maxAttempts: number,
 *   attempts: number,
 *   status: OtpStatus,
 *   usedAt: string | null,
 *   sessionId: string | null,
 *   createdBy: string | null,
 *   whatsapp: { status: 'pending' | 'sent' | 'failed' | 'skipped', sentAt: string | null, error: string | null },
 * }} OtpRecord
 */

/**
 * @param {{ now?: () => number }} [options]
 */
export function createOtpStore({ now = () => Date.now() } = {}) {
  /** @type {Map<string, OtpRecord>} */
  const records = new Map();
  const stats = { created: 0, used: 0, revoked: 0, expired: 0 };

  /**
   * @param {Omit<OtpRecord, 'id' | 'createdAt' | 'attempts' | 'status' | 'usedAt' | 'sessionId' | 'whatsapp'> & {
   *   createdAt?: string,
   * }} input
   */
  function create(input) {
    const record = {
      id: randomUUID(),
      deviceId: input.deviceId,
      codeHash: input.codeHash,
      codeMasked: input.codeMasked,
      courierName: input.courierName ?? null,
      courierPhone: input.courierPhone ?? null,
      createdAt: input.createdAt ?? new Date(now()).toISOString(),
      expiresAt: input.expiresAt,
      maxAttempts: input.maxAttempts,
      attempts: 0,
      status: 'active',
      usedAt: null,
      sessionId: null,
      createdBy: input.createdBy ?? null,
      whatsapp: { status: 'pending', sentAt: null, error: null },
    };

    records.set(record.id, record);
    stats.created += 1;
    return snapshot(record);
  }

  function snapshot(record) {
    if (!record) return null;
    // Hash tidak ikut dikembalikan lewat API/statistik.
    const { codeHash, ...rest } = record;
    return { ...rest, whatsapp: { ...record.whatsapp } };
  }

  function internal(id) {
    return records.get(id) ?? null;
  }

  function refreshExpiry(record) {
    if (record && record.status === 'active' && Date.parse(record.expiresAt) <= now()) {
      record.status = 'expired';
      stats.expired += 1;
    }
    return record;
  }

  /**
   * @param {string} deviceId
   */
  function findActiveByDevice(deviceId) {
    const active = [];
    for (const record of records.values()) {
      refreshExpiry(record);
      if (record.deviceId === deviceId && record.status === 'active') {
        active.push(record);
      }
    }

    active.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return snapshot(active[0]);
  }

  /**
   * Record terbaru untuk device (termasuk used/expired/revoked).
   * @param {string} deviceId
   */
  function findLatestByDevice(deviceId) {
    const list = Array.from(records.values())
      .filter((record) => record.deviceId === deviceId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return snapshot(refreshExpiry(list[0]));
  }

  /**
   * @param {string} id
   */
  function getById(id) {
    return snapshot(refreshExpiry(records.get(id)));
  }

  /**
   * Hash internal untuk verifikasi (tidak diekspos lewat API).
   * @param {string} id
   */
  function getHash(id) {
    return records.get(id)?.codeHash ?? null;
  }

  /**
   * Menyimpan hash sebenarnya setelah record dibuat (id dipakai di HMAC).
   * @param {string} id
   * @param {string} codeHash
   */
  function setHash(id, codeHash) {
    const record = internal(id);
    if (!record) return null;
    record.codeHash = codeHash;
    return snapshot(record);
  }

  /**
   * @param {{ deviceId?: string, status?: string, limit?: number }} [options]
   */
  function list({ deviceId, status, limit = 100 } = {}) {
    const max = Math.min(Math.max(1, Number(limit) || 100), 1000);
    const result = [];
    for (const record of records.values()) {
      refreshExpiry(record);
      if (deviceId && record.deviceId !== deviceId) continue;
      if (status && record.status !== status) continue;
      result.push(snapshot(record));
    }

    return result
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, max);
  }

  /**
   * @param {string} id
   */
  function revoke(id) {
    const record = internal(id);
    if (!record) return null;
    if (record.status === 'active') {
      record.status = 'revoked';
      stats.revoked += 1;
    }
    return snapshot(record);
  }

  /**
   * @param {string} id
   * @param {string} sessionId
   */
  function markUsed(id, sessionId) {
    const record = internal(id);
    if (!record) return null;
    if (record.status !== 'active') return snapshot(record);

    record.status = 'used';
    record.usedAt = new Date(now()).toISOString();
    record.sessionId = sessionId ?? null;
    stats.used += 1;
    return snapshot(record);
  }

  /**
   * @param {string} id
   */
  function recordAttempt(id) {
    const record = internal(id);
    if (!record) return null;
    record.attempts += 1;
    return snapshot(record);
  }

  /**
   * @param {string} id
   * @param {{ status: string, sentAt?: string, error?: string | null }} update
   */
  function markWhatsApp(id, { status, sentAt = null, error = null }) {
    const record = internal(id);
    if (!record) return null;
    record.whatsapp = { status, sentAt, error };
    return snapshot(record);
  }

  function getStats() {
    for (const record of records.values()) refreshExpiry(record);
    const byStatus = { active: 0, used: 0, expired: 0, revoked: 0 };
    for (const record of records.values()) byStatus[record.status] += 1;

    return {
      total: records.size,
      ...byStatus,
      created: stats.created,
      usedTotal: stats.used,
      revokedTotal: stats.revoked,
      expiredTotal: stats.expired,
    };
  }

  function clear() {
    records.clear();
    stats.created = 0;
    stats.used = 0;
    stats.revoked = 0;
    stats.expired = 0;
  }

  return {
    create,
    findActiveByDevice,
    findLatestByDevice,
    getById,
    getHash,
    setHash,
    list,
    revoke,
    markUsed,
    recordAttempt,
    markWhatsApp,
    getStats,
    clear,
  };
}

export const otpStore = createOtpStore();

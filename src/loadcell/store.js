/**
 * Penyimpanan data load cell di memori.
 *
 * - `latest` menyimpan sample terakhir per device.
 * - `history` menyimpan sample terbaru sampai `historyLimit`.
 *
 * Data hilang saat proses restart. Untuk kebutuhan durable, ganti dengan
 * database (PostgreSQL/SQLite/InfluxDB) pada fase berikutnya.
 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';

/**
 * @typedef {{
 *   sampleId: string,
 *   deviceId: string,
 *   clientId: string,
 *   weight: number,
 *   unit: string,
 *   raw?: number,
 *   deviceTimestamp?: number | string,
 *   meta?: Record<string, unknown>,
 *   receivedAt: string,
 * }} LoadcellSample
 */

/**
 * @param {{ historyLimit?: number }} [options]
 */
export function createLoadcellStore({ historyLimit = 1000 } = {}) {
  const limit = Math.max(1, Number(historyLimit) || 1000);

  /** @type {Map<string, LoadcellSample>} */
  const latest = new Map();
  /** @type {LoadcellSample[]} */
  const history = [];
  /** @type {Map<string, number>} */
  const calibrationFactors = new Map();
  const stats = {
    samplesStored: 0,
    invalidPayloads: 0,
    rateLimited: 0,
    lastReceivedAt: null,
  };

  /**
   * @param {Omit<LoadcellSample, 'sampleId' | 'receivedAt'>} reading
   * @returns {LoadcellSample}
   */
  function add(reading) {
    const sample = {
      ...reading,
      sampleId: randomUUID(),
      receivedAt: new Date().toISOString(),
    };

    latest.set(sample.deviceId, sample);
    history.push(sample);

    if (history.length > limit) {
      history.splice(0, history.length - limit);
    }

    stats.samplesStored += 1;
    stats.lastReceivedAt = sample.receivedAt;

    return sample;
  }

  function recordInvalid() {
    stats.invalidPayloads += 1;
  }

  function recordRateLimited() {
    stats.rateLimited += 1;
  }

  /**
   * @param {string} [deviceId]
   * @returns {LoadcellSample | LoadcellSample[] | null}
   */
  function getLatest(deviceId) {
    if (deviceId) {
      return latest.get(deviceId) ?? null;
    }

    return Array.from(latest.values()).sort((a, b) =>
      b.receivedAt.localeCompare(a.receivedAt),
    );
  }

  /**
   * @param {{ deviceId?: string, limit?: number }} [options]
   * @returns {LoadcellSample[]} Sample terbaru lebih dulu.
   */
  function getHistory({ deviceId, limit: requestedLimit = 50 } = {}) {
    const count = Math.min(Math.max(1, Number(requestedLimit) || 50), limit);
    const filtered = deviceId
      ? history.filter((sample) => sample.deviceId === deviceId)
      : history;

    return filtered.slice(-count).reverse();
  }

  /**
   * @returns {LoadcellSample[]}
   */
  function getDevices() {
    return Array.from(latest.values()).sort((a, b) =>
      b.receivedAt.localeCompare(a.receivedAt),
    );
  }

  function getStats() {
    return {
      samplesStored: stats.samplesStored,
      invalidPayloads: stats.invalidPayloads,
      rateLimited: stats.rateLimited,
      devices: latest.size,
      historySize: history.length,
      historyLimit: limit,
      lastReceivedAt: stats.lastReceivedAt,
    };
  }

  /**
   * @param {string} deviceId
   * @param {number} factor
   */
  function setCalibrationFactor(deviceId, factor) {
    const value = Number(factor);
    if (typeof deviceId !== 'string' || !deviceId) return null;
    if (!Number.isFinite(value) || value <= 0) return null;

    calibrationFactors.set(deviceId, value);
    return value;
  }

  /**
   * @param {string} deviceId
   */
  function getCalibrationFactor(deviceId) {
    return calibrationFactors.get(deviceId) ?? null;
  }

  function listCalibrationFactors() {
    return Object.fromEntries(calibrationFactors);
  }

  function clear() {
    latest.clear();
    history.length = 0;
    stats.samplesStored = 0;
    stats.invalidPayloads = 0;
    stats.rateLimited = 0;
    stats.lastReceivedAt = null;
  }

  return {
    add,
    recordInvalid,
    recordRateLimited,
    getLatest,
    getHistory,
    getDevices,
    getStats,
    setCalibrationFactor,
    getCalibrationFactor,
    listCalibrationFactors,
    clear,
  };
}

/**
 * Instance global yang dipakai broker MQTT dan REST API.
 */
export const loadcellStore = createLoadcellStore({
  historyLimit: config.loadcell.historyLimit,
});
